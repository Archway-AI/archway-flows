import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { applyControlPlaneSchema, createPool, withOrgTx } from '@archwayai/flows-db';
import { buildFlowsConfigEnvelope, importN8nWorkflow } from '@archwayai/flows-config';
import {
  SHOPIFY_RECIPE_CATALOG,
  createEstateExtensionRegistry,
  exportTop25ConnectTools,
  signShopifyFlowsBridgeRequest,
  type ShopifyRecipe,
} from '@archwayai/flows-extensions';
import {
  DEFAULT_API_CODE_EVALUATOR_MAX_OUTPUT_BYTES,
  DEFAULT_API_CODE_EVALUATOR_TIMEOUT_MS,
  HttpWorkflowStarter,
  SHOPIFY_ADMIN_API_VERSION,
  TenantRateLimiter,
  VENDOR_WEBHOOK_VENDORS,
  VendorWebhookError,
  classifySimulationStepExecutionKind,
  createApiBoundedCodeEvaluator,
  createApp,
  createIngressOnlyRateLimiters,
  createStaticTokenAuthResolver,
  createVendorWebhookLifecycle,
  createVendorWebhookRuntime,
  deleteWebhook,
  enrichSimulationResponse,
  ensureWebhook,
  findUnresolvedMigrationBlockers,
  findUnresolvedMigrationPlaceholders,
  listRemoteVendorWebhooks,
  normalizeShopifyEventPayload,
  parseConnectBindingInput,
  parseJsonPreservingUnsafeIds,
  probeConnectBindingHealth,
  resolveShopifyEventName,
  signInternalOrgRequest,
  signInternalRequest,
  toShopifyGraphqlTopic,
  validateConnectBindingUrl,
  verifyProviderWebhook,
  type N8nImportOptionsWithTools,
  type StartWorkflowRequest,
  type SyncScheduleRequest,
} from '../dist/index.js';

type Json = Record<string, any>;

const NOW = 1_800_000_000;
const SCHEMA = 'archway.flows.definition.v1';

async function openPgPool(t: { skip: (reason?: string) => void; after: (fn: () => Promise<void> | void) => void }): Promise<Pool | null> {
  const adminUrl = process.env.FLOWS_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!adminUrl) {
    t.skip('DATABASE_URL not configured');
    return null;
  }
  const appUrlRaw = process.env.FLOWS_APP_DATABASE_URL;
  const parsedAppUrl = appUrlRaw ? new URL(appUrlRaw) : new URL(adminUrl);
  const appPassword = appUrlRaw
    ? decodeURIComponent(parsedAppUrl.password)
    : (process.env.FLOWS_TEST_APP_PASSWORD ?? 'flows_test_app_password_2026');
  if (!appUrlRaw) {
    parsedAppUrl.username = 'flows_app';
    parsedAppUrl.password = appPassword;
  }
  const adminPool = createPool(adminUrl, { connectionTimeoutMillis: 2_000 });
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
    if (!existingRole.rows.length || process.env.FLOWS_TEST_BOOTSTRAP === '1') {
      await applyControlPlaneSchema(adminPool, { appPassword });
    }
  } finally {
    await adminPool.end();
  }
  const pool = createPool(parsedAppUrl.toString());
  t.after(async () => {
    await pool.end();
  });
  return pool;
}

const bearer = (token: string): Record<string, string> => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
});

