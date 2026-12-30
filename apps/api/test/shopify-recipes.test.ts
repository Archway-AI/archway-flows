import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { applyControlPlaneSchema, createPool, withOrgTx } from '@archwayai/flows-db';
import { canonicalizeJson, sha256Hex } from '@archwayai/flows-config';
import { SHOPIFY_RECIPE_CATALOG, getShopifyRecipe, createEstateExtensionRegistry } from '@archwayai/flows-extensions';
import { createApp, createStaticTokenAuthResolver, TenantRateLimiter } from '../dist/index.js';

const bridgeSecret = 'shopify-flows-bridge-secret-material-0001';
const workflowStarter = { async startWorkflow() { throw new Error('recipes must not start workflows'); } };
const unreachablePool = {
  query: async () => { throw new Error('database must not be reached'); },
  connect: async () => { throw new Error('database must not be reached'); },
} as unknown as Pool;

type App = ReturnType<typeof createApp>;

interface SignedOptions {
  readonly method?: 'GET' | 'POST';
  readonly path?: string;
  readonly shopDomain?: string;
  readonly shopId?: string;
  readonly timestamp?: number;
  readonly nonce?: string;
  readonly body?: string;
  readonly signedBody?: string;
  readonly signedPath?: string;
  readonly signedMethod?: string;
  readonly secret?: string;
}

function signedHeaders(options: SignedOptions): Record<string, string> {
  const method = options.method ?? 'GET';
  const shopDomain = options.shopDomain ?? 'acme.myshopify.com';
  const shopId = options.shopId ?? '548380009';
  const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
  const nonce = options.nonce ?? randomBytes(16).toString('hex');
  const signedBody = options.signedBody ?? options.body ?? '';
  const hmac = createHmac('sha256', options.secret ?? bridgeSecret)
    .update(['shopify-flows-bridge-v1', options.signedMethod ?? method, options.signedPath ?? options.path ?? '/v1/recipes/shopify', shopDomain, shopId, timestamp, nonce, signedBody].join('\n'))
    .digest('hex');
  return {
    'x-archway-shop': shopDomain,
    'x-archway-shop-id': shopId,
    'x-archway-timestamp': timestamp,
    'x-archway-nonce': nonce,
    'x-archway-signature': `v2=${hmac}`,
    ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
  };
}

async function signedRequest(app: App, options: SignedOptions, headersOverride?: Record<string, string>) {
  const method = options.method ?? 'GET';
  const path = options.path ?? '/v1/recipes/shopify';
  const headers = headersOverride ?? signedHeaders(options);
  const res = await app.request(path, { method, headers, ...(method === 'POST' ? { body: options.body ?? '' } : {}) });
  return { status: res.status, headers: res.headers, body: (await res.json()) as any, sent: headers };
}

const installPath = (slug: string) => `/v1/recipes/shopify/${slug}/install`;
const shopBody = (extra: Record<string, unknown> = {}, shopDomain = 'acme.myshopify.com', shopId = '548380009') =>
  JSON.stringify({ shopDomain, shopId, ...extra });
const derivedOrg = (shopId: string) => `org_shopify_${sha256Hex(shopId).slice(0, 16)}`;

