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
  findUnresolvedMigrationPlaceholders,
  listRemoteVendorWebhooks,
  normalizeShopifyEventPayload,
  parseConnectBindingInput,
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

  // Reproduces Astra 6.3 v2 VIP order repro: Shopify Flow generated JS code parser + branch -> VIP vs Standard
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