test('global app.onError returns clean JSON 500 without leaking raw stack traces or secrets', async () => {
  const logs: Record<string, unknown>[] = [];
  const leakedSecret = 'secret-db-password-never-expose-9999';
  const brokenPool = {
    connect: async () => {
      throw new Error(`database connection exploded: ${leakedSecret}`);
    },
    query: async () => {
      throw new Error(`query exploded: ${leakedSecret}`);
    },
  } as unknown as Pool;

  const app = createApp({
    pool: brokenPool,
    authResolver: createStaticTokenAuthResolver({
      tok: { orgId: 'org_err', actorId: 'actor_1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'internal-secret-err-test-0000000001',
    logWarn: (entry) => logs.push(entry),
    workflowStarter: {
      async startWorkflow() {
        throw new Error('unused');
      },
    },
  });

  const res = await app.request('/v1/flows', { headers: bearer('tok') });
  assert.equal(res.status, 500);
  assert.match(res.headers.get('content-type') ?? '', /^application\/json/i);
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  const raw = await res.text();
  assert.equal(raw.includes(leakedSecret), false);
  assert.equal(raw.includes('at '), false);
  assert.deepEqual(JSON.parse(raw), { ok: false, error: 'internal_error' });
  assert.equal(logs.length, 1);
  assert.equal(logs[0]?.level, 'error');
  assert.equal(logs[0]?.path, '/v1/flows');
});

test('createIngressOnlyRateLimiters keeps stricter dedicated limiters for copilot, connect_discovery_ui, and preauth', async () => {
  const looseIngress = new TenantRateLimiter({ capacity: 120, refillPerSec: 20 });
  let dbLookups = 0;
  const mockPool = {
    query: async () => {
      dbLookups += 1;
      return { rows: [] };
    },
    connect: async () => ({
      query: async () => ({ rows: [] }),
      release() {},
    }),
  } as unknown as Pool;

  const app = createApp({
    pool: mockPool,
    rateLimiters: createIngressOnlyRateLimiters(looseIngress),
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_rl_iso', actorId: 'ed_1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'internal-secret-rl-test-00000000001',
    workflowStarter: {
      async startWorkflow() {
        throw new Error('unused');
      },
    },
  });

  let discovery429At = -1;
  for (let i = 0; i < 35; i++) {
    const res = await app.request('/v1/connect/tools?profile=store-primary', { headers: bearer('editor') });
    if (res.status === 429) {
      discovery429At = i;
      break;
    }
    assert.equal(res.status, 200);
  }
  assert.equal(discovery429At, 30, 'connect_discovery_ui must stay capped at its 30-request default');

  let copilot429At = -1;
  for (let i = 0; i < 35; i++) {
    const res = await app.request('/v1/copilot/draft', {
      method: 'POST',
      headers: bearer('editor'),
      body: JSON.stringify({ prompt: 'Tag paid orders' }),
    });
    if (res.status === 429) {
      copilot429At = i;
      break;
    }
  }
  assert.equal(copilot429At, 30, 'copilot must stay capped at its 30-request default');

  const tightPreauthApp = createApp({
    pool: mockPool,
    rateLimiters: {
      ...createIngressOnlyRateLimiters(looseIngress),
      preauth: new TenantRateLimiter({ capacity: 3, refillPerSec: 0.0001, nowMs: () => 0 }),
    },
    authResolver: () => null,
    ingressResolver: () => null,
    internalAuthSecret: 'internal-secret-rl-test-00000000002',
    workflowStarter: {
      async startWorkflow() {
        throw new Error('unused');
      },
    },
  });

  dbLookups = 0;
  const statuses: number[] = [];
  for (let i = 0; i < 6; i++) {
    const res = await tightPreauthApp.request(`/v1/ingress/webhooks/random-token-${i}`, {
      method: 'POST',
      body: '{}',
    });
    statuses.push(res.status);
  }
  assert.deepEqual(statuses, [401, 401, 401, 429, 429, 429]);
  assert.equal(dbLookups, 3, 'random-token flood past preauth capacity must never hit Postgres');
});

test('OpenAPI spec and llms.txt match runtime query params and config apply contract, and alias params work', async () => {
  const listedFlows: Array<string | null> = [];
  const discoveredProfiles: string[] = [];
  const mockPool = {
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes('FROM fl_runs')) {
          listedFlows.push((params?.[0] as string | null) ?? null);
        }
        return { rows: [] };
      },
      release() {},
    }),
  } as unknown as Pool;

  const app = createApp({
    pool: mockPool,
    authResolver: createStaticTokenAuthResolver({
      reader: { orgId: 'org_doc', actorId: 'r1', orgRole: 'viewer', scopes: ['flows:read'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'internal-secret-doc-test-0000000001',
    publicBaseUrl: 'https://flows.example.com',
    workflowStarter: {
      async startWorkflow() {
        throw new Error('unused');
      },
      async listConnectTools({ connectProfileSlug }) {
        discoveredProfiles.push(connectProfileSlug);
        return { liveAvailable: true, tools: [], skippedCount: 0, truncated: false };
      },
    },
  });

  const openapi = (await (await app.request('/v1/openapi.json')).json()) as Json;
  const toolsParams = openapi.paths['/v1/connect/tools'].get.parameters as Array<{ name: string; required?: boolean }>;
  assert.ok(toolsParams.some(p => p.name === 'profile' && p.required === true));
  assert.equal(toolsParams.some(p => p.name === 'connectProfileSlug'), false);

  const runsParams = openapi.paths['/v1/runs'].get.parameters as Array<{ name: string }>;
  assert.ok(runsParams.some(p => p.name === 'flow'));
  assert.equal(runsParams.some(p => p.name === 'flowSlug'), false);

  const applyProps = openapi.paths['/v1/config/apply'].post.requestBody.content['application/json'].schema.properties as Json;
  assert.ok(applyProps.dry_run);
  assert.ok(applyProps.expected_revision);
  assert.ok(applyProps.plan_hash);
  assert.equal('confirm' in applyProps, false);

  assert.ok(openapi.paths['/v1/flows/{slug}'].patch);
  assert.deepEqual(
    openapi.paths['/v1/flows/{slug}'].patch.requestBody.content['application/json'].schema.properties.status.enum,
    ['inactive', 'paused', 'active', 'archived'],
  );
  assert.ok(openapi.paths['/v1/flows/{slug}'].delete);
  assert.ok(openapi.paths['/v1/flows/{slug}/runs'].post);

  const llmsTxt = await (await app.request('/llms.txt')).text();
  assert.ok(llmsTxt.includes('dry_run: false'));
  assert.ok(llmsTxt.includes('expected_revision'));
  assert.ok(llmsTxt.includes('plan_hash'));
  assert.equal(llmsTxt.includes('confirm: true'), false);

  assert.equal((await app.request('/v1/connect/tools?profile=store-a', { headers: bearer('reader') })).status, 200);
  assert.equal((await app.request('/v1/connect/tools?connectProfileSlug=store-b', { headers: bearer('reader') })).status, 200);
  assert.equal(
    (await app.request('/v1/connect/tools?profile=store-a&connectProfileSlug=store-b', { headers: bearer('reader') })).status,
    400,
  );
  assert.deepEqual(discoveredProfiles, ['store-a', 'store-b']);

  assert.equal((await app.request('/v1/runs?flow=order-sync', { headers: bearer('reader') })).status, 200);
  assert.equal((await app.request('/v1/runs?flowSlug=refund-sync', { headers: bearer('reader') })).status, 200);
  assert.equal((await app.request('/v1/runs?flow=a&flowSlug=b', { headers: bearer('reader') })).status, 400);
});

test('Connect binding health probe treats 405 as reachable, rejects 400/404, and separates allowEnvVendorSecrets from allowLoopbackConnectBindings', async () => {
  const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];
  const probeStatus = (status: number) =>
    probeConnectBindingHealth('https://mcp.partner-tools.com/mcp', {
      dnsLookup: publicDns,
      fetchImpl: (async () => new Response(status === 204 ? null : '{}', { status })) as unknown as typeof fetch,
    });

  assert.deepEqual(await probeStatus(200), { status: 'connected' });
  assert.deepEqual(await probeStatus(204), { status: 'connected' });
  assert.deepEqual(await probeStatus(405), { status: 'connected' });
  assert.deepEqual(await probeStatus(400), { status: 'degraded', error: 'http_400' });
  assert.deepEqual(await probeStatus(404), { status: 'unreachable', error: 'http_404' });
  assert.deepEqual(await probeStatus(401), { status: 'unauthorized', error: 'http_401' });
  assert.deepEqual(await probeStatus(500), { status: 'degraded', error: 'http_500' });

  assert.equal(validateConnectBindingUrl('http://commerce-mcp:4105/api/mcp'), false);
  assert.equal(validateConnectBindingUrl('http://127.0.0.1:4105/api/mcp'), false);
  assert.equal(validateConnectBindingUrl('http://commerce-mcp:4105/api/mcp', { allowLoopbackConnectBindings: true }), true);
  assert.equal(validateConnectBindingUrl('http://127.0.0.1:4105/api/mcp', { allowLoopbackConnectBindings: true }), true);
  assert.equal(validateConnectBindingUrl('http://localhost:4105/api/mcp', { allowLoopbackConnectBindings: true }), true);
  assert.equal(validateConnectBindingUrl('http://host.docker.internal:4105/api/mcp', { allowLoopbackConnectBindings: true }), true);
  for (const blocked of [
    'http://169.254.169.254/latest/meta-data',
    'http://metadata.google.internal/computeMetadata/v1',
    'http://metadata/computeMetadata/v1',
    'http://10.0.0.5:4105/api/mcp',
    'http://example.com/mcp',
  ]) {
    assert.equal(validateConnectBindingUrl(blocked, { allowLoopbackConnectBindings: true }), false, blocked);
  }

  assert.deepEqual(
    parseConnectBindingInput('store-primary', {
      url: 'https://mcp.partner-tools.com/mcp',
      authKind: 'header_ref',
      credentialRef: 'env:ARCHWAY_FLOWS_VENDOR_SHOPIFY_TOKEN',
    }),
    { ok: false, error: 'invalid_credential_ref' },
  );
  assert.deepEqual(
    parseConnectBindingInput(
      'store-primary',
      {
        url: 'http://commerce-mcp:4105/api/mcp',
        authKind: 'header_ref',
        credentialRef: 'env:ARCHWAY_FLOWS_VENDOR_SHOPIFY_TOKEN',
      },
      { allowLoopbackConnectBindings: true },
    ),
    { ok: false, error: 'invalid_credential_ref' },
    'allowLoopbackConnectBindings alone must still reject env:ARCHWAY_FLOWS_VENDOR_* refs',
  );
  assert.deepEqual(
    parseConnectBindingInput(
      'store-primary',
      {
        url: 'https://mcp.partner-tools.com/mcp',
        authKind: 'header_ref',
        credentialRef: 'env:ARCHWAY_FLOWS_VENDOR_SHOPIFY_TOKEN',
      },
      { allowLoopbackConnectBindings: true },
    ),
    { ok: false, error: 'invalid_credential_ref' },
  );
  assert.equal(
    parseConnectBindingInput(
      'store-primary',
      {
        url: 'http://commerce-mcp:4105/api/mcp',
        authKind: 'header_ref',
        credentialRef: 'connect:store-primary/shopify_admin',
      },
      { allowLoopbackConnectBindings: true },
    ).ok,
    true,
    'allowLoopbackConnectBindings permits Compose Connect URLs with connect:* refs without enabling env:* secrets',
  );
  assert.equal(
    parseConnectBindingInput(
      'store-primary',
      {
        url: 'https://mcp.partner-tools.com/mcp',
        authKind: 'header_ref',
        credentialRef: 'env:ARCHWAY_FLOWS_VENDOR_SHOPIFY_TOKEN',
      },
      { allowEnvVendorSecrets: true },
    ).ok,
    true,
  );
  assert.equal(
    parseConnectBindingInput(
      'store-primary',
      {
        url: 'http://commerce-mcp:4105/api/mcp',
        authKind: 'header_ref',
        credentialRef: 'env:ARCHWAY_FLOWS_VENDOR_SHOPIFY_TOKEN',
      },
      { allowLoopbackConnectBindings: true, allowEnvVendorSecrets: true },
    ).ok,
    true,
  );
  for (const blockedRef of [
    'env:DATABASE_URL',
    'env:PATH',
    'env:ARCHWAY_FLOWS_WH_SHOPIFY',
    'env:SHOPIFY_TOKEN',
    'env:ARCHWAY_FLOWS_VENDOR_lowercase',
  ]) {
    assert.deepEqual(
      parseConnectBindingInput(
        'store-primary',
        {
          url: 'https://mcp.partner-tools.com/mcp',
          authKind: 'header_ref',
          credentialRef: blockedRef,
        },
        { allowEnvVendorSecrets: true },
      ),
      { ok: false, error: 'invalid_credential_ref' },
      `${blockedRef} must be rejected even when allowEnvVendorSecrets is true`,
    );
  }

  let nextCode = 200;
  const server = createServer((_req, res) => {
    res.writeHead(nextCode, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const localUrl = `http://127.0.0.1:${addr.port}/api/mcp`;
  try {
    assert.deepEqual(await probeConnectBindingHealth(localUrl), { status: 'unreachable', error: 'binding_url_forbidden' });
    assert.deepEqual(await probeConnectBindingHealth(localUrl, { allowLoopbackConnectBindings: true }), { status: 'connected' });
    nextCode = 404;
    assert.deepEqual(await probeConnectBindingHealth(localUrl, { allowLoopbackConnectBindings: true }), { status: 'unreachable', error: 'http_404' });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('direct Shopify webhooks preserve shopDomain, apiVersion, and triggeredAt headers', () => {
  const secret = 'shopify-direct-webhook-secret-0123456789';
  const raw = Buffer.from(JSON.stringify({ id: 5511, name: '#5511', total_price: '125.00' }));
  const hmac = createHmac('sha256', secret).update(raw).digest('base64');

  const verified = verifyProviderWebhook({
    provider: 'shopify',
    rawBody: raw,
    headers: new Headers({
      'x-shopify-hmac-sha256': hmac,
      'x-shopify-topic': 'orders/create',
      'x-shopify-webhook-id': 'sh_wh_5511',
      'x-shopify-shop-domain': 'acme-store.myshopify.com',
      'x-shopify-api-version': '2026-10',
      'x-shopify-triggered-at': '2026-04-01T12:34:56.789Z',
    }),
    secret,
    canonicalUrl: 'https://flows.example.com/v1/ingress/webhooks/flw_tok',
    nowSec: NOW,
  });

  assert.equal(verified.ok, true);
  if (verified.ok && verified.kind === 'event') {
    assert.equal(verified.shopDomain, 'acme-store.myshopify.com');
    assert.equal(verified.apiVersion, '2026-10');
    assert.equal(verified.triggeredAt, '2026-04-01T12:34:56.789Z');
  }
});

test('Shopify payload normalizer enriches commerce recipe fields and inventory_levels/update respects thresholds and stock increases', () => {
  const normalizedOrder = normalizeShopifyEventPayload('orders/create', {
    id: 98765,
    name: '#4821',
    total_price: '785.50',
    currency: 'USD',
    financial_status: 'paid',
    fulfillment_status: null,
    customer: { id: 441 },
    line_items: [{ sku: 'JACKET-XL', quantity: 1 }],
  });

  assert.equal(normalizedOrder.id, 98765);
  assert.equal(normalizedOrder.total_price, '785.50');
  assert.equal(normalizedOrder.order_id, '98765');
  assert.equal(normalizedOrder.total_cents, 78550);
  assert.equal(normalizedOrder.order_number, '4821');
  assert.equal(normalizedOrder.fulfillment_status, 'unfulfilled');
  assert.equal(normalizedOrder.financial_status, 'paid');
  assert.equal(normalizedOrder.customer_id, '441');
  assert.equal(normalizedOrder.sku, 'JACKET-XL');

  assert.equal(resolveShopifyEventName('inventory_levels/update', { inventory_item_id: 1, available: 50 }), 'inventory_updated');
  assert.equal(resolveShopifyEventName('inventory_levels/update', { inventory_item_id: 1, available: 10 }), 'inventory_low');
  assert.equal(resolveShopifyEventName('inventory_levels/update', { inventory_item_id: 1, available: 2 }), 'inventory_low');
  assert.equal(
    resolveShopifyEventName('inventory_levels/update', { inventory_item_id: 1, available: 8, previous_available: 2 }),
    'inventory_updated',
    'stock increase must emit inventory_updated, not inventory_low',
  );
  assert.equal(
    resolveShopifyEventName('inventory_levels/update', { inventory_item_id: 1, available: 8, reorder_threshold: 5 }),
    'inventory_updated',
  );
  assert.equal(
    resolveShopifyEventName('inventory_levels/update', { inventory_item_id: 1, available: 4, reorder_threshold: 5 }),
    'inventory_low',
  );
});

test('Shopify vendor webhook adapter creates, lists, recovers existing subscriptions, deletes, and pins *.myshopify.com', async () => {
  assert.equal(SHOPIFY_ADMIN_API_VERSION, '2026-10');
  assert.ok(VENDOR_WEBHOOK_VENDORS.includes('shopify'));
  assert.equal(toShopifyGraphqlTopic('orders/create'), 'ORDERS_CREATE');
  assert.equal(toShopifyGraphqlTopic('inventory_levels/update'), 'INVENTORY_LEVELS_UPDATE');
  assert.equal(toShopifyGraphqlTopic('ORDERS_PAID'), 'ORDERS_PAID');

  const calls: Array<{ url: string; token: string | null; body: Json }> = [];
  const shopDomain = 'acme-shop.myshopify.com';
  const subGid = 'gid://shopify/WebhookSubscription/4455667788';
  const shopToken = 'shpat_unit_test_admin_token_0001';

  const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body ?? '{}')) as Json;
    calls.push({ url, token: headers.get('x-shopify-access-token'), body });
    if (String(body.query).includes('webhookSubscriptionCreate')) {
      if (calls.length === 1) {
        return Response.json({
          data: {
            webhookSubscriptionCreate: {
              webhookSubscription: null,
              userErrors: [{ field: ['webhookSubscription', 'callbackUrl'], message: 'Address for this topic has already been taken' }],
            },
          },
        });
      }
      return Response.json({
        data: {
          webhookSubscriptionCreate: {
            webhookSubscription: { id: subGid, topic: 'ORDERS_CREATE' },
            userErrors: [],
          },
        },
      });
    }
    if (String(body.query).includes('webhookSubscriptions(')) {
      return Response.json({
        data: {
          webhookSubscriptions: {
            edges: [
              {
                node: {
                  id: subGid,
                  topic: 'ORDERS_CREATE',
                  endpoint: { callbackUrl: 'https://flows.example.com/v1/ingress/webhooks/flw_abc' },
                },
              },
            ],
          },
        },
      });
    }
    if (String(body.query).includes('webhookSubscriptionDelete')) {
      return Response.json({
        data: {
          webhookSubscriptionDelete: {
            deletedWebhookSubscriptionId: subGid,
            userErrors: [],
          },
        },
      });
    }
    return new Response('unexpected', { status: 500 });
  }) as unknown as typeof fetch;

  const listed = await listRemoteVendorWebhooks(
    { fetchImpl },
    { vendor: 'shopify', account: shopDomain, accessToken: shopToken },
  );
  assert.deepEqual(listed, [
    {
      webhookId: subGid,
      topic: 'ORDERS_CREATE',
      callbackUrl: 'https://flows.example.com/v1/ingress/webhooks/flw_abc',
    },
  ]);
  assert.equal(calls[0]?.url, `https://${shopDomain}/admin/api/${SHOPIFY_ADMIN_API_VERSION}/graphql.json`);
  assert.equal(calls[0]?.token, shopToken);

  await assert.rejects(
    listRemoteVendorWebhooks({ fetchImpl }, { vendor: 'shopify', account: 'evil.example.com', accessToken: shopToken }),
    (err: unknown) => err instanceof VendorWebhookError && err.code === 'invalid_account',
  );
});

test('Connect broker sends vendor targetHost, enforces allowedHosts fail-closed, and gates HTTP loopback/Compose hosts behind allowLoopbackConnectBroker', async () => {
  const bindingPool = {
    connect: async () => ({
      query: async (sql: string) => {
        if (sql.includes('FROM fl_state_kv')) {
          return {
            rows: [
              {
                value_json: {
                  url: 'https://connect.example.com/api/mcp',
                  authKind: 'header_ref',
                  credentialRef: 'connect:broker-profile/vendor_token',
                  displayName: 'Broker Profile',
                  enabled: true,
                },
              },
            ],
          };
        }
        return { rows: [] };
      },
      release() {},
    }),
  } as unknown as Pool;

  const observed: Array<{ url: string; body: Json }> = [];
  let nextAllowedHosts: unknown = undefined;
  const mockBrokerFetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Json;
    observed.push({ url: String(input), body });
    return Response.json({
      value: 'resolved_secret_token_0123456789',
      ...(nextAllowedHosts === undefined ? {} : { allowedHosts: nextAllowedHosts }),
    });
  }) as unknown as typeof fetch;

  const httpsRuntime = createVendorWebhookRuntime({
    pool: bindingPool,
    env: {
      ARCHWAY_CONNECT_URL: 'https://connect.example.com/api/mcp',
      ARCHWAY_CONNECT_TOKEN: 'broker-bearer-token-0123456789',
    },
    fetchImpl: mockBrokerFetch,
  });

  const vendorCases: Array<{ vendor: 'shopify' | 'stripe' | 'github' | 'linear' | 'zendesk'; account?: string; expectedHost: string; allowedHosts: string[] }> = [
    { vendor: 'shopify', account: 'acme-shop.myshopify.com', expectedHost: 'acme-shop.myshopify.com', allowedHosts: ['*.myshopify.com'] },
    { vendor: 'stripe', expectedHost: 'api.stripe.com', allowedHosts: ['api.stripe.com'] },
    { vendor: 'github', account: 'acme/store', expectedHost: 'api.github.com', allowedHosts: ['api.github.com'] },
    { vendor: 'linear', expectedHost: 'api.linear.app', allowedHosts: ['api.linear.app'] },
    { vendor: 'zendesk', account: 'acme-help', expectedHost: 'acme-help.zendesk.com', allowedHosts: ['*.zendesk.com'] },
  ];

  for (const vc of vendorCases) {
    nextAllowedHosts = vc.allowedHosts;
    const resolved = await httpsRuntime.credentialResolver({
      orgId: 'org_broker_unit',
      profileSlug: 'broker-profile',
      vendor: vc.vendor,
      flowSlug: 'test-flow',
      ...(vc.account === undefined ? {} : { account: vc.account }),
    });
    assert.deepEqual(resolved, {
      accessToken: 'resolved_secret_token_0123456789',
      credentialRef: 'connect:broker-profile/vendor_token',
    });
    const last = observed[observed.length - 1]!;
    assert.equal(last.url, 'https://connect.example.com/api/credentials/resolve');
    assert.equal(last.body.targetHost, vc.expectedHost);
  }

  for (const badAllowedHosts of [
    ['myshopify.com'],
    ['other.myshopify.com'],
    ['api.stripe.com'],
    [],
    ['*.com'],
    '*.myshopify.com',
  ]) {
    nextAllowedHosts = badAllowedHosts;
    const mismatch = await httpsRuntime.credentialResolver({
      orgId: 'org_broker_unit',
      profileSlug: 'broker-profile',
      vendor: 'shopify',
      flowSlug: 'test-flow',
      account: 'acme-shop.myshopify.com',
    });
    assert.equal(mismatch, null, `allowedHosts=${JSON.stringify(badAllowedHosts)} must fail closed`);
  }

  const callsBeforeInvalidAccount = observed.length;
  assert.equal(
    await httpsRuntime.credentialResolver({
      orgId: 'org_broker_unit',
      profileSlug: 'broker-profile',
      vendor: 'shopify',
      flowSlug: 'test-flow',
      account: 'evil.example.com',
    }),
    null,
  );
  assert.equal(observed.length, callsBeforeInvalidAccount, 'invalid vendor account must fail before calling broker');

  const neverFetch = (async () => {
    throw new Error('blocked broker endpoint must never be called');
  }) as unknown as typeof fetch;

  for (const defaultBlockedUrl of [
    'http://commerce-mcp:4105/api/mcp',
    'http://127.0.0.1:4105/api/mcp',
    'http://localhost:4105/api/mcp',
  ]) {
    const strictRuntime = createVendorWebhookRuntime({
      pool: bindingPool,
      env: {
        ARCHWAY_CONNECT_URL: defaultBlockedUrl,
        ARCHWAY_CONNECT_TOKEN: 'broker-bearer-token-0123456789',
      },
      fetchImpl: neverFetch,
    });
    assert.equal(
      await strictRuntime.credentialResolver({
        orgId: 'org_broker_unit',
        profileSlug: 'broker-profile',
        vendor: 'stripe',
        flowSlug: 'test-flow',
      }),
      null,
      `${defaultBlockedUrl} must be blocked when allowLoopbackConnectBroker is false`,
    );
  }

  nextAllowedHosts = ['acme-shop.myshopify.com'];
  const composeRuntime = createVendorWebhookRuntime({
    pool: bindingPool,
    env: {
      ARCHWAY_CONNECT_URL: 'http://commerce-mcp:4105/api/mcp',
      ARCHWAY_CONNECT_TOKEN: 'broker-bearer-token-0123456789',
    },
    allowLoopbackConnectBroker: true,
    fetchImpl: mockBrokerFetch,
  });
  const composeResolved = await composeRuntime.credentialResolver({
    orgId: 'org_broker_unit',
    profileSlug: 'broker-profile',
    vendor: 'shopify',
    flowSlug: 'test-flow',
    account: 'acme-shop.myshopify.com',
  });
  assert.deepEqual(composeResolved, {
    accessToken: 'resolved_secret_token_0123456789',
    credentialRef: 'connect:broker-profile/vendor_token',
  });
  assert.equal(observed[observed.length - 1]?.url, 'http://commerce-mcp:4105/api/credentials/resolve');
  assert.equal(observed[observed.length - 1]?.body.targetHost, 'acme-shop.myshopify.com');

  for (const alwaysBlockedUrl of [
    'http://metadata:4105/api/mcp',
    'http://instance-data:4105/api/mcp',
    'http://metadata.google.internal/api/mcp',
    'http://169.254.169.254/api/mcp',
    'http://10.0.0.5:4105/api/mcp',
    'http://external-broker.example.com/api/mcp',
  ]) {
    const blockedRuntime = createVendorWebhookRuntime({
      pool: bindingPool,
      env: {
        ARCHWAY_CONNECT_URL: alwaysBlockedUrl,
        ARCHWAY_CONNECT_TOKEN: 'broker-bearer-token-0123456789',
      },
      allowLoopbackConnectBroker: true,
      fetchImpl: neverFetch,
    });
    assert.equal(
      await blockedRuntime.credentialResolver({
        orgId: 'org_broker_unit',
        profileSlug: 'broker-profile',
        vendor: 'stripe',
        flowSlug: 'test-flow',
      }),
      null,
      `${alwaysBlockedUrl} must remain blocked even when allowLoopbackConnectBroker is true`,
    );
  }
});

test('Postgres 18 FORCE RLS: internal secret rotation, REST flow lifecycle (runs/patch/delete), direct Shopify headers, Shopify GraphQL lifecycle, and Connect broker resolution', async (t) => {
  const pool = await openPgPool(t);
  if (!pool) return;

  const suffix = randomUUID().slice(0, 8);
  const orgId = `org_hard_${suffix}`;
  const tokAdmin = `tok_admin_${suffix}`;
  const tokEditor = `tok_editor_${suffix}`;
  const tokViewer = `tok_viewer_${suffix}`;
  const currentInternal = `internal-current-${suffix}-0000000001`;
  const previousInternal = `internal-previous-${suffix}-000000001`;
  const unknownInternal = `internal-unknown-${suffix}-0000000001`;
  const shopifyWebhookSecret = `shopify-wh-secret-${suffix}-000000001`;
  const shopifyBridgeSecret = `shopify-bridge-secret-${suffix}-00001`;
  const shopifyAdminToken = `shpat_live_token_${suffix}_00000001`;
  const shopDomain = `hardening-${suffix}.myshopify.com`;
  const shopId = String(100_000_000 + Math.floor(Math.random() * 800_000_000));

  const startedRuns: StartWorkflowRequest[] = [];
  const syncedSchedules: SyncScheduleRequest[] = [];
  const deletedSchedules: Array<{ orgId: string; scheduleId: string }> = [];
  const shopifyGraphqlCalls: Array<{ url: string; op: string; variables: Json }> = [];
  const brokerCalls: Array<{ url: string; auth: string | null; orgId: string | null; body: Json }> = [];
  let createdShopifySubCounter = 0;

  const shopifyVendorFetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = String(input);
    const parsed = JSON.parse(String(init?.body ?? '{}')) as Json;
    const query = String(parsed.query ?? '');
    if (query.includes('webhookSubscriptionCreate')) {
      createdShopifySubCounter += 1;
      const gid = `gid://shopify/WebhookSubscription/${9000 + createdShopifySubCounter}`;
      shopifyGraphqlCalls.push({ url, op: 'create', variables: parsed.variables });
      return Response.json({
        data: { webhookSubscriptionCreate: { webhookSubscription: { id: gid, topic: parsed.variables.topic }, userErrors: [] } },
      });
    }
    if (query.includes('webhookSubscriptionDelete')) {
      shopifyGraphqlCalls.push({ url, op: 'delete', variables: parsed.variables });
      return Response.json({
        data: { webhookSubscriptionDelete: { deletedWebhookSubscriptionId: parsed.variables.id, userErrors: [] } },
      });
    }
    return new Response('unexpected', { status: 400 });
  }) as unknown as typeof fetch;

  const brokerFetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body ?? '{}')) as Json;
    brokerCalls.push({
      url: String(input),
      auth: headers.get('authorization'),
      orgId: headers.get('x-archway-org-id'),
      body,
    });
    if (body.credentialKey === 'shopify_admin' && body.credentialRef === 'connect:broker-profile/shopify_admin') {
      return Response.json({ value: shopifyAdminToken, allowedHosts: ['*.myshopify.com'] });
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof fetch;

  const vendorRuntime = createVendorWebhookRuntime({
    pool,
    env: {
      ARCHWAY_FLOWS_VENDOR_SHOPIFY_MAIN: shopifyAdminToken,
      ARCHWAY_CONNECT_URL: 'http://127.0.0.1:4105/api/mcp',
      ARCHWAY_CONNECT_TOKEN: 'broker-bearer-token-0123456789',
    },
    allowLoopbackConnectBroker: true,
    fallbackWebhookSecretResolver: (ref) => (ref === 'env:ARCHWAY_FLOWS_WH_SHOPIFY' ? shopifyWebhookSecret : null),
    fetchImpl: brokerFetch,
  });

  const insecureBrokerRuntime = createVendorWebhookRuntime({
    pool,
    env: {
      ARCHWAY_CONNECT_URL: 'http://external-broker.example.com/api/mcp',
      ARCHWAY_CONNECT_TOKEN: 'broker-bearer-token-0123456789',
    },
    allowLoopbackConnectBroker: true,
    fetchImpl: (async () => { throw new Error('must not send bearer token over plaintext non-loopback HTTP'); }) as unknown as typeof fetch,
  });

  const loopbackOnlyApp = createApp({
    pool,
    rateLimiters: createIngressOnlyRateLimiters(new TenantRateLimiter({ capacity: 1000, refillPerSec: 1000 })),
    controlPlaneRateLimiter: new TenantRateLimiter({ capacity: 1000, refillPerSec: 1000 }),
    allowLoopbackConnectBindings: true,
    authResolver: createStaticTokenAuthResolver({
      [tokEditor]: { orgId, actorId: 'editor_1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: currentInternal,
    workflowStarter: {
      async startWorkflow() {
        throw new Error('unused');
      },
    },
  });

  const app = createApp({
    pool,
    rateLimiters: createIngressOnlyRateLimiters(new TenantRateLimiter({ capacity: 1000, refillPerSec: 1000 })),
    controlPlaneRateLimiter: new TenantRateLimiter({ capacity: 1000, refillPerSec: 1000 }),
    allowLoopbackConnectBindings: true,
    allowEnvVendorSecrets: true,
    authResolver: createStaticTokenAuthResolver({
      [tokAdmin]: { orgId, actorId: 'admin_1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      [tokEditor]: { orgId, actorId: 'editor_1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
      [tokViewer]: { orgId, actorId: 'viewer_1', orgRole: 'viewer', scopes: ['flows:read'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: currentInternal,
    previousInternalAuthSecrets: [previousInternal],
    publicBaseUrl: 'https://flows.example.com',
    shopifyBridgeSecret,
    shopifyOrgResolver: ({ shopId: s }) => (s === shopId ? orgId : null),
    webhookSecretResolver: vendorRuntime.webhookSecretResolver,
    vendorCredentialResolver: vendorRuntime.credentialResolver,
    vendorWebhookFetch: shopifyVendorFetch,
    nowSec: () => NOW,
    workflowStarter: {
      async startWorkflow(req) {
        startedRuns.push(req);
        return { workflowId: req.workflowId, runId: `run_${randomUUID().slice(0, 8)}`, alreadyExists: false };
      },
      async syncSchedule(req) {
        syncedSchedules.push(req);
      },
      async deleteSchedule(o, scheduleId) {
        deletedSchedules.push({ orgId: o, scheduleId });
      },
    },
  });

  const signedInternal = (method: string, path: string, bodyObj: unknown, secret: string) => {
    const raw = bodyObj === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(bodyObj));
    return app.request(path, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-archway-org-id': orgId,
        'x-archway-internal-signature': signInternalRequest(method, path, raw, secret, NOW),
      },
      ...(bodyObj === undefined ? {} : { body: raw }),
    });
  };
  const signedInternalOrg = (method: string, path: string, bodyObj: unknown, secret: string) => {
    const raw = Buffer.from(JSON.stringify(bodyObj));
    return app.request(path, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-archway-org-id': orgId,
        'x-archway-internal-signature': signInternalOrgRequest(method, path, raw, secret, orgId, NOW),
      },
      body: raw,
    });
  };

  assert.equal((await signedInternal('PUT', `/internal/orgs/${orgId}/quotas`, { max_runs_per_day: 20 }, previousInternal)).status, 200);
  assert.equal((await signedInternal('PUT', `/internal/orgs/${orgId}/quotas`, { max_runs_per_day: 25 }, currentInternal)).status, 200);
  assert.equal((await signedInternal('PUT', `/internal/orgs/${orgId}/quotas`, { max_runs_per_day: 30 }, unknownInternal)).status, 401);

  assert.equal((await signedInternal('PUT', `/internal/orgs/${orgId}/link-limits`, { max_open_runs_per_link: 10 }, previousInternal)).status, 200);
  assert.equal((await signedInternal('PUT', `/internal/state/${orgId}/rot/k1`, { value: { ok: 1 } }, previousInternal)).status, 200);
  assert.equal((await signedInternal('GET', `/internal/state/${orgId}/rot/k1`, undefined, previousInternal)).status, 200);
  assert.equal((await signedInternal('POST', `/internal/dedupe/${orgId}/rot/d1`, { ttlSec: 60 }, previousInternal)).status, 200);
  assert.equal((await signedInternal('POST', '/internal/runs/register', { org_id: orgId, flow_slug: 'missing', flow_version_id: 'v1', workflow_id: 'wf_1', run_id: 'r_1' }, previousInternal)).status, 404);
  assert.equal((await signedInternal('POST', '/internal/runs/missing-run/steps', { org_id: orgId, run_id: 'missing-run', node_id: 'n1', status: 'succeeded' }, previousInternal)).status, 404);
  assert.equal((await signedInternal('POST', '/internal/runs/missing-run/steps/batch', { org_id: orgId, run_id: 'missing-run', steps: [{ node_id: 'n1', status: 'succeeded' }] }, previousInternal)).status, 404);
  assert.equal((await signedInternalOrg('POST', `/internal/triggers/poll/${orgId}/missing-poll/cursor`, { flowId: 'f1', flowVersionId: 'v1' }, previousInternal)).status, 404);
  assert.equal((await signedInternalOrg('POST', `/internal/triggers/poll/${orgId}/missing-poll`, { flowId: 'f1', flowVersionId: 'v1', expectedRevision: 0, items: [] }, previousInternal)).status, 404);
  assert.equal((await signedInternalOrg('POST', `/internal/triggers/poll/${orgId}/missing-poll/cursor`, { flowId: 'f1', flowVersionId: 'v1' }, unknownInternal)).status, 401);

  const putEnvRejected = await loopbackOnlyApp.request('/v1/connect/bindings/shopify-env', {
    method: 'PUT',
    headers: bearer(tokEditor),
    body: JSON.stringify({
      url: 'http://commerce-mcp:4105/api/mcp',
      authKind: 'header_ref',
      credentialRef: 'env:ARCHWAY_FLOWS_VENDOR_SHOPIFY_MAIN',
    }),
  });
  assert.equal(putEnvRejected.status, 400);
  assert.deepEqual(await putEnvRejected.json(), { ok: false, error: 'invalid_credential_ref' });

  const putEnvBinding = await app.request('/v1/connect/bindings/shopify-env', {
    method: 'PUT',
    headers: bearer(tokEditor),
    body: JSON.stringify({
      url: 'http://commerce-mcp:4105/api/mcp',
      authKind: 'header_ref',
      credentialRef: 'env:ARCHWAY_FLOWS_VENDOR_SHOPIFY_MAIN',
    }),
  });
  assert.equal(putEnvBinding.status, 201);

  const putDatabaseUrlRejected = await app.request('/v1/connect/bindings/shopify-bad-env', {
    method: 'PUT',
    headers: bearer(tokEditor),
    body: JSON.stringify({
      url: 'http://commerce-mcp:4105/api/mcp',
      authKind: 'header_ref',
      credentialRef: 'env:DATABASE_URL',
    }),
  });
  assert.equal(putDatabaseUrlRejected.status, 400);
  assert.deepEqual(await putDatabaseUrlRejected.json(), { ok: false, error: 'invalid_credential_ref' });

  const putBrokerBinding = await loopbackOnlyApp.request('/v1/connect/bindings/broker-profile', {
    method: 'PUT',
    headers: bearer(tokEditor),
    body: JSON.stringify({
      url: 'http://commerce-mcp:4105/api/mcp',
      authKind: 'header_ref',
      credentialRef: 'connect:broker-profile/shopify_admin',
    }),
  });
  assert.equal(putBrokerBinding.status, 201);

  const resolvedFromBroker = await vendorRuntime.credentialResolver({
    orgId,
    profileSlug: 'broker-profile',
    vendor: 'shopify',
    flowSlug: 'any-flow',
    account: shopDomain,
  });
  assert.deepEqual(resolvedFromBroker, {
    accessToken: shopifyAdminToken,
    credentialRef: 'connect:broker-profile/shopify_admin',
  });
  assert.equal(brokerCalls.length, 1);
  assert.equal(brokerCalls[0]?.url, 'http://127.0.0.1:4105/api/credentials/resolve');
  assert.equal(brokerCalls[0]?.auth, 'Bearer broker-bearer-token-0123456789');
  assert.equal(brokerCalls[0]?.orgId, orgId);
  assert.equal(brokerCalls[0]?.body.targetHost, shopDomain);
  assert.equal(
    await insecureBrokerRuntime.credentialResolver({
      orgId,
      profileSlug: 'broker-profile',
      vendor: 'shopify',
      flowSlug: 'any-flow',
      account: shopDomain,
    }),
    null,
  );

  const manualSlug = `manual-flow-${suffix}`;
  const manualDef = {
    schema: SCHEMA,
    slug: manualSlug,
    title: 'Manual Lifecycle Flow',
    tenant: { connectProfileSlug: 'shopify-env' },
    trigger: { id: 'on_manual', type: 'manual' },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'on_manual', port: 'out', to: 'done' }],
  };
  assert.equal((await app.request('/v1/flows', { method: 'POST', headers: bearer(tokAdmin), body: JSON.stringify({ slug: manualSlug, title: 'Manual Lifecycle Flow' }) })).status, 201);
  const mVer = (await (await app.request(`/v1/flows/${manualSlug}/versions`, { method: 'POST', headers: bearer(tokAdmin), body: JSON.stringify({ definition: manualDef }) })).json()) as Json;

  assert.equal((await app.request(`/v1/flows/${manualSlug}/runs`, { method: 'POST', headers: bearer(tokEditor), body: '{}' })).status, 409);
  assert.equal((await app.request(`/v1/flows/${manualSlug}`, { method: 'PATCH', headers: bearer(tokEditor), body: JSON.stringify({ status: 'active' }) })).status, 409);

  assert.equal((await app.request(`/v1/flows/${manualSlug}/publish`, { method: 'POST', headers: bearer(tokAdmin), body: JSON.stringify({ version_id: mVer.id }) })).status, 200);

  assert.equal((await app.request(`/v1/flows/${manualSlug}/runs`, { method: 'POST', headers: bearer(tokViewer), body: '{}' })).status, 403);

  const run1Res = await app.request(`/v1/flows/${manualSlug}/runs`, {
    method: 'POST',
    headers: bearer(tokEditor),
    body: JSON.stringify({ payload: { order_id: 'ord_500' }, idempotencyKey: `idem-${suffix}` }),
  });
  assert.equal(run1Res.status, 201);
  const run1 = (await run1Res.json()) as Json;
  assert.equal(run1.ok, true);
  assert.equal(run1.flow_slug, manualSlug);
  assert.equal(run1.status, 'running');
  assert.equal(startedRuns.length, 1);
  assert.equal(startedRuns[0]?.event.order_id, 'ord_500');
  assert.equal(startedRuns[0]?.event.trigger, 'manual');

  const run1DupRes = await app.request(`/v1/flows/${manualSlug}/runs`, {
    method: 'POST',
    headers: bearer(tokEditor),
    body: JSON.stringify({ payload: { order_id: 'ord_500' }, idempotencyKey: `idem-${suffix}` }),
  });
  assert.equal(run1DupRes.status, 200);
  const run1Dup = (await run1DupRes.json()) as Json;
  assert.equal(run1Dup.deduplicated, true);
  assert.equal(run1Dup.run_record_id, run1.run_record_id);
  assert.equal(startedRuns.length, 1);

  const shopifyHookSlug = `shopify-hook-${suffix}`;
  const shopifyHookDef = {
    schema: SCHEMA,
    slug: shopifyHookSlug,
    title: 'Shopify Native Webhook Flow',
    tenant: { connectProfileSlug: 'shopify-env' },
    trigger: {
      id: 'on_order',
      type: 'webhook',
      provider: 'shopify',
      eventTypes: ['orders/create'],
      autoProvision: true,
      vendorWebhook: {
        account: shopDomain,
        events: ['orders/create'],
        webhookSecretRef: 'env:ARCHWAY_FLOWS_WH_SHOPIFY',
      },
    },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'on_order', port: 'out', to: 'done' }],
  };
  assert.equal((await app.request('/v1/flows', { method: 'POST', headers: bearer(tokAdmin), body: JSON.stringify({ slug: shopifyHookSlug, title: 'Shopify Native Webhook Flow' }) })).status, 201);
  const shVer = (await (await app.request(`/v1/flows/${shopifyHookSlug}/versions`, { method: 'POST', headers: bearer(tokAdmin), body: JSON.stringify({ definition: shopifyHookDef }) })).json()) as Json;
  const shPubRes = await app.request(`/v1/flows/${shopifyHookSlug}/publish`, {
    method: 'POST',
    headers: bearer(tokAdmin),
    body: JSON.stringify({ version_id: shVer.id }),
  });
  assert.equal(shPubRes.status, 200);
  const shPub = (await shPubRes.json()) as Json;
  assert.equal(shPub.vendor_webhooks?.[0]?.provider, 'shopify');
  assert.equal(shPub.vendor_webhooks?.[0]?.status, 'active');
  assert.equal(shopifyGraphqlCalls.filter(c => c.op === 'create').length, 1);
  assert.equal(shopifyGraphqlCalls[0]?.variables.topic, 'ORDERS_CREATE');

  assert.equal((await app.request(`/v1/flows/${shopifyHookSlug}/runs`, { method: 'POST', headers: bearer(tokEditor), body: '{}' })).status, 422);

  const mintHookRes = await app.request(`/v1/flows/${shopifyHookSlug}/webhook-token`, {
    method: 'POST',
    headers: bearer(tokAdmin),
    body: JSON.stringify({ webhook_secret_ref: 'env:ARCHWAY_FLOWS_WH_SHOPIFY' }),
  });
  assert.equal(mintHookRes.status, 201);
  const mintedHook = (await mintHookRes.json()) as Json;
  const rawOrder = JSON.stringify({ id: 7070, name: '#7070', total_price: '99.95' });
  const orderHmac = createHmac('sha256', shopifyWebhookSecret).update(rawOrder).digest('base64');
  const directRes = await app.request(mintedHook.ingress_path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-shopify-hmac-sha256': orderHmac,
      'x-shopify-topic': 'orders/create',
      'x-shopify-webhook-id': `sh_direct_${suffix}`,
      'x-shopify-shop-domain': shopDomain,
      'x-shopify-api-version': '2026-10',
      'x-shopify-triggered-at': '2026-04-01T15:00:00Z',
    },
    body: rawOrder,
  });
  assert.equal(directRes.status, 202);
  const directStarted = startedRuns[startedRuns.length - 1]!;
  assert.equal(directStarted.event.shopDomain, shopDomain);
  assert.equal(directStarted.event.apiVersion, '2026-10');
  assert.equal(directStarted.event.triggeredAt, '2026-04-01T15:00:00Z');

  // P0-6 (Postgres 18): 64-bit Shopify IDs > Number.MAX_SAFE_INTEGER stay exact distinct strings end-to-end
  for (const [orderId, customerId, lineItemId] of [
    ['820982911946154501', '820982911946154502', '820982911946154501'],
    ['820982911946154502', '820982911946154501', '820982911946154502'],
  ] as const) {
    const raw64 = `{"id":${orderId},"name":"#64","total_price":"199.00","quantity":101,"customer":{"id":${customerId}},"line_items":[{"id":${lineItemId},"quantity":101}]}`;
    const sig64 = createHmac('sha256', shopifyWebhookSecret).update(raw64).digest('base64');
    const res64 = await app.request(mintedHook.ingress_path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-shopify-hmac-sha256': sig64,
        'x-shopify-topic': 'orders/create',
        'x-shopify-shop-domain': shopDomain,
      },
      body: raw64,
    });
    assert.equal(res64.status, 202);
    const started64: StartWorkflowRequest = startedRuns[startedRuns.length - 1]!;
    const payload64 = started64.event.payload as Json;
    assert.equal(payload64.id, orderId);
    assert.notEqual(payload64.id, '820982911946154500');
    assert.equal(payload64.customer.id, customerId);
    assert.equal(payload64.line_items[0].id, lineItemId);
    assert.equal(payload64.quantity, 101);
    assert.equal(started64.event.deliveryId, orderId);
  }

  // P0-8 (Postgres 18): worker step simulated: true provenance persists and surfaces cleanly on GET /v1/runs/:runId & /steps
  const pgSimStepRes = await signedInternal(
    'POST',
    `/internal/runs/${run1.run_record_id}/steps`,
    {
      org_id: orgId,
      run_id: run1.run_record_id,
      node_id: 'sim_demo_step',
      status: 'succeeded',
      simulated: true,
      output_json: { demo: 'receipt_1' },
    },
    currentInternal,
  );
  assert.equal(pgSimStepRes.status, 200);
  assert.equal(((await pgSimStepRes.json()) as Json).simulated, true);

  const pgBatchStepRes = await signedInternal(
    'POST',
    `/internal/runs/${run1.run_record_id}/steps/batch`,
    {
      org_id: orgId,
      run_id: run1.run_record_id,
      steps: [
        { node_id: 'sim_batch_step', status: 'succeeded', simulated: true, output_json: null },
        { node_id: 'live_batch_step', status: 'succeeded', simulated: false, output_json: { ok: true } },
      ],
    },
    currentInternal,
  );
  assert.equal(pgBatchStepRes.status, 200);

  const pgRunDetail = (await (await app.request(`/v1/runs/${run1.run_record_id}`, { headers: bearer(tokViewer) })).json()) as Json;
  assert.equal(pgRunDetail.has_simulated_steps, true);
  const pgRunSteps = ((await (await app.request(`/v1/runs/${run1.run_record_id}/steps`, { headers: bearer(tokViewer) })).json()) as Json).steps as Json[];
  assert.equal(pgRunSteps.find(s => s.node_id === 'sim_demo_step')?.simulated, true);
  assert.deepEqual(pgRunSteps.find(s => s.node_id === 'sim_demo_step')?.output_json, { demo: 'receipt_1' });
  assert.equal(pgRunSteps.find(s => s.node_id === 'sim_batch_step')?.simulated, true);
  assert.equal(pgRunSteps.find(s => s.node_id === 'live_batch_step')?.simulated, false);

  const withSchedule = buildFlowsConfigEnvelope({
    flows: [manualDef, shopifyHookDef],
    schedules: [{ slug: `sched-${suffix}`, flowSlug: manualSlug, cron: '0 * * * *', timezone: 'UTC', enabled: true }],
  });
  const plan = (await (await app.request('/v1/config/plan', { method: 'POST', headers: bearer(tokAdmin), body: JSON.stringify({ config: withSchedule }) })).json()) as Json;
  assert.equal(plan.ok, true, JSON.stringify(plan));
  const applied = await app.request('/v1/config/apply', {
    method: 'POST',
    headers: bearer(tokAdmin),
    body: JSON.stringify({ config: withSchedule, dry_run: false, expected_revision: plan.before_revision, plan_hash: plan.plan_hash }),
  });
  assert.equal(applied.status, 200);
  assert.ok(syncedSchedules.some(s => s.scheduleId === `sched-${suffix}`));

  const pauseManual = await app.request(`/v1/flows/${manualSlug}`, {
    method: 'PATCH',
    headers: bearer(tokEditor),
    body: JSON.stringify({ status: 'paused' }),
  });
  assert.equal(pauseManual.status, 200);
  assert.equal(((await pauseManual.json()) as Json).status, 'inactive');
  assert.ok(deletedSchedules.some(s => s.scheduleId === `sched-${suffix}`));

  const pauseShopify = await app.request(`/v1/flows/${shopifyHookSlug}`, {
    method: 'PATCH',
    headers: bearer(tokEditor),
    body: JSON.stringify({ status: 'inactive' }),
  });
  assert.equal(pauseShopify.status, 200);
  assert.equal(((await pauseShopify.json()) as Json).status, 'inactive');
  assert.equal(shopifyGraphqlCalls.filter(c => c.op === 'delete').length, 1);

  assert.equal((await app.request(`/v1/flows/${manualSlug}/runs`, { method: 'POST', headers: bearer(tokEditor), body: '{}' })).status, 409);

  const syncCountBeforeResume = syncedSchedules.length;
  const resumeManual = await app.request(`/v1/flows/${manualSlug}`, {
    method: 'PATCH',
    headers: bearer(tokEditor),
    body: JSON.stringify({ status: 'active' }),
  });
  assert.equal(resumeManual.status, 200);
  assert.ok(syncedSchedules.length > syncCountBeforeResume);

  const resumeShopify = await app.request(`/v1/flows/${shopifyHookSlug}`, {
    method: 'PATCH',
    headers: bearer(tokEditor),
    body: JSON.stringify({ status: 'active' }),
  });
  assert.equal(resumeShopify.status, 200);
  assert.equal(shopifyGraphqlCalls.filter(c => c.op === 'create').length, 2);

  // Non-auto-provisioned webhook trigger: pause ('paused' & 'inactive') -> resume preserves subscription_token_hash
  const stableHookSlug = `stable-hook-${suffix}`;
  const stableHookDef = {
    schema: SCHEMA,
    slug: stableHookSlug,
    title: 'Stable Webhook Token Flow',
    tenant: { connectProfileSlug: 'shopify-env' },
    trigger: { id: 'on_hook', type: 'webhook', provider: 'shopify' },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'on_hook', port: 'out', to: 'done' }],
  };
  assert.equal((await app.request('/v1/flows', { method: 'POST', headers: bearer(tokAdmin), body: JSON.stringify({ slug: stableHookSlug, title: 'Stable Webhook Token Flow' }) })).status, 201);
  const stableVerRes = await app.request(`/v1/flows/${stableHookSlug}/versions`, { method: 'POST', headers: bearer(tokAdmin), body: JSON.stringify({ definition: stableHookDef }) });
  assert.equal(stableVerRes.status, 201, await stableVerRes.clone().text());
  const stableVer = (await stableVerRes.json()) as Json;
  assert.equal((await app.request(`/v1/flows/${stableHookSlug}/publish`, { method: 'POST', headers: bearer(tokAdmin), body: JSON.stringify({ version_id: stableVer.id }) })).status, 200);
  const stableMintRes = await app.request(`/v1/flows/${stableHookSlug}/webhook-token`, {
    method: 'POST',
    headers: bearer(tokAdmin),
    body: JSON.stringify({ webhook_secret_ref: 'env:ARCHWAY_FLOWS_WH_SHOPIFY' }),
  });
  assert.equal(stableMintRes.status, 201);
  const stableMint = (await stableMintRes.json()) as Json;
  const stableSubBefore = await withOrgTx(pool, orgId, client =>
    client.query<{ flow_id: string; enabled: boolean; subscription_token_hash: string | null }>(
      'SELECT flow_id, enabled, subscription_token_hash FROM fl_trigger_subscriptions WHERE id=$1',
      [stableMint.subscription_id],
    ),
  );
  const stableFlowId = stableSubBefore.rows[0]!.flow_id;
  const originalTokenHash = stableSubBefore.rows[0]!.subscription_token_hash;
  assert.ok(originalTokenHash, 'minted webhook subscription must store token hash');

  const sendStableHook = (eventId: string) => {
    const payload = JSON.stringify({ id: eventId, total_price: '42.00' });
    const sig = createHmac('sha256', shopifyWebhookSecret).update(payload).digest('base64');
    return app.request(stableMint.ingress_path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-shopify-hmac-sha256': sig,
        'x-shopify-topic': 'orders/create',
        'x-shopify-webhook-id': eventId,
        'x-shopify-shop-domain': shopDomain,
      },
      body: payload,
    });
  };
  assert.equal((await sendStableHook(`wh_pre_${suffix}`)).status, 202);

  // Pause via 'paused' -> normalized to 'inactive', ingress blocked, token hash preserved
  const pauseStable1 = await app.request(`/v1/flows/${stableHookSlug}`, {
    method: 'PATCH',
    headers: bearer(tokEditor),
    body: JSON.stringify({ status: 'paused' }),
  });
  assert.equal(pauseStable1.status, 200);
  assert.equal(((await pauseStable1.json()) as Json).status, 'inactive');
  assert.equal((await sendStableHook(`wh_paused1_${suffix}`)).status, 401);
  const subWhilePaused = await withOrgTx(pool, orgId, client =>
    client.query<{ enabled: boolean; subscription_token_hash: string | null }>(
      'SELECT enabled, subscription_token_hash FROM fl_trigger_subscriptions WHERE id=$1',
      [stableMint.subscription_id],
    ),
  );
  assert.equal(subWhilePaused.rows[0]?.enabled, false);
  assert.equal(subWhilePaused.rows[0]?.subscription_token_hash, originalTokenHash);

  // Resume -> token hash intact and original ingress URL works immediately
  const resumeStable1 = await app.request(`/v1/flows/${stableHookSlug}`, {
    method: 'PATCH',
    headers: bearer(tokEditor),
    body: JSON.stringify({ status: 'active' }),
  });
  assert.equal(resumeStable1.status, 200);
  const subAfterResume = await withOrgTx(pool, orgId, client =>
    client.query<{ enabled: boolean; subscription_token_hash: string | null }>(
      'SELECT enabled, subscription_token_hash FROM fl_trigger_subscriptions WHERE id=$1',
      [stableMint.subscription_id],
    ),
  );
  assert.equal(subAfterResume.rows[0]?.enabled, true);
  assert.equal(subAfterResume.rows[0]?.subscription_token_hash, originalTokenHash);
  assert.equal((await sendStableHook(`wh_resumed1_${suffix}`)).status, 202);

  // Pause via 'inactive' -> resume -> original ingress URL still works
  const pauseStable2 = await app.request(`/v1/flows/${stableHookSlug}`, {
    method: 'PATCH',
    headers: bearer(tokEditor),
    body: JSON.stringify({ status: 'inactive' }),
  });
  assert.equal(pauseStable2.status, 200);
  assert.equal(((await pauseStable2.json()) as Json).status, 'inactive');
  assert.equal((await sendStableHook(`wh_paused2_${suffix}`)).status, 401);
  assert.equal(
    (await app.request(`/v1/flows/${stableHookSlug}`, { method: 'PATCH', headers: bearer(tokEditor), body: JSON.stringify({ status: 'active' }) })).status,
    200,
  );
  assert.equal((await sendStableHook(`wh_resumed2_${suffix}`)).status, 202);

  // Archive RBAC & cleanup via PATCH { status: 'archived' }: editor gets 403, admin succeeds & cleans up pins/error_flow_id/tokens; unarchive is 409
  const manualWithErrVer = (await (await app.request(`/v1/flows/${manualSlug}/versions`, {
    method: 'POST',
    headers: bearer(tokAdmin),
    body: JSON.stringify({ definition: { ...manualDef, errorFlowSlug: stableHookSlug } }),
  })).json()) as Json;
  assert.equal((await app.request(`/v1/flows/${manualSlug}/publish`, { method: 'POST', headers: bearer(tokAdmin), body: JSON.stringify({ version_id: manualWithErrVer.id }) })).status, 200);
  await withOrgTx(pool, orgId, client =>
    client.query(
      'INSERT INTO fl_pinned_data (org_id, flow_id, node_id, payload_json, updated_by) VALUES ($1, $2, $3, $4, $5)',
      [orgId, stableFlowId, 'done', JSON.stringify({ pinned: true }), 'admin_1'],
    ),
  );

  const editorArchive = await app.request(`/v1/flows/${stableHookSlug}`, {
    method: 'PATCH',
    headers: bearer(tokEditor),
    body: JSON.stringify({ status: 'archived' }),
  });
  assert.equal(editorArchive.status, 403);

  const adminArchive = await app.request(`/v1/flows/${stableHookSlug}`, {
    method: 'PATCH',
    headers: bearer(tokAdmin),
    body: JSON.stringify({ status: 'archived' }),
  });
  assert.equal(adminArchive.status, 200);
  assert.equal(((await adminArchive.json()) as Json).status, 'archived');
  assert.equal((await sendStableHook(`wh_archived_${suffix}`)).status, 401);

  await withOrgTx(pool, orgId, async (client) => {
    const pins = await client.query('SELECT node_id FROM fl_pinned_data WHERE flow_id=$1', [stableFlowId]);
    assert.equal(pins.rows.length, 0, 'PATCH archive must clean up fl_pinned_data');
    const refErr = await client.query<{ error_flow_id: string | null }>('SELECT error_flow_id FROM fl_flows WHERE slug=$1', [manualSlug]);
    assert.equal(refErr.rows[0]?.error_flow_id, null, 'PATCH archive must clear referencing error_flow_id');
    const subArchived = await client.query<{ enabled: boolean; subscription_token_hash: string | null }>(
      'SELECT enabled, subscription_token_hash FROM fl_trigger_subscriptions WHERE id=$1',
      [stableMint.subscription_id],
    );
    assert.equal(subArchived.rows[0]?.enabled, false);
    assert.equal(subArchived.rows[0]?.subscription_token_hash, null, 'PATCH archive must clear subscription_token_hash');
  });

  for (const unarchiveStatus of ['active', 'inactive', 'paused']) {
    const unarchiveRes = await app.request(`/v1/flows/${stableHookSlug}`, {
      method: 'PATCH',
      headers: bearer(tokAdmin),
      body: JSON.stringify({ status: unarchiveStatus }),
    });
    assert.equal(unarchiveRes.status, 409);
    assert.equal(((await unarchiveRes.json()) as Json).error, 'flow_archived');
  }

  assert.equal((await app.request(`/v1/flows/${shopifyHookSlug}`, { method: 'DELETE', headers: bearer(tokEditor) })).status, 403);
  const delShopify = await app.request(`/v1/flows/${shopifyHookSlug}`, { method: 'DELETE', headers: bearer(tokAdmin) });
  assert.equal(delShopify.status, 200);
  const delBody = (await delShopify.json()) as Json;
  assert.equal(delBody.ok, true);
  assert.equal(delBody.status, 'archived');
  assert.equal(delBody.deleted, true);
  assert.ok(delBody.deleted_subscriptions >= 1);
  assert.equal(shopifyGraphqlCalls.filter(c => c.op === 'delete').length, 2);

  const unarchiveDeleted = await app.request(`/v1/flows/${shopifyHookSlug}`, {
    method: 'PATCH',
    headers: bearer(tokAdmin),
    body: JSON.stringify({ status: 'active' }),
  });
  assert.equal(unarchiveDeleted.status, 409);
  assert.equal(((await unarchiveDeleted.json()) as Json).error, 'flow_archived');

  const activeList = (await (await app.request('/v1/flows', { headers: bearer(tokViewer) })).json()) as { flows: Json[] };
  assert.equal(activeList.flows.some(f => f.slug === shopifyHookSlug), false);
  const allList = (await (await app.request('/v1/flows?include_archived=true', { headers: bearer(tokViewer) })).json()) as { flows: Json[] };
  assert.equal(allList.flows.some(f => f.slug === shopifyHookSlug && f.status === 'archived'), true);
  const fetchedArchived = (await (await app.request(`/v1/flows/${shopifyHookSlug}`, { headers: bearer(tokViewer) })).json()) as Json;
  assert.equal(fetchedArchived.status, 'archived');

  await withOrgTx(pool, orgId, async (client) => {
    const subs = await client.query('SELECT id FROM fl_trigger_subscriptions WHERE flow_id=$1', [delBody.id]);
    assert.equal(subs.rows.length, 0);
    const vers = await client.query('SELECT id FROM fl_flow_versions WHERE flow_id=$1', [delBody.id]);
    assert.equal(vers.rows.length, 1);
  });

  const sendBridgeEvent = async (topic: string, payload: Json) => {
    const pathname = '/v1/ingress/shopify/events';
    const rawBody = JSON.stringify({ eventId: `evt_${randomUUID().replace(/-/g, '').slice(0, 16)}`, topic, payload });
    const nonce = `nonce_${randomUUID().replace(/-/g, '')}`;
    const timestamp = String(NOW);
    const sig = signShopifyFlowsBridgeRequest({
      secret: shopifyBridgeSecret,
      method: 'POST',
      pathname,
      shopDomain,
      shopId,
      timestamp,
      nonce,
      rawBody,
    });
    const res = await app.request(pathname, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-archway-shop': shopDomain,
        'x-archway-shop-id': shopId,
        'x-archway-timestamp': timestamp,
        'x-archway-nonce': nonce,
        'x-archway-signature': sig,
      },
      body: rawBody,
    });
    return { status: res.status, body: (await res.json()) as Json };
  };

  const restock = await sendBridgeEvent('inventory_levels/update', { inventory_item_id: 42, available: 50 });
  assert.equal(restock.status, 200);
  assert.equal(restock.body.eventName, 'inventory_updated');

  const lowStock = await sendBridgeEvent('inventory_levels/update', { inventory_item_id: 42, available: 3 });
  assert.equal(lowStock.status, 200);
  assert.equal(lowStock.body.eventName, 'inventory_low');

  const auditRes = (await (await app.request('/v1/audit/export', { headers: bearer(tokAdmin) })).json()) as { entries: Array<{ action: string }> };
  const actions = new Set(auditRes.entries.map(e => e.action));
  for (const expectedAction of ['flow.run_started', 'flow.paused', 'flow.resumed', 'flow.archived', 'flow.deleted']) {
    assert.ok(actions.has(expectedAction), `audit log missing ${expectedAction}`);
  }

  // Real PG18 draft save + publish rejection for unresolved migration placeholders (top-level + inside for_each)
  const migSlug = `mig-placeholder-${suffix}`;
  const migDraftWithPlaceholders = {
    schema: SCHEMA,
    slug: migSlug,
    title: 'Imported Draft With Placeholders',
    tenant: { connectProfileSlug: 'shopify-env' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'top_placeholder', type: 'noop', title: 'Unmapped Slack Action', config: { migrationPlaceholder: true } },
      {
        id: 'loop_orders',
        type: 'for_each',
        items: { $expr: 'trigger.items' },
        maxIterations: 10,
        body: {
          nodes: [
            { id: 'loop_placeholder', type: 'noop', title: 'Unmapped Loop Step', migrationPlaceholder: true },
          ],
          edges: [],
        },
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'top_placeholder' },
      { from: 'top_placeholder', port: 'out', to: 'loop_orders' },
    ],
  };
  assert.equal(
    (await app.request('/v1/flows', { method: 'POST', headers: bearer(tokAdmin), body: JSON.stringify({ slug: migSlug, title: 'Imported Draft With Placeholders' }) })).status,
    201,
  );
  const migSave1 = await app.request(`/v1/flows/${migSlug}/versions`, {
    method: 'POST',
    headers: bearer(tokEditor),
    body: JSON.stringify({ definition: migDraftWithPlaceholders }),
  });
  assert.equal(migSave1.status, 201, 'saving draft with migrationPlaceholder nodes must succeed');
  const migVer1 = (await migSave1.json()) as Json;

  const migPubBlocked = await app.request(`/v1/flows/${migSlug}/publish`, {
    method: 'POST',
    headers: bearer(tokAdmin),
    body: JSON.stringify({ flow_version_id: migVer1.id }),
  });
  assert.equal(migPubBlocked.status, 422);
  const migPubBlockedBody = (await migPubBlocked.json()) as Json;
  assert.equal(migPubBlockedBody.ok, false);
  assert.equal(migPubBlockedBody.error, 'unresolved_migration_placeholders');
  assert.deepEqual(migPubBlockedBody.node_ids, ['top_placeholder', 'loop_placeholder']);
  assert.match(String(migPubBlockedBody.message), /replaced or removed before activating/i);

  const migCleanDraft = {
    ...migDraftWithPlaceholders,
    nodes: [{ id: 'clean_done', type: 'noop', title: 'Replaced Step' }],
    edges: [{ from: 'start', port: 'out', to: 'clean_done' }],
  };
  const migSave2 = await app.request(`/v1/flows/${migSlug}/versions`, {
    method: 'POST',
    headers: bearer(tokEditor),
    body: JSON.stringify({ definition: migCleanDraft }),
  });
  assert.equal(migSave2.status, 201);
  const migVer2 = (await migSave2.json()) as Json;
  const migPubOk = await app.request(`/v1/flows/${migSlug}/publish`, {
    method: 'POST',
    headers: bearer(tokAdmin),
    body: JSON.stringify({ flow_version_id: migVer2.id }),
  });
  assert.equal(migPubOk.status, 200);

  // Real PG18: trigger.manualReviewRequired blocks publish & PATCH active until resolved
  const reviewSlug = `mig-review-${suffix}`;
  const reviewBlockedDef = {
    schema: SCHEMA,
    slug: reviewSlug,
    title: 'Shopify Derived Trigger Review Flow',
    tenant: { connectProfileSlug: 'shopify-env' },
    trigger: {
      id: 'on_order_risk',
      type: 'webhook',
      provider: 'shopify',
      topic: 'orders/updated',
      eventTypes: ['orders/updated'],
      manualReviewRequired: true,
      triggerApproximation: true,
      triggerFidelity: 'derived',
      sourceTrigger: 'order_risk_analyzed',
    },
    nodes: [{ id: 'check_risk', type: 'noop', title: 'Check Risk' }],
    edges: [{ from: 'on_order_risk', port: 'out', to: 'check_risk' }],
  };
  const reviewCreate = await app.request('/v1/flows', {
    method: 'POST',
    headers: bearer(tokAdmin),
    body: JSON.stringify({ slug: reviewSlug, title: reviewBlockedDef.title, definition: reviewBlockedDef }),
  });
  assert.equal(reviewCreate.status, 201);
  const reviewVer1 = ((await reviewCreate.json()) as Json).version as Json;
  assert.equal(
    (await app.request(`/v1/flows/${reviewSlug}/simulate`, {
      method: 'POST',
      headers: bearer(tokEditor),
      body: JSON.stringify({ flow_version_id: reviewVer1.id, triggerPayload: { id: 'ord_1' } }),
    })).status,
    200,
  );
  const reviewPubBlocked = await app.request(`/v1/flows/${reviewSlug}/publish`, {
    method: 'POST',
    headers: bearer(tokAdmin),
    body: JSON.stringify({ flow_version_id: reviewVer1.id }),
  });
  assert.equal(reviewPubBlocked.status, 422);
  assert.equal(((await reviewPubBlocked.json()) as Json).error, 'unresolved_migration_review');

  const reviewPatchBlocked = await app.request(`/v1/flows/${reviewSlug}`, {
    method: 'PATCH',
    headers: bearer(tokEditor),
    body: JSON.stringify({ status: 'active' }),
  });
  assert.equal(reviewPatchBlocked.status, 422);
  assert.equal(((await reviewPatchBlocked.json()) as Json).error, 'unresolved_migration_review');

  const { manualReviewRequired: _cleared, ...resolvedPgTrigger } = reviewBlockedDef.trigger;
  const reviewCleanVer = (await (await app.request(`/v1/flows/${reviewSlug}/versions`, {
    method: 'POST',
    headers: bearer(tokEditor),
    body: JSON.stringify({ definition: { ...reviewBlockedDef, trigger: resolvedPgTrigger } }),
  })).json()) as Json;
  const reviewPubOk = await app.request(`/v1/flows/${reviewSlug}/publish`, {
    method: 'POST',
    headers: bearer(tokAdmin),
    body: JSON.stringify({ flow_version_id: reviewCleanVer.id }),
  });
  assert.equal(reviewPubOk.status, 200);
});