test('Shopify recipe routes fail closed on auth, bridge configuration, roles and body size before touching the database', async () => {
  const tokens = { editor: `tok_ed_${randomUUID()}`, viewer: `tok_vw_${randomUUID()}`, readOnlyEditor: `tok_roe_${randomUUID()}` };
  const common = {
    pool: unreachablePool,
    internalAuthSecret: 'internal_test_secret_shopify_recipes_unit',
    ingressResolver: async () => null,
    workflowStarter,
    authResolver: createStaticTokenAuthResolver({
      [tokens.editor]: { orgId: 'org_recipes_unit', actorId: 'editor', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
      [tokens.viewer]: { orgId: 'org_recipes_unit', actorId: 'viewer', orgRole: 'viewer', scopes: ['flows:read'] },
      [tokens.readOnlyEditor]: { orgId: 'org_recipes_unit', actorId: 'roe', orgRole: 'editor', scopes: ['flows:read'] },
    }),
  };
  const unconfigured = createApp(common);
  const configured = createApp({ ...common, shopifyBridgeSecret: bridgeSecret });
  const slug = 'shopify-high-value-order-hold';

  assert.equal((await configured.request('/v1/recipes/shopify')).status, 401);
  assert.equal((await configured.request(installPath(slug), { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await configured.request('/v1/recipes/shopify', { headers: { authorization: 'Bearer nope' } })).status, 401);
  assert.equal((await configured.request('/v1/recipes/shopify', { method: 'DELETE', headers: signedHeaders({}) })).status, 401);
  assert.equal((await configured.request('/v1/flows', { headers: signedHeaders({}) })).status, 401);

  const unconfiguredGet = await signedRequest(unconfigured, {});
  assert.equal(unconfiguredGet.status, 503);
  assert.equal(unconfiguredGet.body.error, 'shopify_bridge_unconfigured');
  const unconfiguredPost = await signedRequest(unconfigured, { method: 'POST', path: installPath(slug), body: shopBody() });
  assert.equal(unconfiguredPost.status, 503);
  assert.equal(unconfiguredPost.body.error, 'shopify_bridge_unconfigured');

  const nowSec = Math.floor(Date.now() / 1000);
  const rejected: Array<[string, SignedOptions, Record<string, string>?]> = [
    ['wrong secret', { secret: 'another-bridge-secret-material-000000001' }],
    ['expired', { timestamp: nowSec - 301 }],
    ['future', { timestamp: nowSec + 301 }],
    ['signed as POST', { signedMethod: 'POST' }],
    ['signed for install path', { signedPath: installPath(slug) }],
    ['bad shop domain', { shopDomain: 'acme.example.com' }],
    ['bad shop id', { shopId: 'shop-1' }],
    ['short nonce', { nonce: 'abc' }],
    ['tampered post body', { method: 'POST', path: installPath(slug), body: shopBody({ enabledModules: [] }), signedBody: shopBody() }],
    ['tampered shop domain', { method: 'POST', path: installPath(slug), body: shopBody() }, { ...signedHeaders({ method: 'POST', path: installPath(slug), body: shopBody() }), 'x-archway-shop': 'other.myshopify.com' }],
    ['tampered shop id', { method: 'POST', path: installPath(slug), body: shopBody() }, { ...signedHeaders({ method: 'POST', path: installPath(slug), body: shopBody() }), 'x-archway-shop-id': '548380010' }],
    ['wrong prefix', {}, (() => { const h = signedHeaders({}); return { ...h, 'x-archway-signature': h['x-archway-signature']!.replace('v2=', 'v1=') }; })()],
    ['missing headers', {}, { 'x-archway-signature': `v2=${'0'.repeat(64)}` }],
  ];
  for (const [label, options, headers] of rejected) {
    const res = await signedRequest(configured, options, headers);
    assert.equal(res.status, 401, label);
    assert.equal(res.body.error, 'unauthorized', label);
  }

  const bearerPost = (token: string) => configured.request(installPath(slug), {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal((await bearerPost(tokens.viewer)).status, 403);
  assert.equal((await bearerPost(tokens.readOnlyEditor)).status, 403);

  const oversized = await configured.request(installPath(slug), {
    method: 'POST',
    headers: { authorization: `Bearer ${tokens.editor}`, 'content-type': 'application/json' },
    body: JSON.stringify({ pad: 'x'.repeat(64 * 1024) }),
  });
  assert.equal(oversized.status, 413);
  assert.equal(((await oversized.json()) as any).error, 'payload_too_large');

  const invalidOnlyLimiter = new TenantRateLimiter({ capacity: 1, refillPerSec: 0.001 });
  const throttledInvalidApp = createApp({
    ...common,
    shopifyBridgeSecret: bridgeSecret,
    ingressRateLimiter: invalidOnlyLimiter,
  });
  const firstInvalid = await signedRequest(throttledInvalidApp, { secret: 'wrong-bridge-secret-material-0000000001' });
  assert.equal(firstInvalid.status, 401);
  const secondInvalid = await signedRequest(throttledInvalidApp, { secret: 'wrong-bridge-secret-material-0000000001' });
  assert.equal(secondInvalid.status, 429);

  const discovery = (await (await configured.request('/v1/openapi.json')).json()) as any;
  const catalog = discovery.paths['/v1/recipes/shopify'].get.responses;
  const install = discovery.paths['/v1/recipes/shopify/{slug}/install'].post.responses;
  const errors = (responses: typeof catalog, status: number): string[] => {
    const examples = responses[status]?.content['application/json'].schema.properties?.error.examples;
    assert.ok(Array.isArray(examples), `Missing error examples for HTTP ${status}`);
    return examples;
  };
  for (const responses of [catalog, install]) {
    assert.ok(errors(responses, 400).includes('invalid_connect_profile'));
    assert.ok(errors(responses, 422).includes('recipe_tools_unavailable'));
    assert.ok(errors(responses, 503).includes('shopify_bridge_unconfigured'));
    assert.ok(errors(responses, 503).includes('connect_discovery_unavailable'));
  }
  assert.match(catalog[400].description, /bridge/i);
  assert.ok(errors(install, 422).includes('missing_required_modules'));
  const success = catalog[200].content['application/json'].schema;
  assert.ok(success.required.includes('recipes'));
  assert.ok(!success.required.includes('discoveryUnavailable'));
  assert.equal(success.properties.recipes.type, 'array');
  assert.equal(success.properties.discoveryUnavailable.const, true);
  assert.match(catalog[200].description, /only installed recipes/i);
  assert.equal(discovery.components.securitySchemes.shopifyBridgeSignature.name, 'x-archway-signature');
  const llms = await (await configured.request('/llms.txt')).text();
  assert.ok(llms.includes('/v1/recipes/shopify/{slug}/install'));
  assert.ok(llms.includes('shopify-flows-bridge-v1'));
  assert.ok(llms.includes('discoveryUnavailable: true'));
});

test('Shopify catalog and install distinguish unsupported profiles, incompatible tools and a Connect outage', async () => {
  const slug = 'shopify-vip-churn-rescue';
  const installed: { slug: string; status: string }[] = [];
  const client = {
    async query(sql: string) {
      if (sql.includes('INSERT INTO fl_dedupe_keys')) return { rows: [{}] };
      if (sql.includes('FROM fl_flows')) return { rows: installed };
      return { rows: [] };
    },
    release() {},
  };
  const common = {
    pool: { connect: async () => client } as unknown as Pool,
    internalAuthSecret: randomUUID(),
    shopifyBridgeSecret: bridgeSecret,
    ingressResolver: () => null,
    authResolver: createStaticTokenAuthResolver({ editor: { orgId: 'org_recipes', actorId: 'editor' } }),
  };
  const headers = { authorization: 'Bearer editor' };
  const path = '/v1/recipes/shopify';
  const offline = createApp({ ...common, workflowStarter: {
    ...workflowStarter,
    async listConnectTools() { throw new Error('Connect offline'); },
  } });
  const noTools = createApp({ ...common, workflowStarter: {
    ...workflowStarter,
    async listConnectTools() { return { liveAvailable: true, skippedCount: 0, truncated: false, tools: [] }; },
  } });
  const invalid = await offline.request(`${path}?connectProfileSlug=Bad`, { headers });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { ok: false, error: 'invalid_connect_profile' });
  const unsupported = await signedRequest(offline, { path: `${path}?connectProfileSlug=custom`, signedPath: path });
  assert.equal(unsupported.status, 400);
  assert.deepEqual(unsupported.body, { ok: false, error: 'invalid_connect_profile' });
  for (const [app, status, error] of [
    [noTools, 422, 'recipe_tools_unavailable'],
    [offline, 503, 'connect_discovery_unavailable'],
  ] as const) {
    for (const response of [
      await app.request(path, { headers }),
      await app.request(installPath(slug), { method: 'POST', headers, body: '{}' }),
    ]) {
      assert.equal(response.status, status);
      assert.equal((await response.json() as { error: string }).error, error);
    }
  }
  installed.push({ slug, status: 'draft' });
  const partial = await offline.request(path, { headers });
  assert.equal(partial.status, 200);
  assert.equal(partial.headers.get('cache-control'), 'private, no-store');
  const body = await partial.json() as { discoveryUnavailable: boolean; recipes: { slug: string; installed: boolean }[] };
  assert.equal(body.discoveryUnavailable, true);
  assert.deepEqual(body.recipes.map(r => [r.slug, r.installed]), [[slug, true]]);
});

test('Postgres 18 API: Shopify recipes list and install idempotently over Bearer auth and the signed shopify-flows-bridge-v1', async (t) => {
  const adminUrl = process.env.FLOWS_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!adminUrl) {
    t.skip('DATABASE_URL not configured');
    return;
  }
  const appUrlRaw = process.env.FLOWS_APP_DATABASE_URL;
  const parsedAppUrl = appUrlRaw ? new URL(appUrlRaw) : new URL(adminUrl);
  const appPassword = appUrlRaw ? decodeURIComponent(parsedAppUrl.password) : (process.env.FLOWS_TEST_APP_PASSWORD ?? 'flows_test_app_password_2026');
  if (!appUrlRaw) {
    parsedAppUrl.username = 'flows_app';
    parsedAppUrl.password = appPassword;
  }
  const adminPool = createPool(adminUrl, { connectionTimeoutMillis: process.env.FLOWS_TEST_DATABASE_URL ? 15_000 : 1000 });
  try {
    await adminPool.query('SELECT 1');
  } catch (error) {
    await adminPool.end();
    if (process.env.FLOWS_REQUIRE_PG === '1' || process.env.FLOWS_TEST_DATABASE_URL) throw error;
    t.skip('Postgres unavailable');
    return;
  }
  try {
    const existingRole = await adminPool.query("SELECT 1 FROM pg_roles WHERE rolname='flows_app'");
    if (!existingRole.rows.length || process.env.FLOWS_TEST_BOOTSTRAP === '1') await applyControlPlaneSchema(adminPool, { appPassword });
  } finally {
    await adminPool.end();
  }
  const pool = createPool(parsedAppUrl.toString());
  t.after(async () => { await pool.end(); });

  const suffix = randomUUID().slice(0, 8);
  const orgA = `org_rcp_a_${suffix}`;
  const orgB = `org_rcp_b_${suffix}`;
  const tokEditorA = `tok_rcp_ed_a_${randomUUID()}`;
  const tokViewerA = `tok_rcp_vw_a_${randomUUID()}`;
  const tokAdminB = `tok_rcp_adm_b_${randomUUID()}`;
  const common = {
    pool,
    internalAuthSecret: 'internal_test_secret_shopify_recipes_pg_1',
    ingressResolver: async () => null,
    workflowStarter: {
      ...workflowStarter,
      async listConnectTools() {
        return { liveAvailable: true, skippedCount: 0, truncated: false,
          tools: [...Object.values(createEstateExtensionRegistry().exportConnectToolDescriptors()), {
            name: 'slack_postMessage',
            schemaHash: 'sha256:ee623f4098f7c59f50bd8b3a6d2a790606016d99b2b676cc76df62fd2acb9fbb',
            inputSchema: { type: 'object' },
            annotations: { readOnlyHint: false, idempotentHint: true },
          }] };
      },
    },
    shopifyBridgeSecret: bridgeSecret,
    authResolver: createStaticTokenAuthResolver({
      [tokEditorA]: { orgId: orgA, actorId: 'editor-a', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
      [tokViewerA]: { orgId: orgA, actorId: 'viewer-a', orgRole: 'viewer', scopes: ['flows:read'] },
      [tokAdminB]: { orgId: orgB, actorId: 'admin-b', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
  };
  const app = createApp(common);
  const bearerGet = async (token: string) => {
    const res = await app.request('/v1/recipes/shopify', { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, headers: res.headers, body: (await res.json()) as any };
  };
  const bearerInstall = async (token: string, slug: string, body: unknown = {}) => {
    const res = await app.request(installPath(slug), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  const listed = await bearerGet(tokViewerA);
  assert.equal(listed.status, 200);
  assert.equal(listed.headers.get('cache-control'), 'private, no-store');
  assert.equal(listed.body.recipes.length, 6);
  assert.deepEqual(listed.body.recipes.map((r: any) => r.slug), SHOPIFY_RECIPE_CATALOG.map(r => r.slug));
  for (const recipe of listed.body.recipes) {
    const source = getShopifyRecipe(recipe.slug)!;
    assert.deepEqual(recipe, {
      slug: source.slug, title: source.title, summary: source.summary, category: source.category, triggerLabel: source.triggerLabel,
      estimatedMinutesSaved: source.estimatedMinutesSaved, requiredModules: [...source.requiredModules], installed: false,
    });
  }

  for (const bad of ['Bad_Slug', 'unknown-recipe', '-leading-dash']) {
    const missing = await bearerInstall(tokEditorA, bad);
    assert.equal(missing.status, 404, bad);
    assert.equal(missing.body.error, 'recipe_not_found');
  }
  assert.equal((await bearerInstall(tokEditorA, 'shopify-vip-churn-rescue', '{not json')).body.error, 'invalid_json');
  assert.equal((await bearerInstall(tokEditorA, 'shopify-vip-churn-rescue', [])).body.error, 'invalid_install_request');
  assert.equal((await bearerInstall(tokEditorA, 'shopify-vip-churn-rescue', { extra: 1 })).body.error, 'invalid_install_request');
  assert.equal((await bearerInstall(tokEditorA, 'shopify-vip-churn-rescue', { enabledModules: 'crm' })).body.error, 'invalid_enabled_modules');
  assert.equal((await bearerInstall(tokEditorA, 'shopify-vip-churn-rescue', { enabledModules: Array.from({ length: 21 }, (_, i) => `m${i}`) })).body.error, 'invalid_enabled_modules');
  assert.equal((await bearerInstall(tokEditorA, 'shopify-vip-churn-rescue', { connectProfileSlug: 'Bad Profile' })).body.error, 'invalid_connect_profile');
  assert.equal((await bearerInstall(tokEditorA, 'shopify-vip-churn-rescue', { idempotencyKey: 'bad key/slash' })).body.error, 'invalid_idempotency_key');
  const missingModules = await bearerInstall(tokEditorA, 'shopify-vip-churn-rescue', { enabledModules: ['subscriptions', 'crm'] });
  assert.equal(missingModules.status, 422);
  assert.deepEqual(missingModules.body, { ok: false, error: 'missing_required_modules', missingModules: ['helpdesk', 'campaigns'] });
  assert.equal((await bearerInstall(tokViewerA, 'shopify-vip-churn-rescue')).status, 403);

  const baseline = Object.values(createEstateExtensionRegistry('providers').exportConnectToolDescriptors());
  const limited = createApp({ ...common, workflowStarter: {
    ...workflowStarter,
    async listConnectTools({ connectProfileSlug }) {
      if (connectProfileSlug === 'acme-store') return common.workflowStarter.listConnectTools();
      return { liveAvailable: true, skippedCount: 0, truncated: false, tools: baseline };
    },
  } });
  const headers = { authorization: `Bearer ${tokEditorA}` };
  const visible = await (await limited.request('/v1/recipes/shopify', { headers })).json() as { recipes: { slug: string }[] };
  assert.deepEqual(visible.recipes.map(r => r.slug), ['shopify-high-value-order-hold', 'shopify-vip-spend-tier-tagging', 'shopify-low-inventory-restock-alert']);
  const custom = await limited.request('/v1/recipes/shopify?connectProfileSlug=acme-store', { headers });
  assert.equal((await custom.json() as { recipes: unknown[] }).recipes.length, 6);
  assert.equal((await limited.request('/v1/recipes/shopify?connectProfileSlug=Bad', { headers })).status, 400);
  for (const recipe of SHOPIFY_RECIPE_CATALOG.filter(r => r.requiredModules.length)) {
    const response = await limited.request(installPath(recipe.slug), { method: 'POST', headers, body: '{}' });
    assert.equal(response.status, 422, recipe.slug);
    assert.equal((await response.json() as { error: string }).error, 'recipe_tools_unavailable');
  }
  const allTools = await common.workflowStarter.listConnectTools();
  const mismatched = createApp({ ...common, workflowStarter: {
    ...workflowStarter,
    async listConnectTools() {
      return { ...allTools, tools: allTools.tools.map(t => t.name === 'helpdesk_create_ticket'
        ? { ...t, schemaHash: 'sha256:' + '0'.repeat(64) } : t) };
    },
  } });
  const vipPath = installPath('shopify-vip-churn-rescue');
  assert.equal((await mismatched.request(vipPath, { method: 'POST', headers, body: '{}' })).status, 422);
  const offline = createApp({ ...common, workflowStarter });
  const offlineList = await offline.request('/v1/recipes/shopify', { headers });
  assert.equal(offlineList.status, 503);
  assert.equal((await offlineList.json() as { error: string }).error, 'connect_discovery_unavailable');
  const empty = createApp({ ...common, workflowStarter: {
    ...workflowStarter,
    async listConnectTools() { return { liveAvailable: true, skippedCount: 0, truncated: false, tools: [] }; },
  } });
  const noTools = await empty.request('/v1/recipes/shopify', { headers });
  assert.equal(noTools.status, 422);
  assert.equal((await noTools.json() as { error: string }).error, 'recipe_tools_unavailable');
  assert.equal((await offline.request(vipPath, { method: 'POST', headers, body: '{}' })).status, 503);

  const first = await bearerInstall(tokEditorA, 'shopify-vip-churn-rescue', { enabledModules: ['subscriptions', 'crm', 'helpdesk', 'campaigns', 'reviews'], connectProfileSlug: 'acme-store' });
  assert.equal(first.status, 201);
  assert.equal(first.body.ok, true);
  assert.equal(first.body.status, 'installed');
  assert.equal(first.body.recipeSlug, 'shopify-vip-churn-rescue');
  assert.equal(first.body.flowSlug, 'shopify-vip-churn-rescue');
  assert.equal(first.body.studioPath, '/flows/shopify-vip-churn-rescue');
  assert.match(first.body.versionId, /^[0-9a-f-]{36}$/);
  const again = await bearerInstall(tokEditorA, 'shopify-vip-churn-rescue');
  assert.equal(again.status, 200);
  assert.deepEqual(again.body, { ...first.body, status: 'already_installed' });

  const duringOutage = await offline.request('/v1/recipes/shopify', { headers });
  assert.equal(duringOutage.status, 200);
  const partial = await duringOutage.json() as { discoveryUnavailable: boolean; recipes: { slug: string }[] };
  assert.equal(partial.discoveryUnavailable, true);
  assert.deepEqual(partial.recipes.map(r => r.slug), ['shopify-vip-churn-rescue']);
  const retry = await offline.request(vipPath, { method: 'POST', headers, body: '{}' });
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), again.body);
  const stored = await withOrgTx(pool, orgA, async client => ({
    flows: (await client.query<{ slug: string; status: string; title: string; active_version_id: string | null }>('SELECT slug,status,title,active_version_id FROM fl_flows WHERE org_id=$1', [orgA])).rows,
    versions: (await client.query<{ id: string; version_num: number; content_sha256: string; definition_json: any; published_by: string }>('SELECT id,version_num,content_sha256,definition_json,published_by FROM fl_flow_versions WHERE org_id=$1', [orgA])).rows,
    audit: (await client.query<{ action: string; actor_id: string; actor_role: string; resource_id: string; metadata_json: any }>("SELECT action,actor_id,actor_role,resource_id,metadata_json FROM fl_audit_log WHERE org_id=$1 AND action='flow.recipe_installed'", [orgA])).rows,
  }));
  const expectedDefinition = getShopifyRecipe('shopify-vip-churn-rescue')!.buildDefinition({ connectProfileSlug: 'acme-store' });
  assert.deepEqual(stored.flows, [{ slug: 'shopify-vip-churn-rescue', status: 'draft', title: expectedDefinition.title, active_version_id: null }]);
  assert.equal(stored.versions.length, 1);
  assert.equal(stored.versions[0]!.id, first.body.versionId);
  assert.equal(stored.versions[0]!.version_num, 1);
  assert.equal(stored.versions[0]!.published_by, 'editor-a');
  assert.deepEqual(stored.versions[0]!.definition_json, expectedDefinition);
  assert.equal(stored.versions[0]!.content_sha256, sha256Hex(canonicalizeJson(expectedDefinition)));
  assert.equal(stored.audit.length, 1);
  assert.equal(stored.audit[0]!.actor_id, 'editor-a');
  assert.equal(stored.audit[0]!.actor_role, 'editor');
  assert.equal(stored.audit[0]!.resource_id, 'shopify-vip-churn-rescue');
  assert.equal(stored.audit[0]!.metadata_json.flow_version_id, first.body.versionId);
  assert.equal(stored.audit[0]!.metadata_json.via, 'bearer');

  const afterInstall = await bearerGet(tokViewerA);
  const vip = afterInstall.body.recipes.find((r: any) => r.slug === 'shopify-vip-churn-rescue');
  assert.equal(vip.installed, true);
  assert.equal(vip.installedFlowSlug, 'shopify-vip-churn-rescue');
  assert.equal(vip.installedStatus, 'draft');
  assert.equal(vip.studioPath, '/flows/shopify-vip-churn-rescue');
  assert.ok(afterInstall.body.recipes.filter((r: any) => r.slug !== 'shopify-vip-churn-rescue').every((r: any) => r.installed === false && r.studioPath === undefined));

  const orgBView = await bearerGet(tokAdminB);
  assert.ok(orgBView.body.recipes.every((r: any) => r.installed === false));
  const raced = await Promise.all(Array.from({ length: 6 }, () => bearerInstall(tokAdminB, 'shopify-low-inventory-restock-alert')));
  assert.deepEqual(raced.map(r => r.status).sort(), [200, 200, 200, 200, 200, 201]);
  assert.equal(new Set(raced.map(r => r.body.versionId)).size, 1);
  assert.notEqual(raced[0]!.body.versionId, first.body.versionId);
  const orgBCounts = await withOrgTx(pool, orgB, async client => (await client.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM fl_flows WHERE org_id=$1 AND slug='shopify-low-inventory-restock-alert'", [orgB])).rows[0]!.n);
  assert.equal(orgBCounts, 1);
  assert.equal((await bearerGet(tokViewerA)).body.recipes.find((r: any) => r.slug === 'shopify-low-inventory-restock-alert').installed, false);

  const shopId = String(700_000_000 + Number.parseInt(suffix.slice(0, 6), 16));
  const shopOrg = derivedOrg(shopId);
  const signedList = await signedRequest(app, { shopId, shopDomain: 'bridge-shop.myshopify.com' });
  assert.equal(signedList.status, 200);
  assert.equal(signedList.headers.get('cache-control'), 'private, no-store');
  assert.ok(signedList.body.recipes.every((r: any) => r.installed === false));
  const replayedGet = await signedRequest(app, { shopId }, signedList.sent);
  assert.equal(replayedGet.status, 401);
  assert.equal(replayedGet.body.error, 'replayed_nonce');

  const slug = 'shopify-high-value-order-hold';
  const bridgeIdempotencyKey = `shopify:${sha256Hex(shopId).slice(0, 16)}:${slug}`;
  const bridgeBody = shopBody({ enabledModules: [], idempotencyKey: bridgeIdempotencyKey }, 'bridge-shop.myshopify.com', shopId);
  const signedInstall = await signedRequest(app, { method: 'POST', path: installPath(slug), shopId, shopDomain: 'bridge-shop.myshopify.com', body: bridgeBody });
  assert.equal(signedInstall.status, 201);
  assert.equal(signedInstall.headers.get('cache-control'), 'private, no-store');
  assert.equal(signedInstall.body.status, 'installed');
  assert.equal(signedInstall.body.studioPath, `/flows/${slug}`);
  const replayedPost = await signedRequest(app, { method: 'POST', path: installPath(slug), body: bridgeBody }, signedInstall.sent);
  assert.equal(replayedPost.status, 401);
  assert.equal(replayedPost.body.error, 'replayed_nonce');
  const gidShopId = `gid://shopify/Shop/${shopId}`;
  const gidIdempotencyKey = `shopify:${sha256Hex(gidShopId).slice(0, 16)}:${slug}:a1b2c3d4e5f60708`;
  const gidInstall = await signedRequest(app, {
    method: 'POST', path: installPath(slug), shopId: gidShopId, shopDomain: 'bridge-shop.myshopify.com',
    body: shopBody({ enabledModules: ['reviews', '0_custom-module-name'], idempotencyKey: gidIdempotencyKey }, 'bridge-shop.myshopify.com', gidShopId),
  });
  assert.equal(gidInstall.status, 200);
  assert.deepEqual(gidInstall.body, { ...signedInstall.body, status: 'already_installed' });

  const bridgeAudit = await withOrgTx(pool, shopOrg, async client => ({
    flows: (await client.query<{ slug: string }>('SELECT slug FROM fl_flows WHERE org_id=$1', [shopOrg])).rows.map(r => r.slug),
    audit: (await client.query<{ actor_id: string; actor_role: string; metadata_json: any }>("SELECT actor_id,actor_role,metadata_json FROM fl_audit_log WHERE org_id=$1 AND action='flow.recipe_installed'", [shopOrg])).rows,
    nonces: (await client.query<{ n: number; ttl: number }>("SELECT count(*)::int AS n, min(EXTRACT(EPOCH FROM expires_at - created_at))::int AS ttl FROM fl_dedupe_keys WHERE org_id=$1 AND scope='shopify_bridge_nonce'", [shopOrg])).rows[0]!,
  }));
  assert.deepEqual(bridgeAudit.flows, [slug]);
  assert.equal(bridgeAudit.audit.length, 1);
  assert.equal(bridgeAudit.audit[0]!.actor_id, 'shopify:bridge-shop.myshopify.com');
  assert.equal(bridgeAudit.audit[0]!.actor_role, 'shopify_bridge');
  assert.equal(bridgeAudit.audit[0]!.metadata_json.via, 'shopify_bridge');
  assert.equal(bridgeAudit.audit[0]!.metadata_json.shop_domain, 'bridge-shop.myshopify.com');
  assert.equal(bridgeAudit.audit[0]!.metadata_json.idempotency_key, bridgeIdempotencyKey);
  assert.deepEqual(bridgeAudit.nonces, { n: 3, ttl: 605 });

  const listedForShop = await signedRequest(app, { shopId, shopDomain: 'bridge-shop.myshopify.com' });
  assert.equal(listedForShop.body.recipes.find((r: any) => r.slug === slug).installed, true);
  assert.ok((await bearerGet(tokEditorA)).body.recipes.find((r: any) => r.slug === slug).installed === false);

  const missingEnabledModules = await signedRequest(app, {
    method: 'POST', path: installPath(slug), shopId, shopDomain: 'bridge-shop.myshopify.com',
    body: shopBody({}, 'bridge-shop.myshopify.com', shopId),
  });
  assert.equal(missingEnabledModules.status, 400);
  assert.equal(missingEnabledModules.body.error, 'invalid_enabled_modules');

  const mismatch = await signedRequest(app, { method: 'POST', path: installPath(slug), shopId, shopDomain: 'bridge-shop.myshopify.com', body: shopBody({ enabledModules: [] }, 'other-shop.myshopify.com', shopId) });
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.body.error, 'shop_mismatch');
  const idMismatch = await signedRequest(app, { method: 'POST', path: installPath(slug), shopId, shopDomain: 'bridge-shop.myshopify.com', body: shopBody({ enabledModules: [] }, 'bridge-shop.myshopify.com', `gid://shopify/Shop/${shopId}`) });
  assert.equal(idMismatch.status, 400);
  assert.equal(idMismatch.body.error, 'shop_mismatch');
  const emptyBridgeBody = await signedRequest(app, { method: 'POST', path: installPath(slug), shopId, shopDomain: 'bridge-shop.myshopify.com', body: '' });
  assert.equal(emptyBridgeBody.status, 400);
  const bridgeMissing = await signedRequest(app, {
    method: 'POST', path: installPath('shopify-negative-review-escalation'), shopId, shopDomain: 'bridge-shop.myshopify.com',
    body: shopBody({ enabledModules: ['reviews'] }, 'bridge-shop.myshopify.com', shopId),
  });
  assert.equal(bridgeMissing.status, 422);
  assert.deepEqual(bridgeMissing.body.missingModules, ['crm', 'helpdesk', 'campaigns']);
  const bridgeUnknown = await signedRequest(app, { method: 'POST', path: installPath('unknown-recipe'), shopId, shopDomain: 'bridge-shop.myshopify.com', body: shopBody({ enabledModules: [] }, 'bridge-shop.myshopify.com', shopId) });
  assert.equal(bridgeUnknown.status, 404);

  const linkedApp = createApp({
    ...common,
    shopifyOrgResolver: async ({ shopDomain, shopId: id }) => (shopDomain === 'linked.myshopify.com' && id === '991' ? orgA : null),
  });
  const linked = await signedRequest(linkedApp, { shopDomain: 'linked.myshopify.com', shopId: 'gid://shopify/Shop/991' });
  assert.equal(linked.status, 200);
  assert.equal(linked.body.recipes.find((r: any) => r.slug === 'shopify-vip-churn-rescue').installed, true);
  const linkedInstall = await signedRequest(linkedApp, {
    method: 'POST', path: installPath('shopify-vip-churn-rescue'), shopDomain: 'linked.myshopify.com', shopId: '991',
    body: shopBody({ enabledModules: ['subscriptions', 'crm', 'helpdesk', 'campaigns'] }, 'linked.myshopify.com', '991'),
  });
  assert.equal(linkedInstall.status, 200);
  assert.deepEqual(linkedInstall.body, { ...first.body, status: 'already_installed' });
  const unlinked = await signedRequest(linkedApp, { shopDomain: 'stranger.myshopify.com', shopId: '992' });
  assert.equal(unlinked.status, 403);
  assert.equal(unlinked.body.error, 'shop_not_linked');

  let clockSec = 1_770_000_000;
  const timedApp = createApp({ ...common, nowSec: () => clockSec });
  const boundaryHeaders = signedHeaders({ shopDomain: 'timed-shop.myshopify.com', shopId: '888111222', timestamp: clockSec + 300, nonce: `boundary_nonce_${suffix}_0123456789` });
  const firstTimed = await signedRequest(timedApp, { shopDomain: 'timed-shop.myshopify.com', shopId: '888111222' }, boundaryHeaders);
  assert.equal(firstTimed.status, 200);
  clockSec = 1_770_000_600;
  const boundaryReplay = await signedRequest(timedApp, { shopDomain: 'timed-shop.myshopify.com', shopId: '888111222' }, boundaryHeaders);
  assert.equal(boundaryReplay.status, 401);
  assert.equal(boundaryReplay.body.error, 'replayed_nonce');

  await withOrgTx(pool, orgB, async client => {
    await client.query(
      `INSERT INTO fl_flows (id, org_id, slug, title, description, status) VALUES ($1,$2,$3,'Empty Flow',NULL,'draft')`,
      [randomUUID(), orgB, 'shopify-vip-spend-tier-tagging'],
    );
  });
  const noVersionInstall = await bearerInstall(tokAdminB, 'shopify-vip-spend-tier-tagging');
  assert.equal(noVersionInstall.status, 200);
  assert.equal(noVersionInstall.body.status, 'already_installed');
  assert.equal('versionId' in noVersionInstall.body, false);

  const concurrentNonceHeaders = signedHeaders({
    shopDomain: 'race-nonce.myshopify.com',
    shopId: '888222333',
    nonce: `concurrent_nonce_${suffix}_0123456789`,
  });
  const concurrentNonceResults = await Promise.all([
    signedRequest(app, { shopDomain: 'race-nonce.myshopify.com', shopId: '888222333' }, concurrentNonceHeaders),
    signedRequest(app, { shopDomain: 'race-nonce.myshopify.com', shopId: '888222333' }, concurrentNonceHeaders),
  ]);
  assert.deepEqual(concurrentNonceResults.map(r => r.status).sort(), [200, 401]);
  assert.equal(concurrentNonceResults.find(r => r.status === 401)?.body.error, 'replayed_nonce');

  const invalidBucketApp = createApp({
    ...common,
    ingressRateLimiter: new TenantRateLimiter({ capacity: 1, refillPerSec: 0.001 }),
  });
  assert.equal((await signedRequest(invalidBucketApp, { secret: 'wrong-secret-material-000000000000001' })).status, 401);
  assert.equal((await signedRequest(invalidBucketApp, { secret: 'wrong-secret-material-000000000000001' })).status, 429);
  const validAfterInvalidFlood = await signedRequest(invalidBucketApp, { shopDomain: 'bridge-shop.myshopify.com', shopId });
  assert.equal(validAfterInvalidFlood.status, 200);
});