test('publishing a draft with unresolved migrationPlaceholder nodes (top-level, for_each, and embedded subflow) returns 422 while draft save succeeds', async () => {
  const flowsBySlug = new Map<string, { id: string; slug: string; title: string; description: string | null; status: string; active_version_id: string | null }>();
  const versionsByFlowId = new Map<string, Array<{ id: string; flow_id: string; version_num: number; definition_json: Json; content_sha256: string }>>();

  const mockPool = {
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        if (sql.startsWith('BEGIN') || sql.startsWith('COMMIT') || sql.startsWith('ROLLBACK') || sql.includes('set_config') || sql.includes('pg_advisory_xact_lock')) {
          return { rows: [] };
        }
        if (sql.includes('INSERT INTO fl_flows')) {
          const [id, _orgId, slug, title, description] = params as [string, string, string, string, string | null];
          const row = { id, slug, title, description, status: 'draft', active_version_id: null };
          flowsBySlug.set(slug, row);
          versionsByFlowId.set(id, []);
          return { rows: [row] };
        }
        if (sql.includes('INSERT INTO fl_flow_versions')) {
          const [id, _orgId, flowId, defStr, contentSha256] = params as [string, string, string, string, string];
          const list = versionsByFlowId.get(flowId) ?? [];
          const row = {
            id,
            flow_id: flowId,
            version_num: list.length + 1,
            definition_json: JSON.parse(defStr) as Json,
            content_sha256: contentSha256,
          };
          list.push(row);
          versionsByFlowId.set(flowId, list);
          return { rows: [row] };
        }
        if (sql.includes('FROM fl_flows f') && sql.includes('JOIN fl_flow_versions v')) {
          const [slug, versionId] = params as [string, string | null];
          const flow = flowsBySlug.get(slug);
          if (!flow) return { rows: [] };
          const list = versionsByFlowId.get(flow.id) ?? [];
          const matched = versionId
            ? list.find(v => v.id === versionId)
            : list[list.length - 1];
          if (!matched) return { rows: [] };
          return {
            rows: [{
              flow_id: flow.id,
              id: matched.id,
              definition_json: matched.definition_json,
              version_num: matched.version_num,
              active_version_id: flow.active_version_id,
              active_version_num: null,
            }],
          };
        }
        if (sql.includes('FROM fl_flows WHERE slug=$1')) {
          const slug = params?.[0] as string;
          const flow = flowsBySlug.get(slug);
          return { rows: flow ? [flow] : [] };
        }
        return { rows: [] };
      },
      release() {},
    }),
  } as unknown as Pool;

  const app = createApp({
    pool: mockPool,
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId: 'org_mig', actorId: 'adm_1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      editor: { orgId: 'org_mig', actorId: 'ed_1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'internal-secret-mig-test-0000000001',
    workflowStarter: {
      async startWorkflow() {
        throw new Error('unused');
      },
    },
  });

  const slug = 'imported-n8n-draft';
  const draftDefinition = {
    schema: SCHEMA,
    slug,
    title: 'Imported Draft With Unresolved Placeholders',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'top_unmapped', type: 'noop', title: 'Unmapped Top Node', migrationPlaceholder: true },
      { id: 'config_unmapped', type: 'noop', title: 'Unmapped Importer Node', config: { migrationPlaceholder: true } },
      {
        id: 'loop_batch',
        type: 'for_each',
        items: { $expr: 'trigger.items' },
        maxIterations: 25,
        body: {
          nodes: [
            { id: 'inner_loop_placeholder', type: 'noop', title: 'Unmapped Loop Node', config: { migrationPlaceholder: true } },
            { id: 'inner_flag_placeholder', type: 'noop', title: 'Direct Loop Placeholder', placeholder: true },
          ],
          edges: [
            { from: 'inner_loop_placeholder', port: 'out', to: 'inner_flag_placeholder' },
          ],
        },
      },
      {
        id: 'embedded_child',
        type: 'subflow',
        definition: {
          schema: SCHEMA,
          slug: 'embedded-child-flow',
          title: 'Embedded Child',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'sub_start', type: 'subflow' },
          nodes: [
            { id: 'subflow_placeholder', type: 'noop', title: 'Embedded Placeholder', config: { migrationPlaceholder: true } },
          ],
          edges: [{ from: 'sub_start', port: 'out', to: 'subflow_placeholder' }],
        },
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'top_unmapped' },
      { from: 'top_unmapped', port: 'out', to: 'config_unmapped' },
      { from: 'config_unmapped', port: 'out', to: 'loop_batch' },
      { from: 'loop_batch', port: 'after_loop', to: 'embedded_child' },
    ],
  };

  assert.deepEqual(
    findUnresolvedMigrationPlaceholders(draftDefinition).nodeIds,
    ['top_unmapped', 'config_unmapped', 'inner_loop_placeholder', 'inner_flag_placeholder', 'subflow_placeholder'],
  );

  // Creating flow & saving draft version via REST succeeds
  const createRes = await app.request('/v1/flows', {
    method: 'POST',
    headers: bearer('editor'),
    body: JSON.stringify({ slug, title: draftDefinition.title }),
  });
  assert.equal(createRes.status, 201);

  const versionRes = await app.request(`/v1/flows/${slug}/versions`, {
    method: 'POST',
    headers: bearer('editor'),
    body: JSON.stringify({ definition: draftDefinition }),
  });
  assert.equal(versionRes.status, 201, await versionRes.clone().text());
  const savedVersion = (await versionRes.json()) as Json;

  // Saving draft via MCP archway_flows_save_draft also succeeds
  const mcpSaveRes = await app.request('/v1/mcp/agent', {
    method: 'POST',
    headers: bearer('editor'),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'archway_flows_save_draft', arguments: { definition: draftDefinition } },
    }),
  });
  assert.equal(mcpSaveRes.status, 200);
  const mcpSaveBody = (await mcpSaveRes.json()) as Json;
  assert.equal(mcpSaveBody.result.isError, false);

  // Publishing via REST POST /v1/flows/:slug/publish is blocked with HTTP 422
  const publishRes = await app.request(`/v1/flows/${slug}/publish`, {
    method: 'POST',
    headers: bearer('admin'),
    body: JSON.stringify({ flow_version_id: savedVersion.id }),
  });
  assert.equal(publishRes.status, 422);
  const publishBody = (await publishRes.json()) as Json;
  assert.equal(publishBody.ok, false);
  assert.equal(publishBody.error, 'unresolved_migration_placeholders');
  assert.deepEqual(publishBody.node_ids, [
    'top_unmapped',
    'config_unmapped',
    'inner_loop_placeholder',
    'inner_flag_placeholder',
    'subflow_placeholder',
  ]);
  assert.match(String(publishBody.message), /replaced or removed before activating/i);
  assert.equal(Array.isArray(publishBody.findings), true);
  assert.equal(publishBody.findings.length, 5);

  // Publishing via MCP archway_flows_publish is also rejected with unresolved_migration_placeholders
  const mcpPubRes = await app.request('/v1/mcp/agent', {
    method: 'POST',
    headers: bearer('admin'),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'archway_flows_publish', arguments: { slug, flowVersionId: savedVersion.id, confirm: true } },
    }),
  });
  assert.equal(mcpPubRes.status, 200);
  const mcpPubBody = (await mcpPubRes.json()) as Json;
  assert.equal(mcpPubBody.result.isError, true);
  assert.equal(mcpPubBody.result.structuredContent.error, 'unresolved_migration_placeholders');
  assert.deepEqual(mcpPubBody.result.structuredContent.node_ids, [
    'top_unmapped',
    'config_unmapped',
    'inner_loop_placeholder',
    'inner_flag_placeholder',
    'subflow_placeholder',
  ]);

  // Config apply / plan also rejects unresolved migration placeholders with 422
  const configRes = await app.request('/v1/config/plan', {
    method: 'POST',
    headers: bearer('admin'),
    body: JSON.stringify({ config: buildFlowsConfigEnvelope({ flows: [draftDefinition] }) }),
  });
  assert.equal(configRes.status, 422);
  const configBody = (await configRes.json()) as Json;
  assert.equal(configBody.error, 'unresolved_migration_placeholders');
  assert.deepEqual(configBody.node_ids, [
    'top_unmapped',
    'config_unmapped',
    'inner_loop_placeholder',
    'inner_flag_placeholder',
    'subflow_placeholder',
  ]);
});

test('MCP archway_flows_import_n8n merges live Connect tools with bundled TOP25_CONNECTOR_PACK descriptors and forwards toolDescriptors into importN8nWorkflow', async () => {
  const capturedCalls: Array<{ workflow: unknown; options?: N8nImportOptionsWithTools }> = [];
  const discoveredRequests: Array<{ orgId: string; connectProfileSlug: string }> = [];
  const bundledTools = exportTop25ConnectTools();
  assert.ok(bundledTools.length > 0, 'TOP25_CONNECTOR_PACK must export bundled tools');
  const sampleBundled = bundledTools[0]!;
  const liveOverrideHash = `sha256:${'b'.repeat(64)}`;
  const liveCustomHash = `sha256:${'c'.repeat(64)}`;

  const mockPool = {
    connect: async () => ({
      query: async () => ({ rows: [] }),
      release() {},
    }),
  } as unknown as Pool;

  let liveMode: 'ok' | 'offline' = 'ok';
  const app = createApp({
    pool: mockPool,
    authResolver: createStaticTokenAuthResolver({
      viewer: { orgId: 'org_n8n_mcp', actorId: 'vw_1', orgRole: 'viewer', scopes: ['flows:read'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'internal-secret-n8n-mcp-test-000001',
    n8nImporter: (workflow, options) => {
      capturedCalls.push({ workflow, options });
      return importN8nWorkflow(workflow, options);
    },
    workflowStarter: {
      async startWorkflow() {
        throw new Error('unused');
      },
      async listConnectTools(req) {
        discoveredRequests.push(req);
        if (liveMode === 'offline') {
          return { liveAvailable: false, tools: [], skippedCount: 0, truncated: false, reason: 'offline' };
        }
        return {
          liveAvailable: true,
          skippedCount: 0,
          truncated: false,
          tools: [
            {
              name: sampleBundled.name,
              description: 'Live override of bundled connector tool',
              schemaHash: liveOverrideHash,
              inputSchema: { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false },
              annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
            },
            {
              name: 'custom_erp_sync_order',
              description: 'Live-only ERP tool',
              schemaHash: liveCustomHash,
              inputSchema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'], additionalProperties: false },
              annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
            },
          ],
        };
      },
    },
  });

  const sampleWorkflow = {
    name: 'Order Sync',
    nodes: [
      { id: '1', name: 'Manual Trigger', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
      { id: '2', name: 'Set Fields', type: 'n8n-nodes-base.set', typeVersion: 3, position: [240, 0], parameters: { assignments: { assignments: [{ name: 'ok', value: 'yes', type: 'string' }] } } },
    ],
    connections: {
      'Manual Trigger': { main: [[{ node: 'Set Fields', type: 'main', index: 0 }]] },
    },
  };

  const resLive = await app.request('/v1/mcp/agent', {
    method: 'POST',
    headers: bearer('viewer'),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'archway_flows_import_n8n',
        arguments: {
          slug: 'order-sync-live',
          title: 'Order Sync Live',
          connectProfileSlug: 'store-primary',
          workflow: sampleWorkflow,
        },
      },
    }),
  });
  assert.equal(resLive.status, 200);
  const bodyLive = (await resLive.json()) as Json;
  assert.equal(bodyLive.result.isError, false);
  assert.equal(bodyLive.result.structuredContent.ok, true);
  assert.equal(bodyLive.result.structuredContent.definition.slug, 'order-sync-live');

  assert.deepEqual(discoveredRequests, [{ orgId: 'org_n8n_mcp', connectProfileSlug: 'store-primary' }]);
  assert.equal(capturedCalls.length, 1);
  const forwarded = capturedCalls[0]!.options?.toolDescriptors;
  assert.ok(forwarded instanceof Map, 'toolDescriptors must be forwarded as a Map');
  assert.equal(forwarded.get(sampleBundled.name)?.schemaHash, liveOverrideHash, 'live Connect descriptor must override bundled hash');
  assert.equal(forwarded.get('custom_erp_sync_order')?.schemaHash, liveCustomHash, 'live Connect-only tool must be included');
  const otherBundled = bundledTools.find(t => t.name !== sampleBundled.name)!;
  assert.equal(forwarded.get(otherBundled.name)?.schemaHash, otherBundled.schemaHash, 'bundled TOP25_CONNECTOR_PACK tools must be included');

  // When live Connect discovery is unavailable, importN8n still succeeds with bundled TOP25_CONNECTOR_PACK descriptors
  liveMode = 'offline';
  const resFallback = await app.request('/v1/mcp/agent', {
    method: 'POST',
    headers: bearer('viewer'),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'archway_flows_import_n8n',
        arguments: {
          slug: 'order-sync-offline',
          connectProfileSlug: 'offline-profile',
          workflow: sampleWorkflow,
        },
      },
    }),
  });
  assert.equal(resFallback.status, 200);
  const bodyFallback = (await resFallback.json()) as Json;
  assert.equal(bodyFallback.result.isError, false);
  assert.equal(capturedCalls.length, 2);
  const fallbackDescriptors = capturedCalls[1]!.options?.toolDescriptors;
  assert.ok(fallbackDescriptors instanceof Map);
  assert.equal(fallbackDescriptors.get(sampleBundled.name)?.schemaHash, sampleBundled.schemaHash);
  assert.equal(fallbackDescriptors.has('custom_erp_sync_order'), false);
});

test('GET /v1/recipes/shopify and install prefer standalone Shopify recipes when standalone tools or standaloneMode are active', async () => {
  const shopifyTagHash = `sha256:${'d'.repeat(64)}`;
  const shopifyGetOrderHash = `sha256:${'e'.repeat(64)}`;
  const standaloneRecipe: ShopifyRecipe = {
    slug: 'shopify-webhook-vip-order-tag',
    title: 'Tag paid Shopify orders by spend tier',
    summary: 'Tags paid Shopify orders using standalone shopify_add_order_tag.',
    category: 'orders',
    triggerLabel: 'Shopify orders/paid webhook',
    estimatedMinutesSaved: 15,
    requiredModules: [],
    buildDefinition(options) {
      return {
        schema: SCHEMA,
        slug: 'shopify-webhook-vip-order-tag',
        title: 'Tag paid Shopify orders by spend tier',
        tenant: { connectProfileSlug: options?.connectProfileSlug ?? 'store-primary' },
        trigger: { id: 'on_order_paid', type: 'webhook', provider: 'shopify' },
        nodes: [
          {
            id: 'tag_order',
            type: 'connect_tool',
            tool: 'shopify_add_order_tag',
            schemaHash: shopifyTagHash,
            sideEffects: 'idempotent',
            args: { order_id: '1001', tag: 'vip' },
          },
        ],
        edges: [{ from: 'on_order_paid', port: 'out', to: 'tag_order' }],
      };
    },
  };

  const standaloneTools = [
    {
      name: 'shopify_get_order',
      schemaHash: shopifyGetOrderHash,
      inputSchema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'], additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    {
      name: 'shopify_add_order_tag',
      schemaHash: shopifyTagHash,
      inputSchema: { type: 'object', properties: { order_id: { type: 'string' }, tag: { type: 'string' } }, required: ['order_id', 'tag'], additionalProperties: false },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
  ];
  const estateTools = [
    ...Object.values(createEstateExtensionRegistry().exportConnectToolDescriptors()),
    {
      name: 'slack_postMessage',
      schemaHash: 'sha256:ee623f4098f7c59f50bd8b3a6d2a790606016d99b2b676cc76df62fd2acb9fbb',
      inputSchema: { type: 'object' },
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
  ];

  const installedSlugs = new Map<string, { status: string; versionId: string }>();
  const mockPool = {
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes('SELECT slug, status FROM fl_flows')) {
          const allowed = new Set((params?.[1] as string[]) ?? []);
          return {
            rows: [...installedSlugs.entries()]
              .filter(([slug]) => allowed.has(slug))
              .map(([slug, meta]) => ({ slug, status: meta.status })),
          };
        }
        if (sql.includes('AS version_id')) {
          const slug = params?.[1] as string;
          const hit = installedSlugs.get(slug);
          return { rows: hit ? [{ version_id: hit.versionId }] : [] };
        }
        if (sql.includes('INSERT INTO fl_flows')) {
          const [flowId, _orgId, slug] = params as [string, string, string];
          if (installedSlugs.has(slug)) return { rows: [] };
          installedSlugs.set(slug, { status: 'draft', versionId: '' });
          return { rows: [{ id: flowId }] };
        }
        if (sql.includes('INSERT INTO fl_flow_versions')) {
          const versionId = params?.[0] as string;
          for (const [slug, meta] of installedSlugs) {
            if (!meta.versionId) installedSlugs.set(slug, { ...meta, versionId });
          }
          return { rows: [] };
        }
        return { rows: [] };
      },
      release() {},
    }),
  } as unknown as Pool;

  let activeTools: readonly Json[] = standaloneTools;
  const makeRecipesApp = (standaloneMode: boolean) =>
    createApp({
      pool: mockPool,
      standaloneMode,
      standaloneShopifyRecipes: [standaloneRecipe],
      authResolver: createStaticTokenAuthResolver({
        editor: { orgId: 'org_rcp_sa', actorId: 'ed_1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
      }),
      ingressResolver: () => null,
      internalAuthSecret: 'internal-secret-rcp-sa-test-000001',
      workflowStarter: {
        async startWorkflow() {
          throw new Error('unused');
        },
        async listConnectTools() {
          return { liveAvailable: true, skippedCount: 0, truncated: false, tools: activeTools as any };
        },
      },
    });

  // 1. Discovered tools have shopify_get_order (no commerce_get_order): standalone recipe surfaces even without standaloneMode
  const autoApp = makeRecipesApp(false);
  const autoListRes = await autoApp.request('/v1/recipes/shopify', { headers: bearer('editor') });
  assert.equal(autoListRes.status, 200);
  const autoList = (await autoListRes.json()) as { recipes: Array<{ slug: string }> };
  assert.deepEqual(autoList.recipes.map(r => r.slug), ['shopify-webhook-vip-order-tag']);

  // Installing the standalone recipe succeeds cleanly
  const installRes = await autoApp.request('/v1/recipes/shopify/shopify-webhook-vip-order-tag/install', {
    method: 'POST',
    headers: bearer('editor'),
    body: '{}',
  });
  assert.equal(installRes.status, 201, await installRes.clone().text());
  const installBody = (await installRes.json()) as Json;
  assert.equal(installBody.ok, true);
  assert.equal(installBody.status, 'installed');
  assert.equal(installBody.recipeSlug, 'shopify-webhook-vip-order-tag');

  // 2. Hybrid profile (both shopify_* and commerce_* tools): standaloneMode: true orders standalone first
  installedSlugs.clear();
  activeTools = [...standaloneTools, ...estateTools];
  const standaloneApp = makeRecipesApp(true);
  const hybridListRes = await standaloneApp.request('/v1/recipes/shopify', { headers: bearer('editor') });
  assert.equal(hybridListRes.status, 200);
  const hybridList = (await hybridListRes.json()) as { recipes: Array<{ slug: string }> };
  assert.equal(hybridList.recipes[0]?.slug, 'shopify-webhook-vip-order-tag');
  assert.equal(hybridList.recipes.length, 1 + SHOPIFY_RECIPE_CATALOG.length);

  // 3. Estate-only profile (commerce_get_order, no shopify_get_order): only estate recipes returned in canonical order
  activeTools = estateTools;
  const estateApp = makeRecipesApp(false);
  const estateListRes = await estateApp.request('/v1/recipes/shopify', { headers: bearer('editor') });
  assert.equal(estateListRes.status, 200);
  const estateList = (await estateListRes.json()) as { recipes: Array<{ slug: string }> };
  assert.deepEqual(estateList.recipes.map(r => r.slug), SHOPIFY_RECIPE_CATALOG.map(r => r.slug));
});

test('Shopify vendor webhook lifecycle ensureWebhook + deleteWebhook works cleanly via GraphQL', async (t) => {
  const pool = await openPgPool(t);
  if (!pool) return;
  const orgId = `org_shwh_${randomUUID().slice(0, 8)}`;
  const shopDomain = `shop-${randomUUID().slice(0, 6)}.myshopify.com`;
  const token = 'shpat_lifecycle_test_token_00001';
  const subGid = 'gid://shopify/WebhookSubscription/7711223344';
  const ops: string[] = [];

  const fetchImpl = (async (_input: URL | RequestInfo, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Json;
    const query = String(body.query ?? '');
    if (query.includes('webhookSubscriptionCreate')) {
      ops.push('create');
      return Response.json({
        data: { webhookSubscriptionCreate: { webhookSubscription: { id: subGid, topic: body.variables.topic }, userErrors: [] } },
      });
    }
    if (query.includes('webhookSubscriptionDelete')) {
      ops.push('delete');
      return Response.json({
        data: { webhookSubscriptionDelete: { deletedWebhookSubscriptionId: subGid, userErrors: [] } },
      });
    }
    return new Response('bad', { status: 400 });
  }) as unknown as typeof fetch;

  const ensured = await ensureWebhook(
    { pool, fetchImpl, nowSec: () => NOW },
    {
      orgId,
      vendor: 'shopify',
      flowSlug: 'shopify-order-flow',
      account: shopDomain,
      targetUrl: 'https://flows.example.com/v1/ingress/webhooks/flw_token_1',
      events: ['orders/paid'],
      accessToken: token,
    },
  );
  assert.equal(ensured.status, 'created');
  assert.equal(ensured.webhook.webhookId, subGid);

  const unchanged = await ensureWebhook(
    { pool, fetchImpl, nowSec: () => NOW },
    {
      orgId,
      vendor: 'shopify',
      flowSlug: 'shopify-order-flow',
      account: shopDomain,
      targetUrl: 'https://flows.example.com/v1/ingress/webhooks/flw_token_1',
      events: ['orders/paid'],
      accessToken: token,
    },
  );
  assert.equal(unchanged.status, 'unchanged');
  assert.deepEqual(ops, ['create']);

  const removed = await deleteWebhook(
    { pool, fetchImpl, nowSec: () => NOW },
    { orgId, vendor: 'shopify', flowSlug: 'shopify-order-flow', accessToken: token },
  );
  assert.equal(removed.deleted, true);
  assert.deepEqual(ops, ['create', 'delete']);

  const lifecycle = createVendorWebhookLifecycle({ pool, fetchImpl, nowSec: () => NOW });
  assert.deepEqual(await lifecycle.list(orgId, 'missing-flow'), { kind: 'not_found' });
});

test('POST /v1/flows/:slug/simulate classifies executed, simulated, pinned, suppressed, and skipped steps with provenance_summary', async () => {
  const top25 = exportTop25ConnectTools();
  const shopifyGetOrder = top25.find(t => t.name === 'shopify_get_order');
  const shopifyAddTag = top25.find(t => t.name === 'shopify_add_order_tag');
  assert.ok(shopifyGetOrder, 'shopify_get_order descriptor must exist');
  assert.ok(shopifyAddTag, 'shopify_add_order_tag descriptor must exist');

  const flowDef = {
    schema: SCHEMA,
    slug: 'provenance-clarity-demo',
    title: 'Dry-run step provenance clarity',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'shape_order',
        type: 'transform',
        fields: {
          order_id: { $expr: 'trigger.order_id' },
          dryRun: true,
        },
      },
      {
        id: 'lookup_simulated',
        type: 'query',
        tool: 'shopify_get_order',
        schemaHash: shopifyGetOrder.schemaHash,
        args: { order_id: { $expr: 'steps.shape_order.output.order_id' } },
      },
      {
        id: 'lookup_pinned',
        type: 'query',
        tool: 'shopify_get_order',
        schemaHash: shopifyGetOrder.schemaHash,
        args: { order_id: 'ord_pinned_1' },
      },
      {
        id: 'tag_pinned',
        type: 'connect_tool',
        tool: 'shopify_add_order_tag',
        schemaHash: shopifyAddTag.schemaHash,
        sideEffects: 'idempotent',
        args: { order_id: { $expr: 'steps.shape_order.output.order_id' }, tag: 'pinned-tag' },
      },
      {
        id: 'tag_suppressed',
        type: 'connect_tool',
        tool: 'shopify_add_order_tag',
        schemaHash: shopifyAddTag.schemaHash,
        sideEffects: 'idempotent',
        args: { order_id: { $expr: 'steps.shape_order.output.order_id' }, tag: 'vip' },
      },
      {
        id: 'tag_draft_skipped',
        type: 'connect_tool',
        tool: 'shopify_add_order_tag',
        schemaHash: shopifyAddTag.schemaHash,
        sideEffects: 'idempotent',
        runMode: 'draft',
        args: { order_id: { $expr: 'steps.shape_order.output.order_id' }, tag: 'draft-only' },
      },
      {
        id: 'noop_draft_skipped',
        type: 'noop',
        runMode: 'draft',
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'shape_order' },
      { from: 'shape_order', port: 'out', to: 'lookup_simulated' },
      { from: 'lookup_simulated', port: 'out', to: 'lookup_pinned' },
      { from: 'lookup_pinned', port: 'out', to: 'tag_pinned' },
      { from: 'tag_pinned', port: 'out', to: 'tag_suppressed' },
      { from: 'tag_suppressed', port: 'out', to: 'tag_draft_skipped' },
      { from: 'tag_draft_skipped', port: 'out', to: 'noop_draft_skipped' },
    ],
  };

  const mockPool = {
    connect: async () => ({
      query: async (sql: string) => {
        if (sql.includes('FROM fl_flows f') && sql.includes('JOIN fl_flow_versions v')) {
          return { rows: [{ id: 'flow_prov_1', definition_json: flowDef }] };
        }
        if (sql.includes('FROM fl_pinned_data')) {
          return { rows: [{ node_id: 'lookup_pinned', payload_json: { id: 'ord_pinned_1', total: 25000 } }] };
        }
        return { rows: [] };
      },
      release() {},
    }),
  } as unknown as Pool;

  const app = createApp({
    pool: mockPool,
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_prov', actorId: 'ed_1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'internal-secret-prov-test-00000001',
    workflowStarter: {
      async startWorkflow() {
        throw new Error('unused');
      },
    },
  });

  const res = await app.request('/v1/flows/provenance-clarity-demo/simulate', {
    method: 'POST',
    headers: bearer('editor'),
    body: JSON.stringify({
      triggerPayload: { order_id: 'ord_9001' },
      pinData: { tag_pinned: { tagged: true, tag: 'pinned-tag' } },
    }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  const body = (await res.json()) as {
    ok: boolean;
    dryRun: boolean;
    executedExternalWrites: number;
    executedReadOnlyHooks: number;
    finalStatus: string;
    steps: Array<{
      nodeId: string;
      type: string;
      status: string;
      usedPinData: boolean;
      skippedWrite?: boolean;
      output?: Json;
      execution_kind: string;
    }>;
    provenance_summary: {
      executed: number;
      simulated: number;
      pinned: number;
      suppressed: number;
      skipped: number;
      executed_external_writes: number;
      inconclusive: string[];
    };
  };

  // Backwards-compatible fields preserved intact
  assert.equal(body.ok, true);
  assert.equal(body.dryRun, true);
  assert.equal(body.executedExternalWrites, 0);
  assert.equal(body.executedReadOnlyHooks, 0);
  assert.equal(body.finalStatus, 'succeeded');

  const byId = new Map(body.steps.map(step => [step.nodeId, step]));
  assert.equal(byId.get('shape_order')?.execution_kind, 'executed');
  assert.deepEqual(byId.get('shape_order')?.output, { order_id: 'ord_9001', dryRun: true });
  assert.equal(byId.get('lookup_simulated')?.execution_kind, 'simulated');
  assert.equal(byId.get('lookup_pinned')?.execution_kind, 'pinned');
  assert.equal(byId.get('lookup_pinned')?.usedPinData, true);
  assert.equal(byId.get('tag_pinned')?.execution_kind, 'pinned');
  assert.equal(byId.get('tag_pinned')?.usedPinData, true);
  assert.equal(byId.get('tag_pinned')?.skippedWrite, true);
  assert.equal(byId.get('tag_suppressed')?.execution_kind, 'suppressed');
  assert.equal(byId.get('tag_suppressed')?.skippedWrite, true);
  assert.equal(byId.get('tag_draft_skipped')?.execution_kind, 'skipped');
  assert.equal(byId.get('noop_draft_skipped')?.execution_kind, 'skipped');

  assert.deepEqual(body.provenance_summary, {
    executed: 1,
    simulated: 1,
    pinned: 2,
    suppressed: 1,
    skipped: 2,
    executed_external_writes: 0,
    inconclusive: [],
  });

  // Prefers PR #90 result.provenanceSummary (including inconclusive) and entry.executionKind when provided
  const pr90Style = enrichSimulationResponse({
    ok: true,
    dryRun: true as const,
    executedExternalWrites: 0 as const,
    executedReadOnlyHooks: 0,
    finalStatus: 'succeeded' as const,
    steps: [
      { nodeId: 'code_eval', type: 'code', status: 'succeeded' as const, usedPinData: false, skippedWrite: false, executionKind: 'executed' as const },
      { nodeId: 'llm_step', type: 'llm', status: 'succeeded' as const, usedPinData: false, executionKind: 'simulated' as const },
    ],
    provenanceSummary: {
      executed: 1,
      simulated: 1,
      pinned: 0,
      suppressed: 0,
      skipped: 0,
      executedExternalWrites: 0,
      inconclusive: ['branch_from_pr90'],
    },
  });
  assert.equal(pr90Style.steps[0]?.execution_kind, 'executed');
  assert.equal(pr90Style.steps[1]?.execution_kind, 'simulated');
  assert.deepEqual(pr90Style.provenance_summary, {
    executed: 1,
    simulated: 1,
    pinned: 0,
    suppressed: 0,
    skipped: 0,
    executed_external_writes: 0,
    inconclusive: ['branch_from_pr90'],
  });

  // Also preserves PR #90 string-array provenanceSummary.inconclusive while deriving counts from steps
  const pr90ArraySummary = enrichSimulationResponse({
    ok: true,
    dryRun: true as const,
    executedExternalWrites: 0 as const,
    executedReadOnlyHooks: 0,
    finalStatus: 'succeeded' as const,
    steps: [
      { nodeId: 'tool_stub', type: 'connect_tool', status: 'succeeded' as const, usedPinData: false, executionKind: 'suppressed' as const },
      { nodeId: 'branch_guard', type: 'branch', status: 'succeeded' as const, usedPinData: false, executionKind: 'executed' as const },
    ],
    provenanceSummary: {
      executed: ['branch_guard'],
      simulated: [],
      pinned: [],
      suppressed: ['tool_stub'],
      skipped: [],
      executedExternalWrites: 0,
      inconclusive: ['branch_guard'],
    },
  });
  assert.deepEqual(pr90ArraySummary.provenance_summary, {
    executed: 1,
    simulated: 0,
    pinned: 0,
    suppressed: 1,
    skipped: 0,
    executed_external_writes: 0,
    inconclusive: ['branch_guard'],
  });

  // Derives cleanly from result.trace as well when running against trace-shaped payloads
  const traceOnly = enrichSimulationResponse({
    ok: true,
    dryRun: true,
    executedExternalWrites: 0,
    trace: [
      { nodeId: 'n_exec', type: 'branch', status: 'succeeded', usedPinData: false, output: { result: true } },
      { nodeId: 'n_blob', type: 'file_transform', status: 'succeeded', usedPinData: false, output: { $blob: { sha256: '0'.repeat(64), bytes: 0 } } },
      { nodeId: 'n_manual', type: 'noop', status: 'succeeded', usedPinData: false, paused: true, output: { dryRun: true, runMode: 'manual', paused: true, pendingApproval: true, nodeId: 'n_manual' } },
      { nodeId: 'n_pin', type: 'query', status: 'succeeded', usedPinData: true, output: { ok: true } },
      { nodeId: 'n_sup', type: 'http_request', status: 'succeeded', usedPinData: false, skippedWrite: true, output: { dryRun: true, skippedWrite: true, nodeId: 'n_sup' } },
      { nodeId: 'n_skip', type: 'noop', status: 'skipped', usedPinData: false },
    ],
  });
  assert.deepEqual(
    traceOnly.trace.map(item => item.execution_kind),
    ['executed', 'simulated', 'simulated', 'pinned', 'suppressed', 'skipped'],
  );
  assert.deepEqual(traceOnly.provenance_summary, {
    executed: 1,
    simulated: 2,
    pinned: 1,
    suppressed: 1,
    skipped: 1,
    executed_external_writes: 0,
    inconclusive: [],
  });
  assert.equal(
    classifySimulationStepExecutionKind({ nodeId: 'failed_step', type: 'stop_and_error', status: 'failed', usedPinData: false, error: 'STOP_AND_ERROR' }),
    'executed',
  );
});

test('POST /v1/flows/:slug/simulate evaluates deterministic JS code nodes so $785 VIP order routes to VIP branch with empty inconclusive', async () => {
  const top25 = exportTop25ConnectTools();
  const shopifyAddTag = top25.find(t => t.name === 'shopify_add_order_tag');
  assert.ok(shopifyAddTag, 'shopify_add_order_tag descriptor must exist');

  // Shopify Flow generated JS code parser + branch -> VIP vs Standard routing
  const vipOrderFlowDef = {
    schema: SCHEMA,
    slug: 'shopify-vip-order-repro',
    title: 'Shopify VIP Order Routing ($500+)',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'order_created', type: 'manual' },
    nodes: [
      {
        id: 'parse_order_fields',
        type: 'code',
        language: 'javascript',
        sideEffects: 'none',
        input: { m0: { $expr: 'trigger.total_price' }, t0: { $expr: 'trigger.tags' } },
        code: [
          'export default function run(input) {',
          '  const parse = raw => (typeof raw === "number" && Number.isFinite(raw) ? raw : typeof raw === "string" && /^-?\\d+(?:\\.\\d+)?$/.test(raw.trim()) ? Number(raw.trim()) : null);',
          '  const split = raw => (Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : []).map(tag => String(tag).trim().toLowerCase()).filter(Boolean);',
          '  const values = {};',
          '  const lists = {};',
          '  for (const key of Object.keys(input)) {',
          '    if (key.startsWith("t")) lists[key] = split(input[key]);',
          '    else { const n = parse(input[key]); values[key] = n; values[`ok_${key}`] = n !== null; }',
          '  }',
          '  return { values, lists, is_vip: values.m0 !== null && values.m0 >= 500 };',
          '}',
        ].join('\n'),
      },
      {
        id: 'check_vip_tier',
        type: 'branch',
        condition: {
          op: 'and',
          children: [
            { op: 'eq', path: 'steps.parse_order_fields.output.values.ok_m0', value: true },
            { op: 'gte', path: 'steps.parse_order_fields.output.values.m0', value: 500 },
          ],
        },
      },
      {
        id: 'tag_vip',
        type: 'connect_tool',
        tool: 'shopify_add_order_tag',
        schemaHash: shopifyAddTag.schemaHash,
        sideEffects: 'idempotent',
        args: { order_id: { $expr: 'trigger.order_id' }, tag: 'vip' },
      },
      {
        id: 'tag_standard',
        type: 'connect_tool',
        tool: 'shopify_add_order_tag',
        schemaHash: shopifyAddTag.schemaHash,
        sideEffects: 'idempotent',
        args: { order_id: { $expr: 'trigger.order_id' }, tag: 'standard' },
      },
    ],
    edges: [
      { from: 'order_created', port: 'out', to: 'parse_order_fields' },
      { from: 'parse_order_fields', port: 'out', to: 'check_vip_tier' },
      { from: 'check_vip_tier', port: 'true', to: 'tag_vip' },
      { from: 'check_vip_tier', port: 'false', to: 'tag_standard' },
    ],
  };

  const flowDefsBySlug = new Map<string, Json>([
    ['shopify-vip-order-repro', vipOrderFlowDef],
    [
      'code-formats-repro',
      {
        schema: SCHEMA,
        slug: 'code-formats-repro',
        title: 'All JS code node entry conventions',
        tenant: { connectProfileSlug: 'store-primary' },
        trigger: { id: 'start', type: 'manual' },
        nodes: [
          {
            id: 'fn_run_step',
            type: 'code',
            language: 'javascript',
            sideEffects: 'none',
            input: { amount: { $expr: 'trigger.amount' } },
            code: 'function run(input) { return { doubled: input.amount * 2 }; }',
          },
          {
            id: 'cjs_exports_step',
            type: 'code',
            language: 'javascript',
            sideEffects: 'none',
            input: { doubled: { $expr: 'steps.fn_run_step.output.doubled' } },
            code: 'module.exports = (input) => ({ plusTen: input.doubled + 10 });',
          },
          {
            id: 'top_return_step',
            type: 'code',
            language: 'javascript',
            sideEffects: 'none',
            input: { total: { $expr: 'steps.cjs_exports_step.output.plusTen' } },
            code: 'const tier = input.total >= 500 ? "vip" : "standard"; return { tier, total: input.total };',
          },
          {
            id: 'route_tier',
            type: 'branch',
            condition: { op: 'eq', path: 'steps.top_return_step.output.tier', value: 'vip' },
          },
          { id: 'vip_done', type: 'noop' },
          { id: 'standard_done', type: 'noop' },
        ],
        edges: [
          { from: 'start', port: 'out', to: 'fn_run_step' },
          { from: 'fn_run_step', port: 'out', to: 'cjs_exports_step' },
          { from: 'cjs_exports_step', port: 'out', to: 'top_return_step' },
          { from: 'top_return_step', port: 'out', to: 'route_tier' },
          { from: 'route_tier', port: 'true', to: 'vip_done' },
          { from: 'route_tier', port: 'false', to: 'standard_done' },
        ],
      },
    ],
  ]);

  const mockPool = {
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes('FROM fl_flows f') && sql.includes('JOIN fl_flow_versions v')) {
          const slug = String(params?.[0] ?? '');
          const def = flowDefsBySlug.get(slug);
          return def ? { rows: [{ id: `flow_${slug}`, definition_json: def }] } : { rows: [] };
        }
        return { rows: [] };
      },
      release() {},
    }),
  } as unknown as Pool;

  const app = createApp({
    pool: mockPool,
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_vip_sim', actorId: 'ed_1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'internal-secret-vip-sim-00000001',
    workflowStarter: {
      async startWorkflow() {
        throw new Error('unused');
      },
    },
  });

  // 1. $785 VIP order -> code executes real JS, VIP branch runs (NOT Standard), inconclusive is []
  const vipRes = await app.request('/v1/flows/shopify-vip-order-repro/simulate', {
    method: 'POST',
    headers: bearer('editor'),
    body: JSON.stringify({
      triggerPayload: { order_id: 'ord_785', total_price: '785.00', tags: 'repeat, high-ltv' },
    }),
  });
  assert.equal(vipRes.status, 200, await vipRes.clone().text());
  const vipBody = (await vipRes.json()) as Json;
  assert.equal(vipBody.ok, true);
  assert.equal(vipBody.finalStatus, 'succeeded');
  assert.equal(vipBody.executedExternalWrites, 0);

  const vipSteps = new Map<string, Json>(vipBody.steps.map((s: Json) => [s.nodeId, s]));
  assert.equal(vipSteps.get('parse_order_fields')?.execution_kind, 'executed');
  assert.equal(vipSteps.get('parse_order_fields')?.usedPinData, false);
  assert.deepEqual(vipSteps.get('parse_order_fields')?.output, {
    values: { m0: 785, ok_m0: true },
    lists: { t0: ['repeat', 'high-ltv'] },
    is_vip: true,
  });
  assert.equal(vipSteps.get('check_vip_tier')?.execution_kind, 'executed');
  assert.deepEqual(vipSteps.get('check_vip_tier')?.output, { result: true });
  assert.ok(vipSteps.has('tag_vip'), 'VIP branch must execute for $785 order');
  assert.equal(vipSteps.get('tag_vip')?.execution_kind, 'suppressed');
  assert.equal(vipSteps.has('tag_standard'), false, 'Standard branch must NOT run for $785 VIP order');
  assert.deepEqual(vipBody.provenance_summary, {
    executed: 2,
    simulated: 0,
    pinned: 0,
    suppressed: 1,
    skipped: 0,
    executed_external_writes: 0,
    inconclusive: [],
  });

  // 2. $120 Standard order -> Standard branch runs (NOT VIP), inconclusive is []
  const stdRes = await app.request('/v1/flows/shopify-vip-order-repro/simulate', {
    method: 'POST',
    headers: bearer('editor'),
    body: JSON.stringify({
      triggerPayload: { order_id: 'ord_120', total_price: '120.00', tags: '' },
    }),
  });
  assert.equal(stdRes.status, 200, await stdRes.clone().text());
  const stdBody = (await stdRes.json()) as Json;
  const stdSteps = new Map<string, Json>(stdBody.steps.map((s: Json) => [s.nodeId, s]));
  assert.equal(stdSteps.get('parse_order_fields')?.execution_kind, 'executed');
  assert.equal(stdSteps.has('tag_standard'), true, 'Standard branch must execute for $120 order');
  assert.equal(stdSteps.has('tag_vip'), false, 'VIP branch must NOT execute for $120 order');
  assert.deepEqual(stdBody.provenance_summary.inconclusive, []);

  // 3. Chained function run(input) -> module.exports -> top-level return -> branch
  const chainRes = await app.request('/v1/flows/code-formats-repro/simulate', {
    method: 'POST',
    headers: bearer('editor'),
    body: JSON.stringify({ triggerPayload: { amount: 300 } }),
  });
  assert.equal(chainRes.status, 200, await chainRes.clone().text());
  const chainBody = (await chainRes.json()) as Json;
  const chainSteps = new Map<string, Json>(chainBody.steps.map((s: Json) => [s.nodeId, s]));
  assert.equal(chainSteps.get('fn_run_step')?.execution_kind, 'executed');
  assert.deepEqual(chainSteps.get('fn_run_step')?.output, { doubled: 600 });
  assert.equal(chainSteps.get('cjs_exports_step')?.execution_kind, 'executed');
  assert.deepEqual(chainSteps.get('cjs_exports_step')?.output, { plusTen: 610 });
  assert.equal(chainSteps.get('top_return_step')?.execution_kind, 'executed');
  assert.deepEqual(chainSteps.get('top_return_step')?.output, { tier: 'vip', total: 610 });
  assert.ok(chainSteps.has('vip_done'));
  assert.equal(chainSteps.has('standard_done'), false);
  assert.deepEqual(chainBody.provenance_summary.inconclusive, []);

  // 4. Custom deps.codeEvaluator override is respected when explicitly supplied
  const customCalls: Array<{ nodeId: unknown; input: unknown }> = [];
  const customApp = createApp({
    pool: mockPool,
    codeEvaluator: (node, input) => {
      customCalls.push({ nodeId: node.id, input });
      return { values: { m0: 999, ok_m0: true }, lists: { t0: [] }, is_vip: true };
    },
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_vip_sim', actorId: 'ed_1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'internal-secret-vip-sim-00000002',
    workflowStarter: {
      async startWorkflow() {
        throw new Error('unused');
      },
    },
  });
  const overrideRes = await customApp.request('/v1/flows/shopify-vip-order-repro/simulate', {
    method: 'POST',
    headers: bearer('editor'),
    body: JSON.stringify({ triggerPayload: { order_id: 'ord_1', total_price: '10.00', tags: '' } }),
  });
  assert.equal(overrideRes.status, 200);
  const overrideBody = (await overrideRes.json()) as Json;
  assert.equal(customCalls.length, 1);
  assert.equal(customCalls[0]?.nodeId, 'parse_order_fields');
  assert.ok(overrideBody.steps.some((s: Json) => s.nodeId === 'tag_vip'));
  assert.deepEqual(overrideBody.provenance_summary.inconclusive, []);
});

test('POST /v1/flows/:slug/simulate marks branches and switches depending on stubbed connect_tool steps as inconclusive', async () => {
  const top25 = exportTop25ConnectTools();
  const shopifyGetOrder = top25.find(t => t.name === 'shopify_get_order');
  const shopifyAddTag = top25.find(t => t.name === 'shopify_add_order_tag');
  assert.ok(shopifyGetOrder, 'shopify_get_order descriptor must exist');
  assert.ok(shopifyAddTag, 'shopify_add_order_tag descriptor must exist');

  const flowDef = {
    schema: SCHEMA,
    slug: 'inconclusive-branch-repro',
    title: 'Branch reading from stubbed connect_tool',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'fetch_order_tool',
        type: 'connect_tool',
        tool: 'shopify_get_order',
        schemaHash: shopifyGetOrder.schemaHash,
        sideEffects: 'none',
        args: { order_id: { $expr: 'trigger.order_id' } },
      },
      {
        id: 'check_trigger_only',
        type: 'branch',
        condition: { op: 'gte', path: 'trigger.total_cents', value: 50000 },
      },
      {
        id: 'check_stubbed_vip',
        type: 'branch',
        condition: { op: 'eq', path: 'steps.fetch_order_tool.output.tier', value: 'vip' },
      },
      {
        id: 'shape_from_stub',
        type: 'transform',
        fields: {
          sla: { $expr: 'steps.fetch_order_tool.output.sla' },
        },
      },
      {
        id: 'switch_sla_transitive',
        type: 'switch',
        cases: [
          { port: 'priority', condition: { op: 'eq', path: 'steps.shape_from_stub.output.sla', value: 'priority' } },
        ],
      },
      {
        id: 'tag_priority',
        type: 'connect_tool',
        tool: 'shopify_add_order_tag',
        schemaHash: shopifyAddTag.schemaHash,
        sideEffects: 'idempotent',
        args: { order_id: { $expr: 'trigger.order_id' }, tag: 'priority' },
      },
      { id: 'done_default', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fetch_order_tool' },
      { from: 'fetch_order_tool', port: 'out', to: 'check_trigger_only' },
      { from: 'check_trigger_only', port: 'true', to: 'check_stubbed_vip' },
      { from: 'check_trigger_only', port: 'false', to: 'done_default' },
      { from: 'check_stubbed_vip', port: 'true', to: 'shape_from_stub' },
      { from: 'check_stubbed_vip', port: 'false', to: 'shape_from_stub' },
      { from: 'shape_from_stub', port: 'out', to: 'switch_sla_transitive' },
      { from: 'switch_sla_transitive', port: 'priority', to: 'tag_priority' },
      { from: 'switch_sla_transitive', port: 'default', to: 'done_default' },
    ],
  };

  const mockPool = {
    connect: async () => ({
      query: async (sql: string) => {
        if (sql.includes('FROM fl_flows f') && sql.includes('JOIN fl_flow_versions v')) {
          return { rows: [{ id: 'flow_inc_1', definition_json: flowDef }] };
        }
        return { rows: [] };
      },
      release() {},
    }),
  } as unknown as Pool;

  const app = createApp({
    pool: mockPool,
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_inc', actorId: 'ed_1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'internal-secret-inc-test-0000001',
    workflowStarter: {
      async startWorkflow() {
        throw new Error('unused');
      },
    },
  });

  // 1. Unpinned connect_tool stub -> direct branch AND transitive switch are listed in provenance_summary.inconclusive; trigger-only branch is NOT
  const stubbedRes = await app.request('/v1/flows/inconclusive-branch-repro/simulate', {
    method: 'POST',
    headers: bearer('editor'),
    body: JSON.stringify({ triggerPayload: { order_id: 'ord_785', total_cents: 78500 } }),
  });
  assert.equal(stubbedRes.status, 200, await stubbedRes.clone().text());
  const stubbedBody = (await stubbedRes.json()) as Json;
  assert.equal(stubbedBody.ok, true);
  assert.deepEqual(stubbedBody.provenance_summary.inconclusive, ['check_stubbed_vip', 'switch_sla_transitive']);

  // 2. Pinning the upstream connect_tool clears inconclusive completely and routes down the priority branch
  const pinnedRes = await app.request('/v1/flows/inconclusive-branch-repro/simulate', {
    method: 'POST',
    headers: bearer('editor'),
    body: JSON.stringify({
      triggerPayload: { order_id: 'ord_785', total_cents: 78500 },
      pinData: { fetch_order_tool: { tier: 'vip', sla: 'priority' } },
    }),
  });
  assert.equal(pinnedRes.status, 200, await pinnedRes.clone().text());
  const pinnedBody = (await pinnedRes.json()) as Json;
  assert.equal(pinnedBody.ok, true);
  assert.deepEqual(pinnedBody.provenance_summary.inconclusive, []);
  assert.ok(pinnedBody.steps.some((s: Json) => s.nodeId === 'tag_priority'));
});

test('POST /v1/flows/:slug/simulate times out runaway while(true){} code nodes safely within 150ms and enforces node:vm sandbox caps', async () => {
  assert.equal(DEFAULT_API_CODE_EVALUATOR_TIMEOUT_MS, 150);
  assert.equal(DEFAULT_API_CODE_EVALUATOR_MAX_OUTPUT_BYTES, 256 * 1024);

  const runawayFlowDef = {
    schema: SCHEMA,
    slug: 'runaway-code-loop',
    title: 'Runaway infinite loop code node',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'infinite_loop',
        type: 'code',
        language: 'javascript',
        sideEffects: 'none',
        input: { $expr: 'trigger' },
        code: 'export default function run() { while (true) {} }',
      },
      { id: 'after_loop_noop', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'infinite_loop' },
      { from: 'infinite_loop', port: 'out', to: 'after_loop_noop' },
    ],
  };

  const healthyFlowDef = {
    schema: SCHEMA,
    slug: 'healthy-after-timeout',
    title: 'Healthy code node after timeout',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'ok_code',
        type: 'code',
        language: 'javascript',
        sideEffects: 'none',
        input: { amount: { $expr: 'trigger.amount' } },
        code: 'export default function run(input) { return { ok: true, amount: input.amount }; }',
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'ok_code' }],
  };

  const mockPool = {
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes('FROM fl_flows f') && sql.includes('JOIN fl_flow_versions v')) {
          const slug = String(params?.[0] ?? '');
          if (slug === 'runaway-code-loop') return { rows: [{ id: 'flow_loop', definition_json: runawayFlowDef }] };
          if (slug === 'healthy-after-timeout') return { rows: [{ id: 'flow_ok', definition_json: healthyFlowDef }] };
        }
        return { rows: [] };
      },
      release() {},
    }),
  } as unknown as Pool;

  const app = createApp({
    pool: mockPool,
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_timeout', actorId: 'ed_1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'internal-secret-timeout-00000001',
    workflowStarter: {
      async startWorkflow() {
        throw new Error('unused');
      },
    },
  });

  // 1. Runaway while(true){} times out safely around 150ms and fails closed without crashing the API
  const startedAt = Date.now();
  const timeoutRes = await app.request('/v1/flows/runaway-code-loop/simulate', {
    method: 'POST',
    headers: bearer('editor'),
    body: JSON.stringify({ triggerPayload: { ok: true } }),
  });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(timeoutRes.status, 200, await timeoutRes.clone().text());
  const timeoutBody = (await timeoutRes.json()) as Json;
  assert.equal(timeoutBody.ok, false);
  assert.equal(timeoutBody.finalStatus, 'failed');
  assert.equal(timeoutBody.error, 'CODE_EVALUATION_TIMEOUT');
  assert.equal(timeoutBody.steps.length, 1);
  assert.equal(timeoutBody.steps[0]?.nodeId, 'infinite_loop');
  assert.equal(timeoutBody.steps[0]?.status, 'failed');
  assert.equal(timeoutBody.steps[0]?.error, 'CODE_EVALUATION_TIMEOUT');
  assert.ok(elapsedMs >= 100 && elapsedMs < 2_000, `expected bounded timeout near 150ms, got ${elapsedMs}ms`);

  // 2. API remains healthy immediately after timeout
  const healthyRes = await app.request('/v1/flows/healthy-after-timeout/simulate', {
    method: 'POST',
    headers: bearer('editor'),
    body: JSON.stringify({ triggerPayload: { amount: 42 } }),
  });
  assert.equal(healthyRes.status, 200);
  const healthyBody = (await healthyRes.json()) as Json;
  assert.equal(healthyBody.ok, true);
  assert.deepEqual(healthyBody.steps[0]?.output, { ok: true, amount: 42 });

  // 3. Direct bounded evaluator isolation, frozen cloned input, and 256 KiB JSON output cap
  const evaluator = createApiBoundedCodeEvaluator();

  const globalsProbe = await evaluator(
    {
      id: 'probe',
      type: 'code',
      language: 'javascript',
      code: [
        'export default function run() {',
        '  return {',
        '    process: typeof process,',
        '    require: typeof require,',
        '    globalThis: typeof globalThis,',
        '    fetch: typeof fetch,',
        '    Buffer: typeof Buffer,',
        '    eval: typeof eval,',
        '    WebAssembly: typeof WebAssembly,',
        '  };',
        '}',
      ].join('\n'),
    },
    {},
  );
  assert.deepEqual(globalsProbe, {
    process: 'undefined',
    require: 'undefined',
    globalThis: 'undefined',
    fetch: 'undefined',
    Buffer: 'undefined',
    eval: 'undefined',
    WebAssembly: 'undefined',
  });

  // Code generation from strings and Function constructor escape are blocked
  for (const escapeCode of [
    'export default function run() { return ({}).constructor.constructor("return 1")(); }',
    'export default function run() { return Function("return 1")(); }',
    'import fs from "node:fs"; export default function run() { return {}; }',
  ]) {
    assert.throws(() => evaluator({ id: 'esc', type: 'code', language: 'javascript', code: escapeCode }, {}));
  }

  // Input is deeply frozen and cloned so mutation fails closed and never touches host object
  const hostInput = { nested: { total: 785 } };
  assert.throws(
    () =>
      evaluator(
        {
          id: 'mutate',
          type: 'code',
          language: 'javascript',
          code: 'export default function run(input) { input.nested.total = 0; return input; }',
        },
        hostInput,
      ),
    /CODE_RUNTIME_ERROR/,
  );
  assert.equal(hostInput.nested.total, 785);

  // 256 KiB JSON output cap fails closed cleanly
  assert.throws(
    () =>
      evaluator(
        {
          id: 'huge',
          type: 'code',
          language: 'javascript',
          code: 'export default function run() { return { blob: "a".repeat(270000) }; }',
        },
        {},
      ),
    /CODE_OUTPUT_TOO_LARGE/,
  );

  // Unbalanced closing brace cannot escape wrapper scope
  assert.throws(
    () =>
      evaluator(
        {
          id: 'breakout',
          type: 'code',
          language: 'javascript',
          code: '})()); return "pwned"; (function () {',
        },
        {},
      ),
    /CODE_COMPILATION_FAILED/,
  );
});

test('parseJsonPreservingUnsafeIds and signed Shopify webhooks decode 64-bit integer IDs losslessly without rounding', async () => {
  // 1. Direct lexical scanner: 64-bit IDs > MAX_SAFE_INTEGER become exact strings, safe ints stay numbers, strings untouched
  const rawScannerJson = [
    '{',
    '  "id": 820982911946154501,',
    '  "sibling_id": 820982911946154502,',
    '  "max_safe": 9007199254740991,',
    '  "just_unsafe": 9007199254740992,',
    '  "min_safe": -9007199254740991,',
    '  "neg_unsafe": -9007199254740992,',
    '  "quantity": 101,',
    '  "zero": 0,',
    '  "decimal": 123456789012345678.5,',
    '  "sci": 1e20,',
    '  "note": "literal 820982911946154501 \\"820982911946154502\\" \\\\ trailing",',
    '  "customer": { "id": 820982911946154502 },',
    '  "line_items": [',
    '    { "id": 820982911946154501, "variant_id": 820982911946154502, "quantity": 101 }',
    '  ],',
    '  "ids": [101, 820982911946154501, 820982911946154502]',
    '}',
  ].join('\n');

  const decoded = parseJsonPreservingUnsafeIds(rawScannerJson) as Json;
  assert.equal(decoded.id, '820982911946154501');
  assert.equal(decoded.sibling_id, '820982911946154502');
  assert.notEqual(decoded.id, '820982911946154500');
  assert.notEqual(decoded.sibling_id, '820982911946154500');
  assert.equal(decoded.max_safe, 9007199254740991);
  assert.equal(typeof decoded.max_safe, 'number');
  assert.equal(decoded.just_unsafe, '9007199254740992');
  assert.equal(decoded.min_safe, -9007199254740991);
  assert.equal(typeof decoded.min_safe, 'number');
  assert.equal(decoded.neg_unsafe, '-9007199254740992');
  assert.equal(decoded.quantity, 101);
  assert.equal(typeof decoded.quantity, 'number');
  assert.equal(decoded.zero, 0);
  assert.equal(typeof decoded.decimal, 'number');
  assert.equal(typeof decoded.sci, 'number');
  assert.equal(decoded.note, 'literal 820982911946154501 "820982911946154502" \\ trailing');
  assert.equal(decoded.customer.id, '820982911946154502');
  assert.equal(decoded.line_items[0].id, '820982911946154501');
  assert.equal(decoded.line_items[0].variant_id, '820982911946154502');
  assert.equal(decoded.line_items[0].quantity, 101);
  assert.deepEqual(decoded.ids, [101, '820982911946154501', '820982911946154502']);

  // Malformed JSON containing 16+ digit tokens must still fail SyntaxError rather than being turned into valid JSON
  for (const invalidJson of [
    '{820982911946154501: 1}',
    '{"a": 1, 820982911946154501: 2}',
    '{"a": 0820982911946154501}',
    '{"a": -0820982911946154501}',
    '{"a": - 820982911946154501}',
    '{"a": 820982911946154501foo}',
    '{"a": "unterminated 820982911946154501',
  ]) {
    assert.throws(() => parseJsonPreservingUnsafeIds(invalidJson), SyntaxError, `must reject: ${invalidJson}`);
  }

  // 2. Signed Shopify webhooks with 64-bit IDs 820982911946154501 and 820982911946154502
  const secret = 'shopify-64bit-webhook-secret-0123456789';
  const rawOrder1 = Buffer.from(
    '{"id":820982911946154501,"name":"#5501","total_price":"199.00","note":"Order 820982911946154501 ref \\"820982911946154502\\"","customer":{"id":820982911946154502},"line_items":[{"id":820982911946154501,"sku":"VIP-1","quantity":101}]}',
    'utf8',
  );
  const rawOrder2 = Buffer.from(
    '{"id":820982911946154502,"name":"#5502","total_price":"249.00","note":"Order 820982911946154502","customer":{"id":820982911946154501},"line_items":[{"id":820982911946154502,"sku":"VIP-2","quantity":101}]}',
    'utf8',
  );

  const verifySigned = (raw: Buffer) =>
    verifyProviderWebhook({
      provider: 'shopify',
      rawBody: raw,
      headers: new Headers({
        'x-shopify-hmac-sha256': createHmac('sha256', secret).update(raw).digest('base64'),
        'x-shopify-topic': 'orders/create',
        'x-shopify-shop-domain': 'astra-store.myshopify.com',
        'x-shopify-api-version': '2026-10',
      }),
      secret,
      canonicalUrl: 'https://flows.example.com/v1/ingress/webhooks/flw_tok64',
      nowSec: NOW,
    });

  const v1 = verifySigned(rawOrder1);
  const v2 = verifySigned(rawOrder2);
  assert.equal(v1.ok && v1.kind === 'event', true);
  assert.equal(v2.ok && v2.kind === 'event', true);
  if (v1.ok && v1.kind === 'event' && v2.ok && v2.kind === 'event') {
    assert.equal(v1.payload.id, '820982911946154501');
    assert.equal(v2.payload.id, '820982911946154502');
    assert.notEqual(v1.payload.id, v2.payload.id);
    assert.notEqual(String(v1.payload.id), '820982911946154500');
    assert.notEqual(String(v2.payload.id), '820982911946154500');
    assert.equal((v1.payload.customer as Json).id, '820982911946154502');
    assert.equal((v2.payload.customer as Json).id, '820982911946154501');
    assert.equal((v1.payload.line_items as Json[])[0]?.id, '820982911946154501');
    assert.equal((v2.payload.line_items as Json[])[0]?.id, '820982911946154502');
    assert.equal((v1.payload.line_items as Json[])[0]?.quantity, 101);
    assert.equal(v1.payload.note, 'Order 820982911946154501 ref "820982911946154502"');
    assert.equal(v1.deliveryId, '820982911946154501');
    assert.equal(v2.deliveryId, '820982911946154502');
    assert.notEqual(v1.dedupeDigest, v2.dedupeDigest);

    const normalized1 = normalizeShopifyEventPayload('orders/create', v1.payload);
    const normalized2 = normalizeShopifyEventPayload('orders/create', v2.payload);
    assert.equal(normalized1.order_id, '820982911946154501');
    assert.equal(normalized1.customer_id, '820982911946154502');
    assert.equal(normalized2.order_id, '820982911946154502');
    assert.equal(normalized2.customer_id, '820982911946154501');
  }

  // 3. Shopify bridge route POST /v1/ingress/shopify/events also parses 64-bit IDs losslessly
  const bridgeSecret = 'shopify-bridge-64bit-secret-0123456789';
  const shopDomain = 'astra-bridge.myshopify.com';
  const shopId = '820982911946154509';
  const startedFromBridge: StartWorkflowRequest[] = [];
  const bridgeFlowDef = {
    schema: SCHEMA,
    slug: 'shopify-bridge-64bit',
    title: 'Shopify Bridge 64-bit Order Flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'on_order', type: 'connections_event', eventName: 'order_created' },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'on_order', port: 'out', to: 'done' }],
  };
  const bridgePool = {
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes('INSERT INTO fl_dedupe_keys')) return { rows: [{ dedupe_key: params?.[2] ?? 'k' }], rowCount: 1 };
        if (sql.includes('FROM fl_trigger_subscriptions') && sql.includes('candidates')) {
          return { rows: [{ flow_id: 'flow_bridge_64' }] };
        }
        if (sql.includes('SELECT id,slug,active_version_id,status FROM fl_flows WHERE id=$1 FOR SHARE')) {
          return { rows: [{ id: 'flow_bridge_64', slug: bridgeFlowDef.slug, active_version_id: 'ver_bridge_64', status: 'active' }] };
        }
        if (sql.includes('SELECT definition_json,published_at FROM fl_flow_versions WHERE flow_id=$1 AND id=$2')) {
          return { rows: [{ definition_json: bridgeFlowDef, published_at: '2026-04-01T00:00:00.000Z' }] };
        }
        if (sql.includes('SELECT filter_ast FROM fl_trigger_subscriptions')) {
          return { rows: [{ filter_ast: null }] };
        }
        if (sql.includes('fl_consume_run_quota')) {
          return { rows: [{ exceeded_metric: null, quota_limit: 0, current_usage: 0 }] };
        }
        if (sql.includes('INSERT INTO fl_runs')) {
          return {
            rows: [
              {
                id: String(params?.[0] ?? 'run_bridge_64'),
                flow_version_id: 'ver_bridge_64',
                trigger_payload_json: JSON.parse(String(params?.[7] ?? '{}')),
                person_key: params?.[8] ?? null,
                cancel_on_withdrawal: false,
              },
            ],
          };
        }
        return { rows: [] };
      },
      release() {},
    }),
  } as unknown as Pool;

  const bridgeApp = createApp({
    pool: bridgePool,
    authResolver: () => null,
    ingressResolver: () => null,
    internalAuthSecret: 'internal-bridge-64-secret-00000001',
    shopifyBridgeSecret: bridgeSecret,
    shopifyOrgResolver: ({ shopId: s }) => (s === shopId ? 'org_bridge_64' : null),
    nowSec: () => NOW,
    workflowStarter: {
      async startWorkflow(req) {
        startedFromBridge.push(req);
        return { workflowId: req.workflowId, runId: `run_${startedFromBridge.length}`, alreadyExists: false };
      },
    },
  });

  const bridgeRaw1 =
    `{"eventId":"sh_evt_64bit_0001","topic":"orders/create","shopDomain":"${shopDomain}","shopId":"${shopId}","payload":{"id":820982911946154501,"name":"#5501","total_price":"199.00","customer":{"id":820982911946154502},"line_items":[{"id":820982911946154501,"sku":"VIP-1","quantity":101}]}}`;
  const bridgeRaw2 =
    `{"eventId":"sh_evt_64bit_0002","topic":"orders/create","shopDomain":"${shopDomain}","shopId":"${shopId}","payload":{"id":820982911946154502,"name":"#5502","total_price":"249.00","customer":{"id":820982911946154501},"line_items":[{"id":820982911946154502,"sku":"VIP-2","quantity":101}]}}`;

  for (const [idx, [raw, expectedOrderId, expectedCustomerId]] of ([
    [bridgeRaw1, '820982911946154501', '820982911946154502'],
    [bridgeRaw2, '820982911946154502', '820982911946154501'],
  ] as const).entries()) {
    const pathname = '/v1/ingress/shopify/events';
    const timestamp = String(NOW);
    const nonce = `nonce_64bit_000000000000000${idx + 1}`;
    const sig = signShopifyFlowsBridgeRequest({
      secret: bridgeSecret,
      method: 'POST',
      pathname,
      shopDomain,
      shopId,
      timestamp,
      nonce,
      rawBody: raw,
    });
    const res = await bridgeApp.request(pathname, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-archway-shop': shopDomain,
        'x-archway-shop-id': shopId,
        'x-archway-timestamp': timestamp,
        'x-archway-nonce': nonce,
        'x-archway-signature': sig,
      },
      body: raw,
    });
    assert.equal(res.status, 200, await res.clone().text());
    const started = startedFromBridge[startedFromBridge.length - 1]!;
    const props = started.event.properties as Json;
    assert.equal(props.id, expectedOrderId);
    assert.equal(props.order_id, expectedOrderId);
    assert.equal(props.customer.id, expectedCustomerId);
    assert.equal(props.customer_id, expectedCustomerId);
    assert.equal(props.line_items[0].id, expectedOrderId);
    assert.equal(props.line_items[0].quantity, 101);
    assert.equal(started.personKey, `shopify:${shopId}:customer:${expectedCustomerId}`);
  }
});

test('worker step callbacks persist simulated: true provenance and expose simulated on steps and has_simulated_steps on runs', async () => {
  const orgId = 'org_sim_prov';
  const internalSecret = 'internal-sim-prov-secret-000000001';

  interface StoredRun {
    id: string;
    org_id: string;
    flow_id: string;
    flow_slug: string;
    flow_title: string;
    flow_version_id: string;
    workflow_id: string;
    run_id: string;
    status: string;
    trigger_event_id: string;
    trigger_payload_json: Json;
    started_at: string;
    finished_at: string | null;
    error_summary: string | null;
    is_embedded_child: boolean;
    is_error_handler: boolean;
  }
  interface StoredStep {
    id: string;
    org_id: string;
    run_record_id: string;
    node_id: string;
    attempt: number;
    status: string;
    input_sha256: string | null;
    output_sha256: string | null;
    output_blob_ref: string | null;
    output_json: unknown;
    ledger_action_id: string | null;
    ledger_receipt_id: string | null;
    duration_ms: number | null;
    error_summary: string | null;
    started_at: string;
    finished_at: string | null;
  }

  const runs = new Map<string, StoredRun>([
    [
      'run_sim',
      {
        id: 'run_sim',
        org_id: orgId,
        flow_id: 'flow_1',
        flow_slug: 'demo-flow',
        flow_title: 'Demo Flow',
        flow_version_id: 'ver_1',
        workflow_id: `${orgId}:demo-flow:1`,
        run_id: 'temporal_run_sim',
        status: 'running',
        trigger_event_id: 'evt_sim_1',
        trigger_payload_json: { order_id: 'ord_1' },
        started_at: '2026-04-01T10:00:00.000Z',
        finished_at: null,
        error_summary: null,
        is_embedded_child: false,
        is_error_handler: false,
      },
    ],
    [
      'run_live',
      {
        id: 'run_live',
        org_id: orgId,
        flow_id: 'flow_1',
        flow_slug: 'demo-flow',
        flow_title: 'Demo Flow',
        flow_version_id: 'ver_1',
        workflow_id: `${orgId}:demo-flow:2`,
        run_id: 'temporal_run_live',
        status: 'running',
        trigger_event_id: 'evt_live_1',
        trigger_payload_json: { order_id: 'ord_2' },
        started_at: '2026-04-01T10:05:00.000Z',
        finished_at: null,
        error_summary: null,
        is_embedded_child: false,
        is_error_handler: false,
      },
    ],
  ]);
  const steps: StoredStep[] = [];
  const kv = new Map<string, Json>();
  const kvKey = (ns: string, key: string) => `${ns}\0${key}`;
  const isTerminalStep = (status: string) => status === 'succeeded' || status === 'failed' || status === 'cancelled';
  const isShadowOut = (out: unknown) =>
    out !== null && typeof out === 'object' && !Array.isArray(out) && (out as Json).simulated === true && ((out as Json).shadow === true || (out as Json).dryRun === true);

  const mockPool = {
    connect: async () => ({
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('SELECT r.*,f.slug AS flow_slug') && sql.includes('WHERE r.id=$1')) {
          const hit = runs.get(String(params[0]));
          return { rows: hit ? [{ ...hit, sync_validation_marker: null }] : [] };
        }
        if (sql.includes('SELECT r.*,f.slug AS flow_slug') && sql.includes('WHERE r.run_id=$1')) {
          const hit = [...runs.values()].find(r => r.run_id === String(params[0]));
          return { rows: hit ? [{ ...hit, sync_validation_marker: null }] : [] };
        }
        if (sql.includes('SELECT r.id,r.org_id,r.flow_id,f.slug AS flow_slug') && sql.includes('WHERE r.id=$1')) {
          const hit = runs.get(String(params[0]));
          return { rows: hit ? [{ ...hit, sync_validation_marker: null }] : [] };
        }
        if (sql.includes('SELECT trigger_payload_json FROM fl_runs WHERE id=$1 FOR UPDATE')) {
          const hit = runs.get(String(params[0]));
          return { rows: hit ? [{ trigger_payload_json: hit.trigger_payload_json }] : [] };
        }
        if (sql.includes('AS has_simulated_steps') && sql.includes('WHERE r.id = ANY($1::text[])')) {
          const ids = (params[0] as string[]) ?? [];
          const simNs = String(params[1]);
          return {
            rows: ids.flatMap(id => {
              const hit = runs.get(id);
              if (!hit) return [];
              const simEntry = kv.get(kvKey(simNs, id));
              const stepIdsObj = simEntry && typeof simEntry.step_ids === 'object' && simEntry.step_ids !== null ? (simEntry.step_ids as Json) : null;
              const hasKvSim = stepIdsObj !== null && Object.values(stepIdsObj).some(v => v === true);
              const hasOutSim = steps.some(s => s.run_record_id === id && isShadowOut(s.output_json));
              return [{
                id,
                flow_title: hit.flow_title,
                trigger_type: 'manual',
                trigger_event_name: null,
                trigger_provider: null,
                trigger_cron: null,
                trigger_timezone: null,
                waiting_step: false,
                pending_action_id: null,
                has_simulated_steps: hasKvSim || hasOutSim,
              }];
            }),
          };
        }
        if (sql.includes('INSERT INTO fl_run_steps') && sql.includes('FROM UNNEST')) {
          const runRecordId = String(params[1]);
          const ids = params[2] as string[];
          const nodeIds = params[3] as string[];
          const attempts = params[4] as number[];
          const statuses = params[5] as string[];
          const inputShas = params[6] as Array<string | null>;
          const outputShas = params[7] as Array<string | null>;
          const blobRefs = params[8] as Array<string | null>;
          const outputJsons = params[9] as Array<string | null>;
          const actionIds = params[10] as Array<string | null>;
          const receiptIds = params[11] as Array<string | null>;
          const durations = params[12] as Array<number | null>;
          const errorSummaries = params[13] as Array<string | null>;
          const returned: Json[] = [];
          for (let i = 0; i < ids.length; i++) {
            const existing = steps.find(
              s => s.run_record_id === runRecordId && s.node_id === nodeIds[i] && s.attempt === attempts[i],
            );
            const parsedOut = outputJsons[i] === null ? null : JSON.parse(outputJsons[i]!);
            if (!existing) {
              const row: StoredStep = {
                id: ids[i]!,
                org_id: String(params[0]),
                run_record_id: runRecordId,
                node_id: nodeIds[i]!,
                attempt: attempts[i]!,
                status: statuses[i]!,
                input_sha256: inputShas[i] ?? null,
                output_sha256: outputShas[i] ?? null,
                output_blob_ref: blobRefs[i] ?? null,
                output_json: parsedOut,
                ledger_action_id: actionIds[i] ?? null,
                ledger_receipt_id: receiptIds[i] ?? null,
                duration_ms: durations[i] ?? null,
                error_summary: errorSummaries[i] ?? null,
                started_at: '2026-04-01T10:00:01.000Z',
                finished_at: isTerminalStep(statuses[i]!) ? '2026-04-01T10:00:02.000Z' : null,
              };
              steps.push(row);
              returned.push({ id: row.id, node_id: row.node_id, attempt: row.attempt, is_new: true, prev_status: null });
            } else if (!isTerminalStep(existing.status)) {
              const prev = existing.status;
              existing.status = statuses[i]!;
              existing.output_json = parsedOut;
              returned.push({ id: existing.id, node_id: existing.node_id, attempt: existing.attempt, is_new: false, prev_status: prev });
            }
          }
          return { rows: returned };
        }
        if (sql.includes('INSERT INTO fl_run_steps')) {
          const id = String(params[0]);
          const runRecordId = String(params[2]);
          const nodeId = String(params[3]);
          const attempt = Number(params[4]);
          const status = String(params[5]);
          const parsedOut = params[9] === null ? null : JSON.parse(String(params[9]));
          const existing = steps.find(s => s.run_record_id === runRecordId && s.node_id === nodeId && s.attempt === attempt);
          if (!existing) {
            const row: StoredStep = {
              id,
              org_id: String(params[1]),
              run_record_id: runRecordId,
              node_id: nodeId,
              attempt,
              status,
              input_sha256: (params[6] as string | null) ?? null,
              output_sha256: (params[7] as string | null) ?? null,
              output_blob_ref: (params[8] as string | null) ?? null,
              output_json: parsedOut,
              ledger_action_id: (params[10] as string | null) ?? null,
              ledger_receipt_id: (params[11] as string | null) ?? null,
              duration_ms: (params[12] as number | null) ?? null,
              error_summary: (params[13] as string | null) ?? null,
              started_at: '2026-04-01T10:00:01.000Z',
              finished_at: isTerminalStep(status) ? '2026-04-01T10:00:02.000Z' : null,
            };
            steps.push(row);
            return { rows: [{ ...row, is_new: true, prev_status: null }] };
          }
          if (isTerminalStep(existing.status)) return { rows: [] };
          const prev = existing.status;
          existing.status = status;
          existing.output_json = parsedOut;
          existing.finished_at = isTerminalStep(status) ? '2026-04-01T10:00:02.000Z' : existing.finished_at;
          return { rows: [{ ...existing, is_new: false, prev_status: prev }] };
        }
        if (sql.includes('SELECT * FROM fl_run_steps WHERE run_record_id=$1 AND node_id=$2 AND attempt=$3')) {
          const hit = steps.find(
            s => s.run_record_id === String(params[0]) && s.node_id === String(params[1]) && s.attempt === Number(params[2]),
          );
          return { rows: hit ? [{ ...hit }] : [] };
        }
        if (sql.includes('FROM fl_run_steps WHERE run_record_id=$1')) {
          const runRecordId = String(params[0]);
          return {
            rows: steps
              .filter(s => s.run_record_id === runRecordId)
              .map(s => ({
                ...s,
                output_bytes: s.output_json === null ? null : Buffer.byteLength(JSON.stringify(s.output_json), 'utf8'),
                output_simulated: isShadowOut(s.output_json),
                sql_truncated: false,
              })),
          };
        }
        if (sql.includes('INSERT INTO fl_state_kv') && sql.includes("jsonb_build_object('step_ids'")) {
          const ns = String(params[1]);
          const key = String(params[2]);
          const patch = JSON.parse(String(params[3])) as Json;
          const prev = kv.get(kvKey(ns, key));
          const merged = { ...(prev && typeof prev.step_ids === 'object' ? (prev.step_ids as Json) : {}), ...patch };
          kv.set(kvKey(ns, key), { step_ids: merged });
          return { rows: [] };
        }
        if (sql.includes('SELECT namespace, value_json FROM fl_state_kv WHERE org_id = $1 AND key = $2 AND namespace IN ($3, $4, $5)')) {
          const key = String(params[1]);
          const namespaces = [String(params[2]), String(params[3]), String(params[4])];
          const matched: Array<{ namespace: string; value_json: Json }> = [];
          for (const ns of namespaces) {
            const val = kv.get(kvKey(ns, key));
            if (val) matched.push({ namespace: ns, value_json: val });
          }
          return { rows: matched };
        }
        if (sql.includes('SELECT value_json FROM fl_state_kv WHERE namespace=$1 AND key=$2')) {
          const val = kv.get(kvKey(String(params[0]), String(params[1])));
          return { rows: val ? [{ value_json: val }] : [] };
        }
        return { rows: [] };
      },
      release() {},
    }),
  } as unknown as Pool;

  const app = createApp({
    pool: mockPool,
    authResolver: createStaticTokenAuthResolver({
      viewer: { orgId, actorId: 'v_1', orgRole: 'viewer', scopes: ['flows:read'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: internalSecret,
    nowSec: () => NOW,
    workflowStarter: {
      async startWorkflow() {
        throw new Error('unused');
      },
    },
  });

  const postInternal = (path: string, payload: unknown) => {
    const raw = JSON.stringify(payload);
    return app.request(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-archway-org-id': orgId,
        'x-archway-internal-signature': signInternalRequest('POST', path, raw, internalSecret, NOW),
      },
      body: raw,
    });
  };

  // 1. Non-boolean simulated fails closed with 400
  const badSim = await postInternal('/internal/runs/run_sim/steps', {
    org_id: orgId,
    run_id: 'run_sim',
    node_id: 'bad_step',
    status: 'succeeded',
    simulated: 'yes',
  });
  assert.equal(badSim.status, 400);

  // 2. Internal KV endpoint blocks direct tampering with _simulated_steps namespace
  const tamperPath = `/internal/state/${orgId}/_simulated_steps/run_sim`;
  const tamperRaw = JSON.stringify({ value: { step_ids: {} } });
  const tamperRes = await app.request(tamperPath, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      'x-archway-org-id': orgId,
      'x-archway-internal-signature': signInternalRequest('PUT', tamperPath, tamperRaw, internalSecret, NOW),
    },
    body: tamperRaw,
  });
  assert.equal(tamperRes.status, 403);

  // 3. Worker posts simulated: true on running step, then transitions to succeeded omitting simulated -> preserved!
  const simRunningRes = await postInternal('/internal/runs/run_sim/steps', {
    org_id: orgId,
    run_id: 'run_sim',
    node_id: 'demo_write',
    status: 'running',
    simulated: true,
    output_json: { orderId: 'ord_1', status: 'queued' },
  });
  assert.equal(simRunningRes.status, 200, await simRunningRes.clone().text());
  const simRunningBody = (await simRunningRes.json()) as Json;
  assert.equal(simRunningBody.simulated, true);
  assert.deepEqual(simRunningBody.output_json, { orderId: 'ord_1', status: 'queued' });

  const simDoneRes = await postInternal('/internal/runs/run_sim/steps', {
    org_id: orgId,
    run_id: 'run_sim',
    node_id: 'demo_write',
    status: 'succeeded',
    output_json: { orderId: 'ord_1', ok: true },
  });
  assert.equal(simDoneRes.status, 200, await simDoneRes.clone().text());
  const simDoneBody = (await simDoneRes.json()) as Json;
  assert.equal(simDoneBody.simulated, true, 'simulated provenance must survive non-terminal -> terminal transition');
  assert.deepEqual(simDoneBody.output_json, { orderId: 'ord_1', ok: true }, 'output_json must remain unmutated');

  // 4. Batch callback persists simulated: true (even with null output_json) alongside a live step (simulated: false)
  const batchRes = await postInternal('/internal/runs/run_sim/steps/batch', {
    org_id: orgId,
    run_id: 'run_sim',
    steps: [
      { node_id: 'sim_null_out', status: 'succeeded', simulated: true },
      { node_id: 'live_step_in_mixed_run', status: 'succeeded', simulated: false, output_json: { ok: true } },
    ],
  });
  assert.equal(batchRes.status, 200, await batchRes.clone().text());

  // 5. Live run posts ordinary live step (simulated omitted)
  const liveRes = await postInternal('/internal/runs/run_live/steps', {
    org_id: orgId,
    run_id: 'run_live',
    node_id: 'live_write',
    status: 'succeeded',
    output_json: { orderId: 'ord_2', ok: true },
  });
  assert.equal(liveRes.status, 200, await liveRes.clone().text());
  assert.equal(((await liveRes.json()) as Json).simulated, false);

  // 6. Verify GET /v1/runs/:runId/steps and GET /v1/runs/:runId for both runs
  const simStepsRes = await app.request('/v1/runs/run_sim/steps', { headers: bearer('viewer') });
  assert.equal(simStepsRes.status, 200);
  const simSteps = ((await simStepsRes.json()) as { steps: Json[] }).steps;
  assert.equal(simSteps.find(s => s.node_id === 'demo_write')?.simulated, true);
  assert.deepEqual(simSteps.find(s => s.node_id === 'demo_write')?.output_json, { orderId: 'ord_1', ok: true });
  assert.equal(simSteps.find(s => s.node_id === 'sim_null_out')?.simulated, true);
  assert.equal(simSteps.find(s => s.node_id === 'sim_null_out')?.output_json, null);
  assert.equal(simSteps.find(s => s.node_id === 'live_step_in_mixed_run')?.simulated, false);

  const simRunRes = await app.request('/v1/runs/run_sim', { headers: bearer('viewer') });
  assert.equal(simRunRes.status, 200);
  assert.equal(((await simRunRes.json()) as Json).has_simulated_steps, true);

  const liveStepsRes = await app.request('/v1/runs/run_live/steps', { headers: bearer('viewer') });
  assert.equal(liveStepsRes.status, 200);
  const liveSteps = ((await liveStepsRes.json()) as { steps: Json[] }).steps;
  assert.equal(liveSteps.find(s => s.node_id === 'live_write')?.simulated, false);

  const liveRunRes = await app.request('/v1/runs/run_live', { headers: bearer('viewer') });
  assert.equal(liveRunRes.status, 200);
  assert.equal(((await liveRunRes.json()) as Json).has_simulated_steps, false);
});

function createMigrationBlockerMockPool() {
  const flowsBySlug = new Map<string, { id: string; slug: string; title: string; description: string | null; status: string; active_version_id: string | null }>();
  const versionsByFlowId = new Map<string, Array<{ id: string; flow_id: string; version_num: number; definition_json: Json; content_sha256: string }>>();

  const mockPool = {
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        if (
          sql.startsWith('BEGIN') ||
          sql.startsWith('COMMIT') ||
          sql.startsWith('ROLLBACK') ||
          sql.includes('set_config') ||
          sql.includes('pg_advisory_xact_lock')
        ) {
          return { rows: [] };
        }
        if (sql.includes('INSERT INTO fl_state_kv') && sql.includes('RETURNING key')) {
          return { rows: [{ key: 'lock' }], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO fl_flows')) {
          const [id, _orgId, slug, title, description] = params as [string, string, string, string, string | null];
          const row = { id, slug, title, description, status: 'draft', active_version_id: null };
          flowsBySlug.set(slug, row);
          versionsByFlowId.set(id, []);
          return { rows: [row] };
        }
        if (sql.includes('INSERT INTO fl_flow_versions')) {
          const [id, _orgId, flowId, defStr, contentSha256] = params as [string, string, string, string, string];
          const list = versionsByFlowId.get(flowId) ?? [];
          const row = {
            id,
            flow_id: flowId,
            version_num: list.length + 1,
            definition_json: JSON.parse(defStr) as Json,
            content_sha256: contentSha256,
          };
          list.push(row);
          versionsByFlowId.set(flowId, list);
          return { rows: [row] };
        }
        if (sql.includes('UPDATE fl_flows SET active_version_id=$2')) {
          const [flowId, versionId] = params as [string, string];
          for (const flow of flowsBySlug.values()) {
            if (flow.id === flowId) {
              flow.active_version_id = versionId;
              flow.status = 'active';
            }
          }
          return { rows: [] };
        }
        if (sql.includes("UPDATE fl_flows SET title=$2, description=$3, status='active'")) {
          const [flowId, title, description, versionId] = params as [string, string, string | null, string];
          for (const flow of flowsBySlug.values()) {
            if (flow.id === flowId) {
              flow.title = title;
              flow.description = description;
              flow.status = 'active';
              flow.active_version_id = versionId;
            }
          }
          return { rows: [] };
        }
        if (sql.includes('SELECT f.slug,v.definition_json FROM fl_flows f JOIN fl_flow_versions v')) {
          const rows: Array<{ slug: string; definition_json: Json }> = [];
          for (const flow of flowsBySlug.values()) {
            if (flow.status !== 'active' || !flow.active_version_id) continue;
            const ver = (versionsByFlowId.get(flow.id) ?? []).find(v => v.id === flow.active_version_id);
            if (ver) rows.push({ slug: flow.slug, definition_json: ver.definition_json });
          }
          return { rows };
        }
        if (sql.includes('SELECT f.id, v.definition_json') && sql.includes('FROM fl_flows f')) {
          const [slug, versionId] = params as [string, string | null];
          const flow = flowsBySlug.get(slug);
          if (!flow) return { rows: [] };
          const list = versionsByFlowId.get(flow.id) ?? [];
          const targetId = versionId ?? flow.active_version_id;
          const matched = targetId ? list.find(v => v.id === targetId) : list[list.length - 1];
          return matched ? { rows: [{ id: flow.id, definition_json: matched.definition_json }] } : { rows: [] };
        }
        if (sql.includes('FROM fl_flows f') && sql.includes('JOIN fl_flow_versions v') && Array.isArray(params)) {
          const [slug, versionId] = params as [string, string | null];
          const flow = flowsBySlug.get(slug);
          if (!flow) return { rows: [] };
          const list = versionsByFlowId.get(flow.id) ?? [];
          const matched = versionId ? list.find(v => v.id === versionId) : list[list.length - 1];
          if (!matched) return { rows: [] };
          return {
            rows: [{
              flow_id: flow.id,
              id: matched.id,
              definition_json: matched.definition_json,
              version_num: matched.version_num,
              active_version_id: flow.active_version_id,
              active_version_num: null,
            }],
          };
        }
        if (sql.includes('SELECT definition_json FROM fl_flow_versions WHERE flow_id=$1 AND id=$2')) {
          const [flowId, versionId] = params as [string, string];
          const matched = (versionsByFlowId.get(flowId) ?? []).find(v => v.id === versionId);
          return matched ? { rows: [{ definition_json: matched.definition_json }] } : { rows: [] };
        }
        if (sql.includes('SELECT definition_json FROM fl_flow_versions WHERE flow_id=$1 ORDER BY version_num DESC LIMIT 1')) {
          const [flowId] = params as [string];
          const list = versionsByFlowId.get(flowId) ?? [];
          const latest = list[list.length - 1];
          return latest ? { rows: [{ definition_json: latest.definition_json }] } : { rows: [] };
        }
        if (sql.includes('FROM fl_flow_versions WHERE flow_id=$1')) {
          const [flowId, versionId] = params as [string, string | null];
          const list = versionsByFlowId.get(flowId) ?? [];
          const matched = versionId ? list.find(v => v.id === versionId) : list[list.length - 1];
          return matched ? { rows: [matched] } : { rows: [] };
        }
        if (sql.includes('FROM fl_flows WHERE slug=$1') || sql.includes('FROM fl_flows WHERE slug = $1')) {
          const slug = params?.[0] as string;
          const flow = flowsBySlug.get(slug);
          return { rows: flow ? [flow] : [] };
        }
        return { rows: [] };
      },
      release() {},
    }),
  } as unknown as Pool;

  return { mockPool, flowsBySlug, versionsByFlowId };
}

test('Shopify Flow derived trigger with manualReviewRequired allows draft save/validate/simulate but blocks publish, PATCH active/resume, config/plan, and config/apply with 422 until resolved', async () => {
  const { mockPool, flowsBySlug } = createMigrationBlockerMockPool();

  const app = createApp({
    pool: mockPool,
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId: 'org_shopify_p0', actorId: 'adm_1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      editor: { orgId: 'org_shopify_p0', actorId: 'ed_1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'internal-secret-shopify-p0-0000001',
    workflowStarter: {
      async startWorkflow() {
        throw new Error('unused');
      },
    },
  });

  const slug = 'shopify-order-risk-derived';
  const blockedDef = {
    schema: SCHEMA,
    slug,
    title: 'High Risk Order Review',
    tenant: { connectProfileSlug: 'default' },
    trigger: {
      id: 'on_order_risk',
      type: 'webhook',
      provider: 'shopify',
      topic: 'orders/updated',
      eventTypes: ['orders/updated'],
      manualReviewRequired: true,
      triggerApproximation: true,
      triggerFidelity: 'derived',
      sourceTrigger: 'order_risk_analyzed',
      approximationReason:
        'Shopify Flow trigger "order_risk_analyzed" was approximated via orders/updated webhook; verify risk-level filter before activation.',
    },
    nodes: [{ id: 'log_risk', type: 'noop', title: 'Record Risk Check' }],
    edges: [{ from: 'on_order_risk', port: 'out', to: 'log_risk' }],
  };

  // Direct helper check
  const directBlockers = findUnresolvedMigrationBlockers(blockedDef);
  assert.deepEqual(directBlockers.nodeIds, ['on_order_risk']);
  assert.equal(directBlockers.blockers.length, 1);
  assert.equal(directBlockers.blockers[0]!.scope, 'trigger');
  assert.equal(directBlockers.blockers[0]!.kind, 'manual_review');
  assert.equal(directBlockers.blockers[0]!.path, '$.trigger');
  assert.match(directBlockers.blockers[0]!.reasons[0]!, /order_risk_analyzed/);

  // 1. Draft save via POST /v1/flows (with definition) succeeds (201)
  const createRes = await app.request('/v1/flows', {
    method: 'POST',
    headers: bearer('editor'),
    body: JSON.stringify({ slug, title: blockedDef.title, definition: blockedDef }),
  });
  assert.equal(createRes.status, 201, await createRes.clone().text());
  const created = (await createRes.json()) as Json;
  const blockedVersionId = created.version.id as string;

  // 2. MCP validate & save_draft succeed
  const mcpValRes = await app.request('/v1/mcp/agent', {
    method: 'POST',
    headers: bearer('editor'),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'archway_flows_validate', arguments: { definition: blockedDef } },
    }),
  });
  assert.equal(mcpValRes.status, 200);
  const mcpValBody = (await mcpValRes.json()) as Json;
  assert.equal(mcpValBody.result.isError, false);
  assert.equal(mcpValBody.result.structuredContent.ok, true);

  // 3. Simulation succeeds (200) so merchant can test the blocked migration
  const simRes = await app.request(`/v1/flows/${slug}/simulate`, {
    method: 'POST',
    headers: bearer('editor'),
    body: JSON.stringify({
      flow_version_id: blockedVersionId,
      triggerPayload: { id: 'ord_1001', risk_level: 'HIGH' },
    }),
  });
  assert.equal(simRes.status, 200, await simRes.clone().text());
  const simBody = (await simRes.json()) as Json;
  assert.equal(simBody.ok, true);

  // 4. REST POST /v1/flows/:slug/publish returns HTTP 422 with structured blocker
  const pubBlocked = await app.request(`/v1/flows/${slug}/publish`, {
    method: 'POST',
    headers: bearer('admin'),
    body: JSON.stringify({ flow_version_id: blockedVersionId }),
  });
  assert.equal(pubBlocked.status, 422);
  const pubBlockedBody = (await pubBlocked.json()) as Json;
  assert.equal(pubBlockedBody.ok, false);
  assert.equal(pubBlockedBody.error, 'unresolved_migration_review');
  assert.deepEqual(pubBlockedBody.node_ids, ['on_order_risk']);
  assert.equal(pubBlockedBody.blockers.length, 1);
  assert.equal(pubBlockedBody.blockers[0].nodeId, 'on_order_risk');
  assert.equal(pubBlockedBody.blockers[0].scope, 'trigger');
  assert.equal(pubBlockedBody.blockers[0].kind, 'manual_review');
  assert.match(String(pubBlockedBody.blockers[0].reasons[0]), /order_risk_analyzed/);

  // 5. MCP archway_flows_publish returns error with structured blocker
  const mcpPubBlocked = await app.request('/v1/mcp/agent', {
    method: 'POST',
    headers: bearer('admin'),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'archway_flows_publish', arguments: { slug, flowVersionId: blockedVersionId, confirm: true } },
    }),
  });
  assert.equal(mcpPubBlocked.status, 200);
  const mcpPubBlockedBody = (await mcpPubBlocked.json()) as Json;
  assert.equal(mcpPubBlockedBody.result.isError, true);
  assert.equal(mcpPubBlockedBody.result.structuredContent.error, 'unresolved_migration_review');
  assert.equal(mcpPubBlockedBody.result.structuredContent.blockers[0].scope, 'trigger');

  // 6. PATCH /v1/flows/:slug { status: 'active' } on unpublished blocked draft returns HTTP 422
  const patchDraftActive = await app.request(`/v1/flows/${slug}`, {
    method: 'PATCH',
    headers: bearer('editor'),
    body: JSON.stringify({ status: 'active' }),
  });
  assert.equal(patchDraftActive.status, 422);
  const patchDraftBody = (await patchDraftActive.json()) as Json;
  assert.equal(patchDraftBody.ok, false);
  assert.equal(patchDraftBody.error, 'unresolved_migration_review');
  assert.equal(patchDraftBody.blockers[0].nodeId, 'on_order_risk');

  // 7. PATCH /v1/flows/:slug { status: 'active' } resuming a paused flow whose pinned active_version_id is blocked ALSO returns HTTP 422
  const flowRec = flowsBySlug.get(slug)!;
  flowRec.status = 'inactive';
  flowRec.active_version_id = blockedVersionId;
  const patchResumeActive = await app.request(`/v1/flows/${slug}`, {
    method: 'PATCH',
    headers: bearer('editor'),
    body: JSON.stringify({ status: 'active' }),
  });
  assert.equal(patchResumeActive.status, 422);
  const patchResumeBody = (await patchResumeActive.json()) as Json;
  assert.equal(patchResumeBody.error, 'unresolved_migration_review');
  assert.equal(patchResumeBody.blockers[0].scope, 'trigger');
  assert.equal(flowRec.status, 'inactive', 'blocked resume must not activate the flow');
  // Reset back to draft for subsequent publish test
  flowRec.status = 'draft';
  flowRec.active_version_id = null;

  // 8. POST /v1/config/plan surfaces blocking diagnostic (422) AND POST /v1/config/apply refuses to activate (422)
  const blockedEnvelope = buildFlowsConfigEnvelope({ flows: [blockedDef] });
  const planBlocked = await app.request('/v1/config/plan', {
    method: 'POST',
    headers: bearer('admin'),
    body: JSON.stringify({ config: blockedEnvelope }),
  });
  assert.equal(planBlocked.status, 422);
  const planBlockedBody = (await planBlocked.json()) as Json;
  assert.equal(planBlockedBody.ok, false);
  assert.equal(planBlockedBody.code, 'VALIDATION_ERROR');
  assert.equal(planBlockedBody.error, 'unresolved_migration_review');
  assert.equal(planBlockedBody.blockers[0].nodeId, 'on_order_risk');
  assert.equal(planBlockedBody.blockers[0].scope, 'trigger');

  const exportRes = await app.request('/v1/config/export', { headers: bearer('admin') });
  assert.equal(exportRes.status, 200);
  const exported = (await exportRes.json()) as Json;
  const currentRevision = `cfg_${String(exported.content_sha256).slice(0, 16)}`;

  const applyBlocked = await app.request('/v1/config/apply', {
    method: 'POST',
    headers: bearer('admin'),
    body: JSON.stringify({ config: blockedEnvelope, dry_run: false, expected_revision: currentRevision }),
  });
  assert.equal(applyBlocked.status, 422);
  const applyBlockedBody = (await applyBlocked.json()) as Json;
  assert.equal(applyBlockedBody.ok, false);
  assert.equal(applyBlockedBody.code, 'VALIDATION_ERROR');
  assert.equal(applyBlockedBody.error, 'unresolved_migration_review');
  assert.equal(flowsBySlug.get(slug)!.status, 'draft', 'config/apply must not activate a blocked flow');

  // 9. After explicitly removing manualReviewRequired, publish succeeds (200) and config plan/apply succeed (200)
  const { manualReviewRequired: _resolved, ...resolvedTrigger } = blockedDef.trigger;
  const resolvedDef = { ...blockedDef, trigger: resolvedTrigger };
  assert.equal(findUnresolvedMigrationBlockers(resolvedDef).blockers.length, 0);

  const ver2Res = await app.request(`/v1/flows/${slug}/versions`, {
    method: 'POST',
    headers: bearer('editor'),
    body: JSON.stringify({ definition: resolvedDef }),
  });
  assert.equal(ver2Res.status, 201, await ver2Res.clone().text());
  const ver2 = (await ver2Res.json()) as Json;

  const pubOk = await app.request(`/v1/flows/${slug}/publish`, {
    method: 'POST',
    headers: bearer('admin'),
    body: JSON.stringify({ flow_version_id: ver2.id }),
  });
  assert.equal(pubOk.status, 200, await pubOk.clone().text());
  assert.equal(((await pubOk.json()) as Json).ok, true);
  assert.equal(flowsBySlug.get(slug)!.status, 'active');

  const resolvedEnvelope = buildFlowsConfigEnvelope({ flows: [resolvedDef] });
  const planOk = await app.request('/v1/config/plan', {
    method: 'POST',
    headers: bearer('admin'),
    body: JSON.stringify({ config: resolvedEnvelope }),
  });
  assert.equal(planOk.status, 200, await planOk.clone().text());
  assert.equal(((await planOk.json()) as Json).ok, true);
});

test('n8n node manualReviewRequired (top-level, config, for_each.body.nodes, embedded subflow, and external subflow) allows draft save and simulate but blocks activation with 422 until resolved', async () => {
  const { mockPool, flowsBySlug } = createMigrationBlockerMockPool();

  const app = createApp({
    pool: mockPool,
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId: 'org_n8n_p0', actorId: 'adm_1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      editor: { orgId: 'org_n8n_p0', actorId: 'ed_1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'internal-secret-n8n-p0-00000001',
    workflowStarter: {
      async startWorkflow() {
        throw new Error('unused');
      },
    },
  });

  const slug = 'n8n-review-blockers';
  const n8nBlockedDef = {
    schema: SCHEMA,
    slug,
    title: 'Imported n8n Workflow With Manual Review Markers',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'map_unknown_field',
        type: 'noop',
        title: 'Map Order Payload',
        config: {
          manualReviewRequired: true,
          manualReviewReasons: ['N8N_UNKNOWN_OUTPUT_FIELD'],
        },
      },
      {
        id: 'dropped_param_step',
        type: 'noop',
        title: 'Filtered Sync',
        manualReviewRequired: true,
        manualReviewReason: 'N8N_PARAMETER_DROPPED: unsupported filter parameter was dropped.',
      },
      {
        id: 'loop_lines',
        type: 'for_each',
        items: { $expr: 'trigger.items' },
        maxIterations: 20,
        body: {
          nodes: [
            {
              id: 'loop_cardinality_review',
              type: 'noop',
              title: 'Line Item Enrichment',
              config: {
                manualReviewRequired: true,
                manualReviewReasons: ['N8N_COLLECTION_CARDINALITY_MISMATCH'],
              },
            },
          ],
          edges: [],
        },
      },
      {
        id: 'embedded_review_subflow',
        type: 'subflow',
        definition: {
          schema: SCHEMA,
          slug: 'embedded-review-child',
          title: 'Embedded Review Child',
          tenant: { connectProfileSlug: 'default' },
          trigger: {
            id: 'sub_trigger',
            type: 'subflow',
            manualReviewRequired: true,
            manualReviewReasons: ['N8N_TRIGGER_APPROXIMATION'],
          },
          nodes: [
            {
              id: 'sub_review_node',
              type: 'noop',
              title: 'Subflow Field Check',
              config: {
                manualReviewRequired: true,
                manualReviewReasons: ['N8N_UNKNOWN_OUTPUT_FIELD'],
              },
            },
          ],
          edges: [{ from: 'sub_trigger', port: 'out', to: 'sub_review_node' }],
        },
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'map_unknown_field' },
      { from: 'map_unknown_field', port: 'out', to: 'dropped_param_step' },
      { from: 'dropped_param_step', port: 'out', to: 'loop_lines' },
      { from: 'loop_lines', port: 'after_loop', to: 'embedded_review_subflow' },
    ],
  };

  // Verify external subflow review blockers are also detected by helper
  const externalCheck = findUnresolvedMigrationBlockers(
    {
      schema: SCHEMA,
      slug: 'parent-clean',
      title: 'Parent Clean',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'done' }],
    },
    {
      'child-review:ver_1': {
        trigger: { id: 'ext_trig', type: 'subflow', manualReviewRequired: true },
        nodes: [{ id: 'ext_node', type: 'noop', config: { manualReviewRequired: true, manualReviewReasons: ['N8N_PARAMETER_DROPPED'] } }],
      },
    },
  );
  assert.deepEqual(externalCheck.nodeIds, ['ext_trig', 'ext_node']);
  assert.equal(externalCheck.blockers[0]!.scope, 'trigger');
  assert.equal(externalCheck.blockers[1]!.scope, 'node');

  // 1. Draft save (POST /v1/flows + POST /v1/flows/:slug/versions) succeeds (201)
  assert.equal(
    (await app.request('/v1/flows', {
      method: 'POST',
      headers: bearer('editor'),
      body: JSON.stringify({ slug, title: n8nBlockedDef.title }),
    })).status,
    201,
  );
  const saveRes = await app.request(`/v1/flows/${slug}/versions`, {
    method: 'POST',
    headers: bearer('editor'),
    body: JSON.stringify({ definition: n8nBlockedDef }),
  });
  assert.equal(saveRes.status, 201, await saveRes.clone().text());
  const savedVersion = (await saveRes.json()) as Json;

  // 2. Simulation succeeds (200)
  const simRes = await app.request(`/v1/flows/${slug}/simulate`, {
    method: 'POST',
    headers: bearer('editor'),
    body: JSON.stringify({
      flow_version_id: savedVersion.id,
      triggerPayload: { items: [{ sku: 'SKU-1' }] },
    }),
  });
  assert.equal(simRes.status, 200, await simRes.clone().text());
  const simBody = (await simRes.json()) as Json;
  assert.equal(simBody.ok, true);

  // 3. Publish returns HTTP 422 with structured blocker details across top-level, for_each, and embedded subflow
  const pubBlocked = await app.request(`/v1/flows/${slug}/publish`, {
    method: 'POST',
    headers: bearer('admin'),
    body: JSON.stringify({ flow_version_id: savedVersion.id }),
  });
  assert.equal(pubBlocked.status, 422);
  const pubBody = (await pubBlocked.json()) as Json;
  assert.equal(pubBody.ok, false);
  assert.equal(pubBody.error, 'unresolved_migration_review');
  assert.deepEqual(pubBody.node_ids, [
    'map_unknown_field',
    'dropped_param_step',
    'loop_cardinality_review',
    'sub_trigger',
    'sub_review_node',
  ]);
  assert.equal(pubBody.blockers.length, 5);
  assert.deepEqual(
    pubBody.blockers.map((b: Json) => ({ nodeId: b.nodeId, scope: b.scope, kind: b.kind })),
    [
      { nodeId: 'map_unknown_field', scope: 'node', kind: 'manual_review' },
      { nodeId: 'dropped_param_step', scope: 'node', kind: 'manual_review' },
      { nodeId: 'loop_cardinality_review', scope: 'node', kind: 'manual_review' },
      { nodeId: 'sub_trigger', scope: 'trigger', kind: 'manual_review' },
      { nodeId: 'sub_review_node', scope: 'node', kind: 'manual_review' },
    ],
  );
  assert.deepEqual(pubBody.blockers[0].reasons, ['N8N_UNKNOWN_OUTPUT_FIELD']);
  assert.deepEqual(pubBody.blockers[2].reasons, ['N8N_COLLECTION_CARDINALITY_MISMATCH']);
  assert.deepEqual(pubBody.blockers[3].reasons, ['N8N_TRIGGER_APPROXIMATION']);
  assert.deepEqual(pubBody.blockers[4].reasons, ['N8N_UNKNOWN_OUTPUT_FIELD']);

  // 4. PATCH status: 'active' and /v1/config/apply also refuse with 422
  const patchBlocked = await app.request(`/v1/flows/${slug}`, {
    method: 'PATCH',
    headers: bearer('editor'),
    body: JSON.stringify({ status: 'active' }),
  });
  assert.equal(patchBlocked.status, 422);
  assert.equal(((await patchBlocked.json()) as Json).error, 'unresolved_migration_review');

  const n8nEnvelope = buildFlowsConfigEnvelope({ flows: [n8nBlockedDef] });
  const exportRes = await app.request('/v1/config/export', { headers: bearer('admin') });
  const exported = (await exportRes.json()) as Json;
  const currentRevision = `cfg_${String(exported.content_sha256).slice(0, 16)}`;

  const applyBlocked = await app.request('/v1/config/apply', {
    method: 'POST',
    headers: bearer('admin'),
    body: JSON.stringify({ config: n8nEnvelope, dry_run: false, expected_revision: currentRevision }),
  });
  assert.equal(applyBlocked.status, 422);
  const applyBody = (await applyBlocked.json()) as Json;
  assert.equal(applyBody.error, 'unresolved_migration_review');
  assert.equal(applyBody.blockers.length, 5);

  // 5. Mixed placeholders + manualReviewRequired preserves backward-compatible 'unresolved_migration_placeholders' error while reporting all blockers
  const mixedDef = {
    ...n8nBlockedDef,
    nodes: [
      ...n8nBlockedDef.nodes,
      { id: 'unmapped_placeholder', type: 'noop', title: 'Unmapped', config: { migrationPlaceholder: true } },
    ],
    edges: [
      ...n8nBlockedDef.edges,
      { from: 'embedded_review_subflow', port: 'out', to: 'unmapped_placeholder' },
    ],
  };
  const mixedPlan = await app.request('/v1/config/plan', {
    method: 'POST',
    headers: bearer('admin'),
    body: JSON.stringify({ config: buildFlowsConfigEnvelope({ flows: [mixedDef] }) }),
  });
  assert.equal(mixedPlan.status, 422);
  const mixedPlanBody = (await mixedPlan.json()) as Json;
  assert.equal(mixedPlanBody.error, 'unresolved_migration_placeholders');
  assert.equal(mixedPlanBody.blockers.length, 6);
  assert.ok(mixedPlanBody.blockers.some((b: Json) => b.kind === 'migration_placeholder' && b.nodeId === 'unmapped_placeholder'));
  assert.ok(mixedPlanBody.blockers.some((b: Json) => b.kind === 'manual_review' && b.nodeId === 'map_unknown_field'));

  // 6. After resolving all manualReviewRequired markers (both deletion and explicit false), publish succeeds (200)
  const resolvedDef = {
    ...n8nBlockedDef,
    nodes: [
      { id: 'map_unknown_field', type: 'noop', title: 'Map Order Payload', config: { manualReviewRequired: false } },
      { id: 'dropped_param_step', type: 'noop', title: 'Filtered Sync' },
      {
        id: 'loop_lines',
        type: 'for_each',
        items: { $expr: 'trigger.items' },
        maxIterations: 20,
        body: {
          nodes: [{ id: 'loop_cardinality_review', type: 'noop', title: 'Line Item Enrichment' }],
          edges: [],
        },
      },
      {
        id: 'embedded_review_subflow',
        type: 'subflow',
        definition: {
          schema: SCHEMA,
          slug: 'embedded-review-child',
          title: 'Embedded Review Child',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'sub_trigger', type: 'subflow', manualReviewRequired: false },
          nodes: [{ id: 'sub_review_node', type: 'noop', title: 'Subflow Field Check' }],
          edges: [{ from: 'sub_trigger', port: 'out', to: 'sub_review_node' }],
        },
      },
    ],
  };
  const resolvedSave = await app.request(`/v1/flows/${slug}/versions`, {
    method: 'POST',
    headers: bearer('editor'),
    body: JSON.stringify({ definition: resolvedDef }),
  });
  assert.equal(resolvedSave.status, 201, await resolvedSave.clone().text());
  const resolvedVer = (await resolvedSave.json()) as Json;

  const pubOk = await app.request(`/v1/flows/${slug}/publish`, {
    method: 'POST',
    headers: bearer('admin'),
    body: JSON.stringify({ flow_version_id: resolvedVer.id }),
  });
  assert.equal(pubOk.status, 200, await pubOk.clone().text());
  assert.equal(((await pubOk.json()) as Json).ok, true);
  assert.equal(flowsBySlug.get(slug)!.status, 'active');
});

test('GET /v1/connect/tools propagates demoMode and runtimeMode intact through HttpWorkflowStarter, discovery cache, refresh, and env fallback without fabricating live mode', async () => {
  const makeTools = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, idx) => ({
      name: `${prefix}_tool_${idx + 1}`,
      title: `${prefix} Tool ${idx + 1}`,
      inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      schemaHash: `sha256:${String(idx + 1).padStart(64, '0')}`,
    }));

  const demo60Tools = makeTools('commerce_demo', 60);
  const live26ShopifyTools = makeTools('shopify', 26);

  const callsByProfile = new Map<string, number>();
  const responsesByProfile = new Map<string, Record<string, unknown>>([
    [
      'demo-explicit',
      {
        ok: true,
        liveAvailable: true,
        profile: 'demo-explicit',
        tools: demo60Tools,
        skippedCount: 0,
        truncated: false,
        demoMode: true,
        runtimeMode: 'demo',
      },
    ],
    [
      'demo-meta',
      {
        ok: true,
        liveAvailable: true,
        profile: 'demo-meta',
        tools: demo60Tools,
        skippedCount: 0,
        truncated: false,
        _meta: { mode: 'demo', simulated: true },
      },
    ],
    [
      'demo-snake',
      {
        ok: true,
        liveAvailable: true,
        profile: 'demo-snake',
        tools: demo60Tools,
        skippedCount: 0,
        truncated: false,
        demo_mode: true,
        runtime_mode: 'demo',
      },
    ],
    [
      'shopify-live',
      {
        ok: true,
        liveAvailable: true,
        profile: 'shopify-live',
        tools: live26ShopifyTools,
        skippedCount: 0,
        truncated: false,
        demoMode: false,
        runtimeMode: 'live',
      },
    ],
    [
      'shopify-live-meta',
      {
        ok: true,
        liveAvailable: true,
        profile: 'shopify-live-meta',
        tools: live26ShopifyTools,
        skippedCount: 0,
        truncated: false,
        _meta: { mode: 'live' },
      },
    ],
    [
      'unattested-demo-false',
      {
        ok: true,
        liveAvailable: true,
        profile: 'unattested-demo-false',
        tools: live26ShopifyTools,
        skippedCount: 0,
        truncated: false,
        demoMode: false,
      },
    ],
    [
      'unattested-blank-mode',
      {
        ok: true,
        liveAvailable: true,
        profile: 'unattested-blank-mode',
        tools: live26ShopifyTools,
        skippedCount: 0,
        truncated: false,
        demoMode: false,
        runtimeMode: '   ',
      },
    ],
    [
      'unattested-overrides-env',
      {
        ok: true,
        liveAvailable: true,
        profile: 'unattested-overrides-env',
        tools: live26ShopifyTools,
        skippedCount: 0,
        truncated: false,
        demoMode: false,
      },
    ],
    [
      'omitted-mode',
      {
        ok: true,
        liveAvailable: true,
        profile: 'omitted-mode',
        tools: live26ShopifyTools,
        skippedCount: 0,
        truncated: false,
      },
    ],
    [
      'omitted-mode-env-demo',
      {
        ok: true,
        liveAvailable: true,
        profile: 'omitted-mode-env-demo',
        tools: demo60Tools,
        skippedCount: 0,
        truncated: false,
      },
    ],
    [
      'omitted-mode-env-mode',
      {
        ok: true,
        liveAvailable: true,
        profile: 'omitted-mode-env-mode',
        tools: demo60Tools,
        skippedCount: 0,
        truncated: false,
      },
    ],
    [
      'live-overrides-env',
      {
        ok: true,
        liveAvailable: true,
        profile: 'live-overrides-env',
        tools: live26ShopifyTools,
        skippedCount: 0,
        truncated: false,
        demoMode: false,
        runtimeMode: 'live',
      },
    ],
  ]);

  const starter = new HttpWorkflowStarter({
    url: 'http://bridge.example.test:7234',
    authSecret: 'bridge-secret-p0-4-test-000001',
    fetch: async (_input, init) => {
      const reqBody = JSON.parse(String(init?.body ?? '{}')) as { connectProfileSlug?: string };
      const profile = reqBody.connectProfileSlug ?? '';
      callsByProfile.set(profile, (callsByProfile.get(profile) ?? 0) + 1);
      const payload = responsesByProfile.get(profile);
      assert.ok(payload, `unexpected profile requested: ${profile}`);
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  const app = createApp({
    pool: { connect: async () => { throw new Error('unused'); } } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_p0_4', actorId: 'ed_1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'internal-secret-p0-4-0000000001',
    workflowStarter: starter,
  });

  const prevDemoMode = process.env.COMMERCE_MCP_DEMO_MODE;
  const prevMode = process.env.COMMERCE_MCP_MODE;
  delete process.env.COMMERCE_MCP_DEMO_MODE;
  delete process.env.COMMERCE_MCP_MODE;

  try {
    // 1. Bridge returning 60 tools with explicit { demoMode: true, runtimeMode: 'demo' } -> first fetch AND cached fetch
    const demoFirstRes = await app.request('/v1/connect/tools?profile=demo-explicit', { headers: bearer('editor') });
    assert.equal(demoFirstRes.status, 200);
    const demoFirst = (await demoFirstRes.json()) as Json;
    assert.equal(demoFirst.ok, true);
    assert.equal(demoFirst.liveAvailable, true);
    assert.equal(demoFirst.tools.length, 60);
    assert.equal(demoFirst.demoMode, true);
    assert.equal(demoFirst.runtimeMode, 'demo');
    assert.equal(callsByProfile.get('demo-explicit'), 1);

    const demoCachedRes = await app.request('/v1/connect/tools?profile=demo-explicit', { headers: bearer('editor') });
    assert.equal(demoCachedRes.status, 200);
    const demoCached = (await demoCachedRes.json()) as Json;
    assert.equal(demoCached.tools.length, 60);
    assert.equal(demoCached.demoMode, true);
    assert.equal(demoCached.runtimeMode, 'demo');
    assert.equal(callsByProfile.get('demo-explicit'), 1, 'second request must be served from discovery snapshot cache');

    // 2. Bridge returning 60 tools with _meta: { mode: 'demo', simulated: true } -> first fetch AND cached fetch
    const metaFirstRes = await app.request('/v1/connect/tools?profile=demo-meta', { headers: bearer('editor') });
    assert.equal(metaFirstRes.status, 200);
    const metaFirst = (await metaFirstRes.json()) as Json;
    assert.equal(metaFirst.tools.length, 60);
    assert.equal(metaFirst.demoMode, true);
    assert.equal(metaFirst.runtimeMode, 'demo');
    assert.equal(callsByProfile.get('demo-meta'), 1);

    const metaCachedRes = await app.request('/v1/connect/tools?profile=demo-meta', { headers: bearer('editor') });
    assert.equal(metaCachedRes.status, 200);
    const metaCached = (await metaCachedRes.json()) as Json;
    assert.equal(metaCached.tools.length, 60);
    assert.equal(metaCached.demoMode, true);
    assert.equal(metaCached.runtimeMode, 'demo');
    assert.equal(callsByProfile.get('demo-meta'), 1);

    // 3. Snake-case demo_mode / runtime_mode markers propagate identically
    const snakeRes = await app.request('/v1/connect/tools?profile=demo-snake', { headers: bearer('editor') });
    assert.equal(snakeRes.status, 200);
    const snakeBody = (await snakeRes.json()) as Json;
    assert.equal(snakeBody.demoMode, true);
    assert.equal(snakeBody.runtimeMode, 'demo');

    // 4. Bridge returning 26 Shopify tools with explicit { demoMode: false, runtimeMode: 'live' } or _meta.mode: 'live' -> first fetch AND cached fetch
    const liveFirstRes = await app.request('/v1/connect/tools?profile=shopify-live', { headers: bearer('editor') });
    assert.equal(liveFirstRes.status, 200);
    const liveFirst = (await liveFirstRes.json()) as Json;
    assert.equal(liveFirst.ok, true);
    assert.equal(liveFirst.liveAvailable, true);
    assert.equal(liveFirst.tools.length, 26);
    assert.equal(liveFirst.demoMode, false);
    assert.equal(liveFirst.runtimeMode, 'live');
    assert.equal(callsByProfile.get('shopify-live'), 1);

    const liveCachedRes = await app.request('/v1/connect/tools?profile=shopify-live', { headers: bearer('editor') });
    assert.equal(liveCachedRes.status, 200);
    const liveCached = (await liveCachedRes.json()) as Json;
    assert.equal(liveCached.tools.length, 26);
    assert.equal(liveCached.demoMode, false);
    assert.equal(liveCached.runtimeMode, 'live');
    assert.equal(callsByProfile.get('shopify-live'), 1);

    const liveMetaFirstRes = await app.request('/v1/connect/tools?profile=shopify-live-meta', { headers: bearer('editor') });
    assert.equal(liveMetaFirstRes.status, 200);
    const liveMetaFirst = (await liveMetaFirstRes.json()) as Json;
    assert.equal(liveMetaFirst.tools.length, 26);
    assert.equal(liveMetaFirst.demoMode, false);
    assert.equal(liveMetaFirst.runtimeMode, 'live');
    assert.equal(callsByProfile.get('shopify-live-meta'), 1);

    const liveMetaCachedRes = await app.request('/v1/connect/tools?profile=shopify-live-meta', { headers: bearer('editor') });
    assert.equal(liveMetaCachedRes.status, 200);
    const liveMetaCached = (await liveMetaCachedRes.json()) as Json;
    assert.equal(liveMetaCached.demoMode, false);
    assert.equal(liveMetaCached.runtimeMode, 'live');
    assert.equal(callsByProfile.get('shopify-live-meta'), 1);

    // 4b. Bridge returning { demoMode: false } WITHOUT explicit runtimeMode / _meta.mode preserves demoMode: false and runtimeMode === undefined (never fabricates 'live')
    const unattestedFirstRes = await app.request('/v1/connect/tools?profile=unattested-demo-false', { headers: bearer('editor') });
    assert.equal(unattestedFirstRes.status, 200);
    const unattestedFirst = (await unattestedFirstRes.json()) as Json;
    assert.equal(unattestedFirst.ok, true);
    assert.equal(unattestedFirst.liveAvailable, true);
    assert.equal(unattestedFirst.tools.length, 26);
    assert.equal(unattestedFirst.demoMode, false);
    assert.equal('runtimeMode' in unattestedFirst, false);
    assert.equal(unattestedFirst.runtimeMode, undefined);
    assert.equal(callsByProfile.get('unattested-demo-false'), 1);

    const unattestedCachedRes = await app.request('/v1/connect/tools?profile=unattested-demo-false', { headers: bearer('editor') });
    assert.equal(unattestedCachedRes.status, 200);
    const unattestedCached = (await unattestedCachedRes.json()) as Json;
    assert.equal(unattestedCached.demoMode, false);
    assert.equal('runtimeMode' in unattestedCached, false);
    assert.equal(unattestedCached.runtimeMode, undefined);
    assert.equal(callsByProfile.get('unattested-demo-false'), 1);

    const blankModeRes = await app.request('/v1/connect/tools?profile=unattested-blank-mode', { headers: bearer('editor') });
    assert.equal(blankModeRes.status, 200);
    const blankMode = (await blankModeRes.json()) as Json;
    assert.equal(blankMode.demoMode, false);
    assert.equal('runtimeMode' in blankMode, false);
    assert.equal(blankMode.runtimeMode, undefined);

    // Refreshing an unattested { demoMode: false } profile to explicit { demoMode: false, runtimeMode: 'live' } updates cache fingerprint and cached reads
    responsesByProfile.set('unattested-demo-false', {
      ok: true,
      liveAvailable: true,
      profile: 'unattested-demo-false',
      tools: live26ShopifyTools,
      skippedCount: 0,
      truncated: false,
      demoMode: false,
      runtimeMode: 'live',
    });
    const unattestedRefreshed = (await (await app.request('/v1/connect/tools?profile=unattested-demo-false&refresh=1', { headers: bearer('editor') })).json()) as Json;
    assert.equal(unattestedRefreshed.demoMode, false);
    assert.equal(unattestedRefreshed.runtimeMode, 'live');
    const unattestedPostRefreshCached = (await (await app.request('/v1/connect/tools?profile=unattested-demo-false', { headers: bearer('editor') })).json()) as Json;
    assert.equal(unattestedPostRefreshCached.demoMode, false);
    assert.equal(unattestedPostRefreshCached.runtimeMode, 'live');
    assert.equal(callsByProfile.get('unattested-demo-false'), 2);

    // 5. Refreshing a profile from demo -> live updates both refresh response and subsequent cached reads
    responsesByProfile.set('demo-explicit', {
      ok: true,
      liveAvailable: true,
      profile: 'demo-explicit',
      tools: live26ShopifyTools,
      skippedCount: 0,
      truncated: false,
      demoMode: false,
      runtimeMode: 'live',
    });
    const refreshedRes = await app.request('/v1/connect/tools?profile=demo-explicit&refresh=1', { headers: bearer('editor') });
    assert.equal(refreshedRes.status, 200);
    const refreshed = (await refreshedRes.json()) as Json;
    assert.equal(refreshed.tools.length, 26);
    assert.equal(refreshed.demoMode, false);
    assert.equal(refreshed.runtimeMode, 'live');
    assert.equal(callsByProfile.get('demo-explicit'), 2);

    const postRefreshCachedRes = await app.request('/v1/connect/tools?profile=demo-explicit', { headers: bearer('editor') });
    assert.equal(postRefreshCachedRes.status, 200);
    const postRefreshCached = (await postRefreshCachedRes.json()) as Json;
    assert.equal(postRefreshCached.demoMode, false);
    assert.equal(postRefreshCached.runtimeMode, 'live');
    assert.equal(callsByProfile.get('demo-explicit'), 2);

    // 6. Bridge omitting mode markers with no API env demo flags leaves demoMode/runtimeMode omitted
    const omittedRes = await app.request('/v1/connect/tools?profile=omitted-mode', { headers: bearer('editor') });
    assert.equal(omittedRes.status, 200);
    const omitted = (await omittedRes.json()) as Json;
    assert.equal('demoMode' in omitted, false);
    assert.equal('runtimeMode' in omitted, false);

    // 7. API env fallback applies ONLY when bridge omits mode markers, never overriding explicit bridge demoMode: false
    process.env.COMMERCE_MCP_DEMO_MODE = '1';
    const envDemoFirst = (await (await app.request('/v1/connect/tools?profile=omitted-mode-env-demo', { headers: bearer('editor') })).json()) as Json;
    assert.equal(envDemoFirst.demoMode, true);
    assert.equal(envDemoFirst.runtimeMode, 'demo');
    const envDemoCached = (await (await app.request('/v1/connect/tools?profile=omitted-mode-env-demo', { headers: bearer('editor') })).json()) as Json;
    assert.equal(envDemoCached.demoMode, true);
    assert.equal(envDemoCached.runtimeMode, 'demo');
    assert.equal(callsByProfile.get('omitted-mode-env-demo'), 1);

    const liveNotOverridden = (await (await app.request('/v1/connect/tools?profile=live-overrides-env', { headers: bearer('editor') })).json()) as Json;
    assert.equal(liveNotOverridden.demoMode, false);
    assert.equal(liveNotOverridden.runtimeMode, 'live');

    const unattestedNotOverridden = (await (await app.request('/v1/connect/tools?profile=unattested-overrides-env', { headers: bearer('editor') })).json()) as Json;
    assert.equal(unattestedNotOverridden.demoMode, false);
    assert.equal('runtimeMode' in unattestedNotOverridden, false);
    assert.equal(unattestedNotOverridden.runtimeMode, undefined);

    delete process.env.COMMERCE_MCP_DEMO_MODE;
    process.env.COMMERCE_MCP_MODE = 'demo';
    const envModeDemo = (await (await app.request('/v1/connect/tools?profile=omitted-mode-env-mode', { headers: bearer('editor') })).json()) as Json;
    assert.equal(envModeDemo.demoMode, true);
    assert.equal(envModeDemo.runtimeMode, 'demo');

    // 8. Direct WorkflowStarter returning { demoMode: false, runtimeMode: '   ' } also normalizes to runtimeMode === undefined in snapshot formatting
    delete process.env.COMMERCE_MCP_MODE;
    const directStarterApp = createApp({
      pool: { connect: async () => { throw new Error('unused'); } } as unknown as Pool,
      authResolver: createStaticTokenAuthResolver({
        editor: { orgId: 'org_direct_mode', actorId: 'ed_1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
      }),
      ingressResolver: () => null,
      internalAuthSecret: 'internal-secret-direct-mode-0001',
      workflowStarter: {
        async startWorkflow() {
          throw new Error('unused');
        },
        async listConnectTools() {
          return {
            liveAvailable: true,
            tools: live26ShopifyTools,
            skippedCount: 0,
            truncated: false,
            demoMode: false,
            runtimeMode: '   ',
          };
        },
      },
    });
    const directRes = (await (await directStarterApp.request('/v1/connect/tools?profile=direct-unattested', { headers: bearer('editor') })).json()) as Json;
    assert.equal(directRes.demoMode, false);
    assert.equal('runtimeMode' in directRes, false);
    assert.equal(directRes.runtimeMode, undefined);
  } finally {
    if (prevDemoMode === undefined) delete process.env.COMMERCE_MCP_DEMO_MODE;
    else process.env.COMMERCE_MCP_DEMO_MODE = prevDemoMode;
    if (prevMode === undefined) delete process.env.COMMERCE_MCP_MODE;
    else process.env.COMMERCE_MCP_MODE = prevMode;
  }
});
