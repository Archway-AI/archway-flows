import { scrubEventPayload } from '../dist/wave4-shopify-ingress.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { applyControlPlaneSchema, createPool, withOrgTx } from '@archwayai/flows-db';
import { buildFlowsConfigEnvelope, sha256Hex } from '@archwayai/flows-config';
import {
  TenantRateLimiter,
  createApp,
  createStaticTokenAuthResolver,
  VendorWebhookError,
  createVendorWebhookLifecycle,
  createVendorWebhookRuntime,
  signInternalRequest,
  type VendorCredentialRequest,
  type WebhookSecretStoreRequest,
} from '../dist/index.js';

type Json = Record<string, any>;

const SCHEMA = 'archway.flows.definition.v1';
const internalSecret = 'internal_test_secret_wave4b_lifecycle_01';
const publicBaseUrl = 'https://flows.archway.example';
const stripeAccessToken = ['sk', 'live', 'a'.repeat(24)].join('_');
const stripeSigningSecret = ['whsec', 'b'.repeat(32)].join('_');
const githubAccessToken = ['ghp', 'c'.repeat(36)].join('_');
const githubSigningSecret = ['d'.repeat(8), 'e'.repeat(24)].join('-');
const zendeskSigningSecret = ['zd', 'f'.repeat(30)].join('_');
const linearSigningSecret = ['lin', 'g'.repeat(28)].join('_');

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

const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
const body = async (res: Response): Promise<Json> => (await res.json()) as Json;
const roomyLimiter = () => new TenantRateLimiter({ capacity: 100_000, refillPerSec: 10_000 });
const jsonResponse = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

interface VendorCall {
  readonly url: string;
  readonly method: string;
  readonly body: string | undefined;
  readonly authorization: string | undefined;
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('deadline exceeded')), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type ZendeskSecretMode = 'endpoint' | 'inline' | 'none';

function vendorHarness() {
  const calls: VendorCall[] = [];
  const created: string[] = [];
  let nextId = 1;
  let failCreate = false;
  let failDelete = false;
  let delayMs = 0;
  let zendeskSecret: ZendeskSecretMode = 'endpoint';
  let gate: Promise<void> | null = null;
  const fetchImpl = (async (input: URL | string, init: Json = {}) => {
    const url = String(input);
    const method = String(init.method);
    calls.push({ url, method, body: init.body, authorization: init.headers?.authorization });
    if (gate) await gate;
    if (delayMs > 0) await sleep(delayMs);
    const linearDelete = url.includes('api.linear.app') && String(init.body).includes('webhookDelete');
    if (method === 'DELETE' || linearDelete) {
      if (failDelete) return jsonResponse({ error: 'denied' }, 500);
      if (linearDelete) return jsonResponse({ data: { webhookDelete: { success: true } } });
      return url.includes('api.github.com') || url.includes('zendesk.com') ? new Response(null, { status: 204 }) : jsonResponse({ deleted: true });
    }
    if (method === 'GET') {
      if (zendeskSecret === 'endpoint' && url.endsWith('/signing_secret')) return jsonResponse({ signing_secret: { algorithm: 'SHA256', secret: zendeskSigningSecret } });
      return jsonResponse({ error: 'missing' }, 404);
    }
    if (failCreate) return jsonResponse({ error: 'denied' }, 500);
    const id = nextId++;
    if (url.includes('api.stripe.com')) {
      created.push(`we_${id}`);
      return jsonResponse({ id: `we_${id}`, secret: stripeSigningSecret });
    }
    if (url.includes('zendesk.com')) {
      created.push(`zd${id}`);
      return jsonResponse({ webhook: { id: `zd${id}` }, ...(zendeskSecret === 'inline' ? { signing_secret: { secret: zendeskSigningSecret } } : {}) });
    }
    if (url.includes('api.linear.app')) {
      created.push(`lin${id}`);
      return jsonResponse({ data: { webhookCreate: { success: true, webhook: { id: `lin${id}` } } } });
    }
    created.push(String(4000 + id));
    return jsonResponse({ id: 4000 + id });
  }) as unknown as typeof fetch;
  return {
    calls,
    created,
    fetchImpl,
    setFailCreate: (value: boolean) => { failCreate = value; },
    setFailDelete: (value: boolean) => { failDelete = value; },
    setDelay: (value: number) => { delayMs = value; },
    setZendeskSecret: (value: ZendeskSecretMode) => { zendeskSecret = value; },
    hold: (): (() => void) => {
      let release: () => void = () => undefined;
      gate = new Promise<void>((resolve) => { release = () => { gate = null; resolve(); }; });
      return release;
    },
    waitForCalls: async (count: number): Promise<void> => {
      for (let attempt = 0; attempt < 400 && calls.length < count; attempt += 1) await sleep(10);
      assert.ok(calls.length >= count, 'the vendor call arrived');
    },
    count: (method: string) => calls.filter(call => call.method === method).length,
    lastCreateUrl: (host: string): string => {
      const call = [...calls].reverse().find(candidate => candidate.method === 'POST' && candidate.url.includes(host));
      assert.ok(call, `a create call reached ${host}`);
      return call.url.includes('stripe') ? new URLSearchParams(call.body).get('url')! : (JSON.parse(call.body!) as Json).config.url;
    },
  };
}

const tokenOf = (targetUrl: string): string => targetUrl.slice(targetUrl.lastIndexOf('/') + 1);

const webhookFlow = (slug: string, trigger: Json, profile = 'billing-primary'): Json => ({
  schema: SCHEMA,
  slug,
  title: `Lifecycle ${slug}`,
  tenant: { connectProfileSlug: profile },
  trigger: { id: 'start', type: 'webhook', ...trigger },
  nodes: [{ id: 'done', type: 'noop' }],
  edges: [{ from: 'start', port: 'out', to: 'done' }],
});

const stripeTrigger = (events: string[]): Json => ({
  provider: 'stripe',
  autoProvision: true,
  vendorWebhook: { events, webhookSecretRef: 'env:ARCHWAY_FLOWS_WH_STRIPE_LC' },
});

const githubTrigger = (events: string[]): Json => ({
  provider: 'github',
  vendorWebhook: { events, account: 'acme/storefront', webhookSecretRef: 'env:ARCHWAY_FLOWS_WH_GITHUB_LC', credentialRef: 'connect:billing-primary/github_token' },
});

async function createFlow(app: ReturnType<typeof createApp>, token: string, slug: string): Promise<void> {
  const created = await app.request('/v1/flows', { method: 'POST', headers: bearer(token), body: JSON.stringify({ slug, title: `Lifecycle ${slug}` }) });
  assert.equal(created.status, 201, `create ${slug}`);
}

async function publishVersion(app: ReturnType<typeof createApp>, token: string, definition: Json): Promise<Response> {
  const version = await app.request(`/v1/flows/${definition.slug}/versions`, { method: 'POST', headers: bearer(token), body: JSON.stringify(definition) });
  assert.equal(version.status, 201, `version ${definition.slug}: ${await version.clone().text()}`);
  return app.request(`/v1/flows/${definition.slug}/publish`, { method: 'POST', headers: bearer(token), body: '{}' });
}

async function persistedText(pool: Pool, orgId: string): Promise<string> {
  const rows = await withOrgTx(pool, orgId, async (client) => {
    const state = await client.query<{ t: string }>('SELECT value_json::text AS t FROM fl_state_kv');
    const audit = await client.query<{ t: string }>("SELECT concat_ws(' ', summary, metadata_json::text, action, resource_id) AS t FROM fl_audit_log");
    const subscriptions = await client.query<{ t: string }>('SELECT to_jsonb(s)::text AS t FROM fl_trigger_subscriptions s');
    return [...state.rows, ...audit.rows, ...subscriptions.rows];
  });
  return rows.map(row => row.t).join('\n');
}

const stateRows = (pool: Pool, orgId: string) =>
  withOrgTx(pool, orgId, client => client.query<{ key: string; value_json: Json }>("SELECT key, value_json FROM fl_state_kv WHERE namespace='_vendor_webhooks' ORDER BY key"));

test('Postgres 18 API: publish registers vendor webhooks, reconcile repairs drift, pause and re-publish clean up, and no token or secret reaches Postgres', async (t) => {
  const pool = await connectPool(t);
  if (!pool) return;
  const suffix = randomUUID().slice(0, 8);
  const orgA = `org_w4lc_a_${suffix}`;
  const orgB = `org_w4lc_b_${suffix}`;
  const mintToken = (name: string): string => `tok-${name}-${suffix}-${'z'.repeat(12)}`;
  const tokAdminA = mintToken('admin-a');
  const tokEditorA = mintToken('editor-a');
  const tokViewerA = mintToken('viewer-a');
  const tokAdminB = mintToken('admin-b');
  const vendor = vendorHarness();
  const credentialRequests: VendorCredentialRequest[] = [];
  const stored: WebhookSecretStoreRequest[] = [];
  const app = createApp({
    pool,
    publicBaseUrl,
    internalAuthSecret: internalSecret,
    ingressResolver: async () => null,
    ingressRateLimiter: roomyLimiter(),
    controlPlaneRateLimiter: roomyLimiter(),
    workflowStarter: { async startWorkflow() { throw new Error('unused'); } } as never,
    vendorWebhookFetch: vendor.fetchImpl,
    vendorCredentialResolver: async (request) => {
      credentialRequests.push(request);
      return { accessToken: request.vendor === 'github' ? githubAccessToken : stripeAccessToken };
    },
    webhookSecretResolver: (ref) => (ref === 'env:ARCHWAY_FLOWS_WH_GITHUB_LC' ? githubSigningSecret : null),
    storeWebhookSecret: async (request) => { stored.push(request); },
    authResolver: createStaticTokenAuthResolver({
      [tokAdminA]: { orgId: orgA, actorId: 'admin-a', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      [tokEditorA]: { orgId: orgA, actorId: 'editor-a', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
      [tokViewerA]: { orgId: orgA, actorId: 'viewer-a', orgRole: 'viewer', scopes: ['flows:read'] },
      [tokAdminB]: { orgId: orgB, actorId: 'admin-b', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
  });
  const get = (token: string, slug: string) => app.request(`/v1/flows/${slug}/vendor-webhooks`, { headers: bearer(token) });
  const reconcile = (token: string, slug: string, payload: Json = {}) =>
    app.request(`/v1/flows/${slug}/vendor-webhooks/reconcile`, { method: 'POST', headers: bearer(token), body: JSON.stringify(payload) });

  await createFlow(app, tokAdminA, 'stripe-paid');
  const published = await publishVersion(app, tokAdminA, webhookFlow('stripe-paid', stripeTrigger(['invoice.paid', 'charge.failed'])));
  assert.equal(published.status, 200, await published.clone().text());
  const publishedBody = await body(published);
  assert.equal(publishedBody.vendor_webhooks.length, 1);
  assert.equal(vendor.count('POST'), 1, 'publish registered exactly one vendor webhook');
  const firstTarget = vendor.lastCreateUrl('api.stripe.com');
  const firstToken = tokenOf(firstTarget);
  assert.equal(firstTarget, `${publicBaseUrl}/v1/ingress/webhooks/${firstToken}`);
  assert.match(firstToken, /^flw_[A-Za-z0-9_-]{32}$/);
  assert.deepEqual(stored, [{ orgId: orgA, vendor: 'stripe', flowSlug: 'stripe-paid', webhookSecretRef: 'env:ARCHWAY_FLOWS_WH_STRIPE_LC', secret: stripeSigningSecret }]);
  assert.equal(credentialRequests[0]?.profileSlug, 'billing-primary');
  assert.equal(credentialRequests[0]?.vendor, 'stripe');

  const subscription = await withOrgTx(pool, orgA, client => client.query<{ subscription_token_hash: string; webhook_secret_ref: string }>(
    "SELECT subscription_token_hash, webhook_secret_ref FROM fl_trigger_subscriptions WHERE trigger_kind='webhook' AND enabled=TRUE",
  ));
  assert.equal(subscription.rows[0]?.subscription_token_hash, sha256Hex(firstToken), 'ingress resolves the registered token');
  assert.equal(subscription.rows[0]?.webhook_secret_ref, 'env:ARCHWAY_FLOWS_WH_STRIPE_LC');

  const status = await body(await get(tokViewerA, 'stripe-paid'));
  assert.equal(status.ok, true);
  assert.equal(status.configured, true);
  assert.equal(status.webhooks.length, 1);
  const view = status.webhooks[0];
  assert.deepEqual(Object.keys(view).sort(), ['events', 'externalId', 'lastError', 'lastReconciledAt', 'provider', 'status', 'targetUrl']);
  assert.equal(view.provider, 'stripe');
  assert.equal(view.externalId, vendor.created[0]);
  assert.equal(view.status, 'active');
  assert.equal(view.lastError, null);
  assert.deepEqual(view.events, ['charge.failed', 'invoice.paid']);
  assert.equal(view.targetUrl, `${publicBaseUrl}/v1/ingress/webhooks/sha256-${sha256Hex(firstToken).slice(0, 12)}`);
  assert.match(view.lastReconciledAt, /^\d{4}-\d{2}-\d{2}T/);

  const unchanged = await body(await reconcile(tokEditorA, 'stripe-paid'));
  assert.equal(unchanged.webhooks[0].status, 'active');
  assert.equal(vendor.calls.length, 1, 'an in-sync reconcile makes no vendor call');
  assert.equal(stored.length, 1);

  const [rowBefore] = (await stateRows(pool, orgA)).rows;
  await withOrgTx(pool, orgA, client => client.query(
    "UPDATE fl_state_kv SET value_json = value_json || '{\"events\":[\"customer.created\"],\"status\":\"vendor_error\",\"lastError\":\"vendor_create_failed_500\"}'::jsonb WHERE namespace='_vendor_webhooks'",
  ));
  const repaired = await body(await reconcile(tokEditorA, 'stripe-paid'));
  assert.equal(repaired.webhooks[0].status, 'active');
  assert.equal(repaired.webhooks[0].lastError, null);
  assert.deepEqual(repaired.webhooks[0].events, ['charge.failed', 'invoice.paid']);
  assert.notEqual(repaired.webhooks[0].externalId, view.externalId, 'the drifted webhook was replaced');
  assert.equal(vendor.count('DELETE'), 1);
  assert.ok(vendor.calls.some(call => call.method === 'DELETE' && call.url.endsWith(`/webhook_endpoints/${String(view.externalId)}`)), 'the stale vendor webhook was removed');
  const repairedToken = tokenOf(vendor.lastCreateUrl('api.stripe.com'));
  assert.notEqual(repairedToken, firstToken, 'repair rotates the ingress token');
  assert.equal(stored.length, 2, 'the new Stripe signing secret was handed to the secret store');
  assert.notEqual((await stateRows(pool, orgA)).rows[0]?.value_json.targetUrl, rowBefore?.value_json.targetUrl);

  const forced = await body(await reconcile(tokEditorA, 'stripe-paid', { force: true }));
  assert.equal(forced.webhooks[0].status, 'active');
  assert.equal(vendor.count('POST'), 3, 'force re-creates an in-sync webhook');

  assert.equal((await get(tokAdminB, 'stripe-paid')).status, 404, 'cross-org GET is 404');
  assert.equal((await reconcile(tokAdminB, 'stripe-paid')).status, 404, 'cross-org reconcile is 404');
  assert.equal((await reconcile(tokViewerA, 'stripe-paid')).status, 403);
  assert.equal((await reconcile(tokEditorA, 'stripe-paid', { force: 'yes' })).status, 400);
  assert.equal((await get(tokViewerA, 'no-such-flow')).status, 404);
  assert.equal((await app.request('/v1/flows/stripe-paid/vendor-webhooks')).status, 401);
  assert.equal((await app.request('/v1/flows/stripe-paid/vendor-webhooks/reconcile', { method: 'POST' })).status, 401);

  const statePath = `/internal/state/${orgA}/_vendor_webhooks/stripe:stripe-paid`;
  const stateBody = JSON.stringify({ value: { vendor: 'stripe', webhookId: 'we_forged' } });
  const forgedWrite = await app.request(statePath, {
    method: 'PUT',
    headers: { 'x-archway-org-id': orgA, 'x-archway-internal-signature': signInternalRequest('PUT', statePath, Buffer.from(stateBody), internalSecret, Math.floor(Date.now() / 1000)) },
    body: stateBody,
  });
  assert.equal(forgedWrite.status, 403, 'flow state writes cannot reach the vendor webhook namespace');

  await createFlow(app, tokAdminA, 'gh-issues');
  assert.equal((await publishVersion(app, tokAdminA, webhookFlow('gh-issues', githubTrigger(['issues', 'pull_request'])))).status, 200);
  const ghCreate = vendor.calls.find(call => call.url === 'https://api.github.com/repos/acme/storefront/hooks' && call.method === 'POST');
  assert.ok(ghCreate, 'GitHub hook created for the repo account');
  assert.equal((JSON.parse(ghCreate.body!) as Json).config.secret, githubSigningSecret, 'the Connect signing secret goes to the vendor only');
  const ghStatus = (await body(await get(tokViewerA, 'gh-issues'))).webhooks[0];
  assert.equal(ghStatus.provider, 'github');
  assert.equal(ghStatus.status, 'active');
  assert.equal(stored.length, 3, 'GitHub signing secrets are not routed through the secret store');

  const postsBeforeRepublish = vendor.count('POST');
  assert.equal((await publishVersion(app, tokAdminA, webhookFlow('gh-issues', githubTrigger(['issues'])))).status, 200);
  assert.equal(vendor.count('POST'), postsBeforeRepublish + 1, 'a re-publish with new events re-registers the webhook');
  assert.deepEqual((await body(await get(tokViewerA, 'gh-issues'))).webhooks[0].events, ['issues']);

  const deletesBeforeDrop = vendor.count('DELETE');
  const dropped = await publishVersion(app, tokAdminA, webhookFlow('gh-issues', { provider: 'github' }));
  assert.equal(dropped.status, 200);
  assert.equal(vendor.count('DELETE'), deletesBeforeDrop + 1, 'dropping autoProvision removes the vendor webhook');
  assert.deepEqual((await body(await get(tokViewerA, 'gh-issues'))).webhooks, []);
  assert.equal((await body(await reconcile(tokEditorA, 'gh-issues'))).configured, false);

  const activeStripe = (await body(await get(tokViewerA, 'stripe-paid'))).webhooks[0];
  await withOrgTx(pool, orgA, client => client.query("UPDATE fl_flows SET status='inactive' WHERE slug='stripe-paid'"));
  const deletesBeforePause = vendor.count('DELETE');
  const paused = await reconcile(tokEditorA, 'stripe-paid');
  assert.equal(paused.status, 409);
  assert.equal((await body(paused)).error, 'flow_not_active');
  assert.equal(vendor.count('DELETE'), deletesBeforePause + 1, 'pausing removes the vendor webhook');
  assert.ok(vendor.calls.some(call => call.method === 'DELETE' && call.url.endsWith(`/webhook_endpoints/${String(activeStripe.externalId)}`)));
  assert.deepEqual((await body(await get(tokViewerA, 'stripe-paid'))).webhooks, []);
  assert.deepEqual((await stateRows(pool, orgA)).rows, []);

  await createFlow(app, tokAdminA, 'stripe-prune');
  assert.equal((await publishVersion(app, tokAdminA, webhookFlow('stripe-prune', stripeTrigger(['invoice.paid'])))).status, 200);
  assert.equal((await stateRows(pool, orgA)).rows.length, 1);
  const deletesBeforePrune = vendor.count('DELETE');
  const emptyConfig = buildFlowsConfigEnvelope({ flows: [] });
  const prunePlan = await body(await app.request('/v1/config/plan', { method: 'POST', headers: bearer(tokAdminA), body: JSON.stringify({ config: emptyConfig, prune: true }) }));
  const pruned = await app.request('/v1/config/apply', {
    method: 'POST',
    headers: bearer(tokAdminA),
    body: JSON.stringify({ config: emptyConfig, dry_run: false, prune: true, expected_revision: prunePlan.before_revision, plan_hash: prunePlan.plan_hash }),
  });
  assert.equal(pruned.status, 200, await pruned.clone().text());
  assert.equal(vendor.count('DELETE'), deletesBeforePrune + 1, 'pruning a flow removes its vendor webhook');
  assert.deepEqual((await stateRows(pool, orgA)).rows, []);

  const persisted = await persistedText(pool, orgA);
  for (const secret of [stripeAccessToken, stripeSigningSecret, githubAccessToken, githubSigningSecret, firstToken, repairedToken]) {
    assert.equal(persisted.includes(secret), false, 'no raw token or secret is persisted or audited');
  }
  assert.match(persisted, /vendor_webhook\.reconciled/);
  assert.match(persisted, /vendor_webhook\.removed/);
  const logged = JSON.stringify(vendor.calls.map(call => call.url));
  assert.equal(logged.includes(stripeAccessToken), false);
});

test('Postgres 18 API: lifecycle reports unconfigured dependencies and vendor failures without storing secrets or failing publish', async (t) => {
  const pool = await connectPool(t);
  if (!pool) return;
  const suffix = randomUUID().slice(0, 8);
  const org = `org_w4lc_c_${suffix}`;
  const tokAdmin = `tok-admin-${suffix}-${'y'.repeat(12)}`;
  const vendor = vendorHarness();
  const stored: WebhookSecretStoreRequest[] = [];
  let storeBehavior: 'ok' | 'throw' = 'ok';
  let resolverBehavior: 'ok' | 'none' | 'throw' = 'ok';
  const build = (options: { credentials: boolean; store: boolean; baseUrl: boolean }) => createApp({
    pool,
    ...(options.baseUrl ? { publicBaseUrl } : {}),
    internalAuthSecret: internalSecret,
    ingressResolver: async () => null,
    ingressRateLimiter: roomyLimiter(),
    controlPlaneRateLimiter: roomyLimiter(),
    workflowStarter: { async startWorkflow() { throw new Error('unused'); } } as never,
    vendorWebhookFetch: vendor.fetchImpl,
    ...(options.credentials
      ? {
          vendorCredentialResolver: async () => {
            if (resolverBehavior === 'throw') throw new Error('connect down');
            return resolverBehavior === 'none' ? null : { accessToken: stripeAccessToken };
          },
        }
      : {}),
    ...(options.store
      ? {
          storeWebhookSecret: async (request: WebhookSecretStoreRequest) => {
            if (storeBehavior === 'throw') throw new Error(`store rejected ${request.secret}`);
            stored.push(request);
          },
        }
      : {}),
    authResolver: createStaticTokenAuthResolver({ [tokAdmin]: { orgId: org, actorId: 'admin-c', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] } }),
  });
  const full = build({ credentials: true, store: true, baseUrl: true });
  const statusOf = async (app: ReturnType<typeof createApp>, slug: string): Promise<Json> => (await body(await app.request(`/v1/flows/${slug}/vendor-webhooks`, { headers: bearer(tokAdmin) }))).webhooks[0];

  const noStore = build({ credentials: true, store: false, baseUrl: true });
  await createFlow(noStore, tokAdmin, 'no-store');
  const noStorePublish = await publishVersion(noStore, tokAdmin, webhookFlow('no-store', stripeTrigger(['invoice.paid'])));
  assert.equal(noStorePublish.status, 200, 'publish never fails on provisioning problems');
  const noStoreView = await statusOf(noStore, 'no-store');
  assert.equal(noStoreView.status, 'secret_store_unconfigured');
  assert.equal(noStoreView.externalId, null);
  assert.equal(noStoreView.lastError, 'secret_store_unconfigured');
  assert.equal(vendor.calls.length, 0, 'no Stripe endpoint is created when its signing secret could not be kept');

  const noResolver = build({ credentials: false, store: true, baseUrl: true });
  await createFlow(noResolver, tokAdmin, 'no-resolver');
  assert.equal((await publishVersion(noResolver, tokAdmin, webhookFlow('no-resolver', stripeTrigger(['invoice.paid'])))).status, 200);
  assert.equal((await statusOf(noResolver, 'no-resolver')).status, 'credential_resolver_unconfigured');

  const noBase = build({ credentials: true, store: true, baseUrl: false });
  await createFlow(noBase, tokAdmin, 'no-base');
  assert.equal((await publishVersion(noBase, tokAdmin, webhookFlow('no-base', stripeTrigger(['invoice.paid'])))).status, 200);
  assert.equal((await statusOf(noBase, 'no-base')).status, 'public_url_unconfigured');

  await createFlow(full, tokAdmin, 'no-ref');
  assert.equal((await publishVersion(full, tokAdmin, webhookFlow('no-ref', { provider: 'stripe', autoProvision: true, eventTypes: ['invoice.paid'] }))).status, 200);
  assert.equal((await statusOf(full, 'no-ref')).status, 'webhook_secret_ref_required');

  await createFlow(full, tokAdmin, 'no-events');
  assert.equal((await publishVersion(full, tokAdmin, webhookFlow('no-events', { provider: 'stripe', autoProvision: true, webhookSecretRef: 'env:ARCHWAY_FLOWS_WH_STRIPE_LC' }))).status, 200);
  assert.equal((await statusOf(full, 'no-events')).status, 'invalid_configuration');
  assert.equal((await statusOf(full, 'no-events')).lastError, 'events_required');

  await createFlow(full, tokAdmin, 'no-credential');
  resolverBehavior = 'none';
  assert.equal((await publishVersion(full, tokAdmin, webhookFlow('no-credential', stripeTrigger(['invoice.paid'])))).status, 200);
  assert.equal((await statusOf(full, 'no-credential')).status, 'credential_unavailable');
  resolverBehavior = 'throw';
  const throwing = await full.request('/v1/flows/no-credential/vendor-webhooks/reconcile', { method: 'POST', headers: bearer(tokAdmin), body: '{}' });
  assert.equal(throwing.status, 200);
  assert.equal((await body(throwing)).webhooks[0].status, 'credential_unavailable');
  resolverBehavior = 'ok';

  await createFlow(full, tokAdmin, 'vendor-down');
  vendor.setFailCreate(true);
  assert.equal((await publishVersion(full, tokAdmin, webhookFlow('vendor-down', stripeTrigger(['invoice.paid'])))).status, 200);
  const down = await statusOf(full, 'vendor-down');
  assert.equal(down.status, 'vendor_error');
  assert.equal(down.lastError, 'vendor_create_failed_500');
  vendor.setFailCreate(false);
  const healed = await body(await full.request('/v1/flows/vendor-down/vendor-webhooks/reconcile', { method: 'POST', headers: bearer(tokAdmin), body: '{}' }));
  assert.equal(healed.webhooks[0].status, 'active');
  assert.equal(healed.webhooks[0].lastError, null);
  assert.equal(stored.length, 1);

  await createFlow(full, tokAdmin, 'store-down');
  storeBehavior = 'throw';
  const deletesBefore = vendor.count('DELETE');
  assert.equal((await publishVersion(full, tokAdmin, webhookFlow('store-down', stripeTrigger(['invoice.paid'])))).status, 200);
  const storeDown = await statusOf(full, 'store-down');
  assert.equal(storeDown.status, 'secret_store_failed');
  assert.equal(storeDown.externalId, null);
  assert.equal(vendor.count('DELETE'), deletesBefore + 1, 'the endpoint whose secret could not be stored is rolled back');
  storeBehavior = 'ok';

  const lifecycle = createVendorWebhookLifecycle({ pool, publicBaseUrl, fetchImpl: vendor.fetchImpl });
  const actor = { actorId: 'sweeper', actorRole: 'admin' };
  const pendingCleanup = await lifecycle.cleanup(org, 'vendor-down', actor);
  assert.equal(pendingCleanup.kind, 'ok');
  const pendingViews = pendingCleanup.kind === 'ok' ? pendingCleanup.webhooks : [];
  assert.equal(pendingViews.length, 1, 'cleanup without a credential resolver keeps the record for retry');
  assert.equal(pendingViews[0]?.status, 'cleanup_pending');
  assert.equal(pendingViews[0]?.lastError, 'credential_resolver_unconfigured');
  const withResolver = createVendorWebhookLifecycle({ pool, publicBaseUrl, fetchImpl: vendor.fetchImpl, credentialResolver: () => ({ accessToken: stripeAccessToken }) });
  assert.deepEqual(await withResolver.cleanup(org, 'vendor-down', actor), { kind: 'ok', webhooks: [] });
  assert.deepEqual(await withResolver.cleanup(org, 'no-such-flow', actor), { kind: 'ok', webhooks: [] });
  assert.deepEqual(await withResolver.cleanup(org, 'Not A Slug', actor), { kind: 'ok', webhooks: [] });

  const persisted = await persistedText(pool, org);
  for (const secret of [stripeAccessToken, stripeSigningSecret]) assert.equal(persisted.includes(secret), false, 'no raw secret reaches Postgres');
  assert.equal(JSON.stringify(stored[0]).includes(stripeSigningSecret), true, 'the secret reached only the store callback');
});

type AppDeps = Parameters<typeof createApp>[0];

function lifecycleApp(pool: Pool, org: string, vendor: ReturnType<typeof vendorHarness>, extra: Partial<AppDeps> = {}) {
  const token = `tok-lc-${randomUUID().slice(0, 8)}-${'q'.repeat(12)}`;
  const deps: AppDeps = {
    pool,
    publicBaseUrl,
    internalAuthSecret: internalSecret,
    ingressResolver: async () => null,
    ingressRateLimiter: roomyLimiter(),
    controlPlaneRateLimiter: roomyLimiter(),
    workflowStarter: { async startWorkflow() { throw new Error('unused'); } } as never,
    vendorWebhookFetch: vendor.fetchImpl,
    authResolver: createStaticTokenAuthResolver({ [token]: { orgId: org, actorId: 'admin-x', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] } }),
    ...extra,
  };
  const app = createApp(deps);
  return {
    app,
    token,
    view: async (slug: string): Promise<Json> => (await body(await app.request(`/v1/flows/${slug}/vendor-webhooks`, { headers: bearer(token) }))).webhooks[0],
    reconcile: (slug: string, payload: Json = {}) => app.request(`/v1/flows/${slug}/vendor-webhooks/reconcile`, { method: 'POST', headers: bearer(token), body: JSON.stringify(payload) }),
  };
}

const subscriptionOf = async (pool: Pool, org: string, slug: string): Promise<{ hash: string | null; ref: string | null }> => {
  const rows = await withOrgTx(pool, org, client => client.query<{ h: string | null; r: string | null }>(
    `SELECT s.subscription_token_hash AS h, s.webhook_secret_ref AS r FROM fl_trigger_subscriptions s JOIN fl_flows f ON f.id=s.flow_id
     WHERE f.slug=$1 AND s.trigger_kind='webhook' AND s.enabled=TRUE ORDER BY s.created_at DESC LIMIT 1`,
    [slug],
  ));
  return { hash: rows.rows[0]?.h ?? null, ref: rows.rows[0]?.r ?? null };
};

const stateOf = async (pool: Pool, org: string, key: string): Promise<Json | undefined> =>
  (await stateRows(pool, org)).rows.find(row => row.key === key)?.value_json;

const poolUrl = (pool: Pool): string => String((pool.options as { connectionString?: string }).connectionString);

const stripeCreds = (): Partial<AppDeps> => ({
  vendorCredentialResolver: async () => ({ accessToken: stripeAccessToken }),
  storeWebhookSecret: async () => undefined,
});

test('Postgres 18 API: reconcile leases are short org-scoped rows, so 40 concurrent reconciles never deadlock a tiny pool or hold a connection across vendor HTTP', async (t) => {
  const pool = await connectPool(t);
  if (!pool) return;
  const org = `org_w4ls_${randomUUID().slice(0, 8)}`;
  const vendor = vendorHarness();
  const { app, token, reconcile } = lifecycleApp(pool, org, vendor, stripeCreds());
  await createFlow(app, token, 'lease-flow');
  assert.equal((await publishVersion(app, token, webhookFlow('lease-flow', stripeTrigger(['invoice.paid'])))).status, 200);
  const actor = { actorId: 'lease-test', actorRole: 'admin' };
  const credentialResolver = async () => ({ accessToken: stripeAccessToken });
  const storeWebhookSecret = async () => undefined;

  const tiny = createPool(poolUrl(pool), { max: 3 });
  t.after(async () => { await tiny.end(); });
  const crowd = createVendorWebhookLifecycle({ pool: tiny, publicBaseUrl, fetchImpl: vendor.fetchImpl, credentialResolver, storeWebhookSecret });
  vendor.setDelay(25);
  const postsBefore = vendor.count('POST');
  const outcomes = await withDeadline(Promise.all(Array.from({ length: 40 }, () => crowd.reconcile(org, 'lease-flow', actor, { force: true }))), 45_000);
  vendor.setDelay(0);
  const kinds = outcomes.map(outcome => outcome.kind);
  assert.ok(kinds.every(kind => kind === 'ok' || kind === 'in_progress'), `only ok or in_progress outcomes: ${kinds.join(',')}`);
  const okCount = kinds.filter(kind => kind === 'ok').length;
  assert.ok(okCount >= 1, 'at least one reconcile completed');
  assert.ok(kinds.includes('in_progress'), 'contended reconciles returned in_progress instead of queueing');
  assert.equal(vendor.count('POST') - postsBefore, okCount, 'each completed forced reconcile registered exactly one webhook');
  assert.equal(tiny.waitingCount, 0);
  assert.equal(tiny.idleCount, tiny.totalCount, 'no pooled connection is left checked out');
  const leases = await withOrgTx(pool, org, client => client.query("SELECT key FROM fl_state_kv WHERE namespace='vendor:webhook_leases'"));
  assert.deepEqual(leases.rows, [], 'every lease was released');

  const solo = createPool(poolUrl(pool), { max: 1 });
  t.after(async () => { await solo.end(); });
  const single = createVendorWebhookLifecycle({ pool: solo, publicBaseUrl, fetchImpl: vendor.fetchImpl, credentialResolver, storeWebhookSecret });
  const release = vendor.hold();
  const callsBefore = vendor.calls.length;
  const first = single.reconcile(org, 'lease-flow', actor, { force: true });
  await vendor.waitForCalls(callsBefore + 1);
  const second = await withDeadline(single.reconcile(org, 'lease-flow', actor, { force: true }), 5_000);
  assert.deepEqual(second, { kind: 'in_progress' }, 'a one-connection pool still serves reconciles while another waits on the vendor');
  const http = await withDeadline(Promise.resolve(reconcile('lease-flow', { force: true })), 5_000);
  assert.equal(http.status, 409);
  assert.equal((await body(http)).error, 'reconcile_in_progress');
  release();
  assert.equal((await withDeadline(first, 10_000)).kind, 'ok');

  await withOrgTx(pool, org, client => client.query(
    "INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at) VALUES ($1,'vendor:webhook_leases','flow:lease-flow','{\"ownerId\":\"dead-owner\"}'::jsonb, now() - interval '5 seconds') ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,expires_at=EXCLUDED.expires_at",
    [org],
  ));
  assert.equal((await single.reconcile(org, 'lease-flow', actor)).kind, 'ok', 'an expired lease is taken over');
  await withOrgTx(pool, org, client => client.query(
    "INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at) VALUES ($1,'vendor:webhook_leases','flow:lease-flow','{\"ownerId\":\"live-owner\"}'::jsonb, now() + interval '30 seconds') ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,expires_at=EXCLUDED.expires_at",
    [org],
  ));
  assert.deepEqual(await single.reconcile(org, 'lease-flow', actor), { kind: 'in_progress' }, 'a live lease owned by someone else blocks the reconcile');
  const survivors = await withOrgTx(pool, org, client => client.query("SELECT value_json->>'ownerId' AS owner FROM fl_state_kv WHERE namespace='vendor:webhook_leases'"));
  assert.deepEqual(survivors.rows, [{ owner: 'live-owner' }], 'a reconcile never releases a lease it does not own');

  const forgedPath = `/internal/state/${org}/vendor:webhook_leases/flow:lease-flow`;
  const forgedBody = JSON.stringify({ value: { ownerId: 'forged' } });
  const forged = await app.request(forgedPath, {
    method: 'PUT',
    headers: { 'x-archway-org-id': org, 'x-archway-internal-signature': signInternalRequest('PUT', forgedPath, Buffer.from(forgedBody), internalSecret, Math.floor(Date.now() / 1000)) },
    body: forgedBody,
  });
  assert.equal(forged.status, 403, 'flow state writes cannot reach the lease namespace');
});

test('Postgres 18 API: a failed vendor delete of the superseded webhook never breaks the new webhook, and a failed create never touches the live one', async (t) => {
  const pool = await connectPool(t);
  if (!pool) return;
  const org = `org_w4sw_${randomUUID().slice(0, 8)}`;
  const vendor = vendorHarness();
  const { app, token, view, reconcile } = lifecycleApp(pool, org, vendor, stripeCreds());
  await createFlow(app, token, 'swap-flow');
  assert.equal((await publishVersion(app, token, webhookFlow('swap-flow', stripeTrigger(['invoice.paid'])))).status, 200);
  const first = await subscriptionOf(pool, org, 'swap-flow');
  assert.equal((await view('swap-flow')).externalId, 'we_1');

  vendor.setFailCreate(true);
  const failedCreate = await body(await reconcile('swap-flow', { force: true }));
  assert.equal(failedCreate.webhooks[0].status, 'vendor_error');
  assert.equal(failedCreate.webhooks[0].externalId, 'we_1', 'the live webhook stays registered');
  assert.deepEqual(await subscriptionOf(pool, org, 'swap-flow'), first, 'the live ingress token hash is untouched by a failed create');
  vendor.setFailCreate(false);

  vendor.setFailDelete(true);
  const forced = await body(await reconcile('swap-flow', { force: true }));
  assert.equal(forced.webhooks[0].status, 'active');
  assert.equal(forced.webhooks[0].externalId, 'we_2');
  assert.equal(forced.webhooks[0].lastError, 'stale_webhook_cleanup_failed');
  const second = await subscriptionOf(pool, org, 'swap-flow');
  assert.notEqual(second.hash, first.hash);
  assert.equal(second.hash, sha256Hex(tokenOf(vendor.lastCreateUrl('api.stripe.com'))), 'the subscription points at the new endpoint');
  const degraded = await stateOf(pool, org, 'stripe:swap-flow');
  assert.equal(degraded?.webhookId, 'we_2');
  assert.deepEqual(degraded?.staleWebhooks, [{ webhookId: 'we_1', profileSlug: 'billing-primary' }]);

  vendor.setFailDelete(false);
  const postsBefore = vendor.count('POST');
  const healed = await body(await reconcile('swap-flow'));
  assert.equal(healed.webhooks[0].externalId, 'we_2');
  assert.equal(healed.webhooks[0].lastError, null);
  assert.equal(vendor.count('POST'), postsBefore, 'cleaning a stale webhook creates nothing');
  assert.ok(vendor.calls.some(call => call.method === 'DELETE' && call.url.endsWith('/webhook_endpoints/we_1') && vendor.calls.indexOf(call) > 0), 'the stale endpoint was deleted on retry');
  assert.equal((await stateOf(pool, org, 'stripe:swap-flow'))?.staleWebhooks, undefined);
  assert.deepEqual(await subscriptionOf(pool, org, 'swap-flow'), second);
});

test('Postgres 18 API: when the signing secret cannot be stored and the rollback delete fails, the live endpoint stays tracked and the next reconcile deletes it', async (t) => {
  const pool = await connectPool(t);
  if (!pool) return;
  const org = `org_w4or_${randomUUID().slice(0, 8)}`;
  const vendor = vendorHarness();
  let storeFails = true;
  const { app, token, view, reconcile } = lifecycleApp(pool, org, vendor, {
    vendorCredentialResolver: async () => ({ accessToken: stripeAccessToken }),
    storeWebhookSecret: async (request: WebhookSecretStoreRequest) => {
      if (storeFails) throw new Error(`store rejected ${request.secret}`);
    },
  });
  await createFlow(app, token, 'orphan-flow');
  vendor.setFailDelete(true);
  assert.equal((await publishVersion(app, token, webhookFlow('orphan-flow', stripeTrigger(['invoice.paid'])))).status, 200);
  const orphaned = await view('orphan-flow');
  assert.equal(orphaned.status, 'cleanup_required');
  assert.equal(orphaned.externalId, 'we_1', 'the live endpoint id is kept for cleanup');
  assert.equal(orphaned.lastError, 'webhook_rollback_failed');
  assert.match(orphaned.targetUrl, /\/v1\/ingress\/webhooks\/sha256-[0-9a-f]{12}$/);
  const row = await stateOf(pool, org, 'stripe:orphan-flow');
  assert.equal(row?.vendor, 'stripe');
  assert.equal(row?.webhookId, 'we_1');
  assert.equal(row?.profileSlug, 'billing-primary');
  assert.equal(row?.status, 'cleanup_required');
  assert.equal((await subscriptionOf(pool, org, 'orphan-flow')).hash, null, 'the ingress token was never committed');

  storeFails = false;
  vendor.setFailDelete(false);
  const healed = await body(await reconcile('orphan-flow'));
  assert.equal(healed.webhooks.length, 1);
  assert.equal(healed.webhooks[0].status, 'active');
  assert.equal(healed.webhooks[0].externalId, 'we_2');
  assert.ok(vendor.calls.some(call => call.method === 'DELETE' && call.url.endsWith('/webhook_endpoints/we_1')), 'the orphaned endpoint was deleted');
  assert.equal((await stateOf(pool, org, 'stripe:orphan-flow'))?.staleWebhooks, undefined);

  storeFails = true;
  vendor.setFailDelete(true);
  await createFlow(app, token, 'orphan-gone');
  assert.equal((await publishVersion(app, token, webhookFlow('orphan-gone', stripeTrigger(['invoice.paid'])))).status, 200);
  assert.equal((await view('orphan-gone')).status, 'cleanup_required');
  vendor.setFailDelete(false);
  await withOrgTx(pool, org, client => client.query("UPDATE fl_flows SET status='inactive' WHERE slug='orphan-gone'"));
  const paused = await reconcile('orphan-gone');
  assert.equal(paused.status, 409);
  assert.deepEqual((await body(paused)).webhooks, []);
  assert.deepEqual((await stateRows(pool, org)).rows.filter(entry => entry.key === 'stripe:orphan-gone'), [], 'cleanup removed the orphaned endpoint and its record');
  const persisted = await persistedText(pool, org);
  assert.equal(persisted.includes(stripeSigningSecret), false);
});

test('Postgres 18 API: switching the Connect profile deletes the old webhook with the old profile credential and creates the new one with the new profile credential', async (t) => {
  const pool = await connectPool(t);
  if (!pool) return;
  const org = `org_w4pf_${randomUUID().slice(0, 8)}`;
  const vendor = vendorHarness();
  const tokens: Record<string, string | null> = {
    stripe_a: ['sk', 'live', 'a'.repeat(24)].join('_'),
    stripe_b: ['sk', 'live', 'b'.repeat(24)].join('_'),
    stripe_c: ['sk', 'live', 'c'.repeat(24)].join('_'),
  };
  const requests: VendorCredentialRequest[] = [];
  const { app, token, view, reconcile } = lifecycleApp(pool, org, vendor, {
    vendorCredentialResolver: async (request) => {
      requests.push(request);
      const accessToken = tokens[request.profileSlug];
      return accessToken ? { accessToken } : null;
    },
    storeWebhookSecret: async () => undefined,
  });
  await createFlow(app, token, 'profile-flow');
  assert.equal((await publishVersion(app, token, webhookFlow('profile-flow', stripeTrigger(['invoice.paid']), 'stripe_a'))).status, 200);
  assert.equal(vendor.calls.at(-1)?.authorization, `Bearer ${tokens.stripe_a}`);
  assert.equal((await stateOf(pool, org, 'stripe:profile-flow'))?.profileSlug, 'stripe_a');

  const callsBefore = vendor.calls.length;
  assert.equal((await publishVersion(app, token, webhookFlow('profile-flow', stripeTrigger(['invoice.paid']), 'stripe_b'))).status, 200);
  const switched = vendor.calls.slice(callsBefore);
  const createIndex = switched.findIndex(call => call.method === 'POST');
  const deleteIndex = switched.findIndex(call => call.method === 'DELETE');
  assert.ok(createIndex >= 0 && deleteIndex > createIndex, 'the new endpoint is registered before the old one is removed');
  assert.equal(switched[createIndex]?.authorization, `Bearer ${tokens.stripe_b}`, 'create used the new profile credential');
  assert.equal(switched[deleteIndex]?.authorization, `Bearer ${tokens.stripe_a}`, 'delete used the old profile credential');
  assert.ok(switched[deleteIndex]?.url.endsWith('/webhook_endpoints/we_1'));
  assert.ok(requests.some(request => request.profileSlug === 'stripe_a' && request.flowSlug === 'profile-flow'), 'the stored previous profile was resolved');
  const afterSwitch = await stateOf(pool, org, 'stripe:profile-flow');
  assert.equal(afterSwitch?.profileSlug, 'stripe_b');
  assert.equal(afterSwitch?.webhookId, 'we_2');
  assert.equal(afterSwitch?.staleWebhooks, undefined);

  const callsBeforeNoop = vendor.calls.length;
  assert.equal((await body(await reconcile('profile-flow'))).webhooks[0].status, 'active');
  assert.equal(vendor.calls.length, callsBeforeNoop, 'an in-sync profile makes no vendor call');

  tokens.stripe_b = null;
  assert.equal((await publishVersion(app, token, webhookFlow('profile-flow', stripeTrigger(['invoice.paid']), 'stripe_c'))).status, 200);
  const degraded = await view('profile-flow');
  assert.equal(degraded.status, 'active');
  assert.equal(degraded.externalId, 'we_3');
  assert.equal(degraded.lastError, 'stale_webhook_cleanup_failed');
  assert.deepEqual((await stateOf(pool, org, 'stripe:profile-flow'))?.staleWebhooks, [{ webhookId: 'we_2', profileSlug: 'stripe_b' }]);
  assert.equal(vendor.count('DELETE'), 1, 'no delete was attempted without the old profile credential');

  tokens.stripe_b = ['sk', 'live', 'b'.repeat(24)].join('_');
  const healed = await body(await reconcile('profile-flow'));
  assert.equal(healed.webhooks[0].lastError, null);
  const lastDelete = vendor.calls.filter(call => call.method === 'DELETE').at(-1);
  assert.equal(lastDelete?.authorization, `Bearer ${tokens.stripe_b}`, 'the stale webhook was removed with its own profile credential');
  assert.ok(lastDelete?.url.endsWith('/webhook_endpoints/we_2'));
  assert.equal((await stateOf(pool, org, 'stripe:profile-flow'))?.staleWebhooks, undefined);
});

test('Postgres 18 API: config apply reconciles created, updated and autoProvision-dropped flows without leaking tokens', async (t) => {
  const pool = await connectPool(t);
  if (!pool) return;
  const org = `org_w4ca_${randomUUID().slice(0, 8)}`;
  const vendor = vendorHarness();
  const { app, token } = lifecycleApp(pool, org, vendor, {
    ...stripeCreds(),
    vendorCredentialResolver: async (request) => ({ accessToken: request.vendor === 'github' ? githubAccessToken : stripeAccessToken }),
    webhookSecretResolver: (ref) => (ref === 'env:ARCHWAY_FLOWS_WH_GITHUB_LC' ? githubSigningSecret : null),
  });
  const apply = async (flows: Json[]): Promise<Json> => {
    const config = buildFlowsConfigEnvelope({ flows });
    const plan = await body(await app.request('/v1/config/plan', { method: 'POST', headers: bearer(token), body: JSON.stringify({ config }) }));
    const response = await app.request('/v1/config/apply', {
      method: 'POST',
      headers: bearer(token),
      body: JSON.stringify({ config, dry_run: false, expected_revision: plan.before_revision, plan_hash: plan.plan_hash }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return body(response);
  };
  const stripeDef = (events: string[]): Json => webhookFlow('cfg-stripe', stripeTrigger(events));
  const githubDef = (): Json => webhookFlow('cfg-github', githubTrigger(['issues']));

  const created = await apply([stripeDef(['invoice.paid'])]);
  assert.equal(created.vendor_webhooks.length, 1, 'a created flow is reconciled');
  assert.equal(created.vendor_webhooks[0].flow_slug, 'cfg-stripe');
  assert.equal(created.vendor_webhooks[0].webhooks[0].status, 'active');
  assert.equal(created.vendor_webhooks[0].webhooks[0].provider, 'stripe');
  assert.equal(vendor.count('POST'), 1);
  const createdToken = tokenOf(vendor.lastCreateUrl('api.stripe.com'));

  const updated = await apply([stripeDef(['invoice.paid', 'charge.failed']), githubDef()]);
  const bySlug = Object.fromEntries((updated.vendor_webhooks as Json[]).map(entry => [entry.flow_slug, entry.webhooks[0]]));
  assert.deepEqual(Object.keys(bySlug).sort(), ['cfg-github', 'cfg-stripe']);
  assert.deepEqual(bySlug['cfg-stripe'].events, ['charge.failed', 'invoice.paid'], 'an updated flow is re-registered with its new events');
  assert.equal(bySlug['cfg-github'].provider, 'github', 'a flow created by a later apply is registered');
  assert.equal(vendor.count('POST'), 3);
  assert.equal(vendor.count('DELETE'), 1, 'the superseded Stripe endpoint was removed');

  const deletesBefore = vendor.count('DELETE');
  const dropped = await apply([webhookFlow('cfg-stripe', { provider: 'stripe' }), githubDef()]);
  assert.equal(vendor.count('DELETE'), deletesBefore + 1, 'dropping autoProvision removes the vendor webhook');
  assert.deepEqual((await stateRows(pool, org)).rows.map(row => row.key), ['github:cfg-github']);
  assert.equal(JSON.stringify(dropped.vendor_webhooks ?? []).includes('cfg-stripe'), false);

  const allResponses = JSON.stringify([created, updated, dropped]);
  for (const secret of [createdToken, tokenOf(vendor.lastCreateUrl('api.github.com')), stripeAccessToken, githubAccessToken, stripeSigningSecret, githubSigningSecret]) {
    assert.equal(allResponses.includes(secret), false, 'the apply response never carries a token or secret');
  }
  assert.equal(allResponses.includes('flw_'), false);
});

test('Postgres 18 API: GitHub and Linear webhooks require a resolvable signing secret and Zendesk signing secrets are captured and stored', async (t) => {
  const pool = await connectPool(t);
  if (!pool) return;
  const org = `org_w4sg_${randomUUID().slice(0, 8)}`;
  const vendor = vendorHarness();
  const stored: WebhookSecretStoreRequest[] = [];
  let resolvable = false;
  const vendorCredentialResolver = async (request: VendorCredentialRequest) => ({
    accessToken: request.vendor === 'github' ? githubAccessToken : request.vendor === 'linear' ? ['lin', 'api', 'h'.repeat(24)].join('_') : request.vendor === 'zendesk' ? 'zendesk-oauth-access-token-0001' : stripeAccessToken,
  });
  const secretFor = (ref: string): string | null => {
    if (!resolvable) return null;
    if (ref === 'env:ARCHWAY_FLOWS_WH_GITHUB_LC') return githubSigningSecret;
    if (ref === 'env:ARCHWAY_FLOWS_WH_LINEAR_LC') return linearSigningSecret;
    return null;
  };
  const { app, token, view, reconcile } = lifecycleApp(pool, org, vendor, {
    vendorCredentialResolver,
    webhookSecretResolver: secretFor,
    storeWebhookSecret: async (request: WebhookSecretStoreRequest) => { stored.push(request); },
  });
  const noResolver = lifecycleApp(pool, org, vendor, { vendorCredentialResolver });
  const linearTrigger = (): Json => ({ provider: 'linear', autoProvision: true, vendorWebhook: { events: ['Issue'], webhookSecretRef: 'env:ARCHWAY_FLOWS_WH_LINEAR_LC' } });
  const zendeskTrigger = (): Json => ({ provider: 'zendesk', autoProvision: true, vendorWebhook: { events: ['zen:event-type:ticket.created'], account: 'acme', webhookSecretRef: 'env:ARCHWAY_FLOWS_WH_ZENDESK_LC' } });

  for (const slug of ['sig-github', 'sig-linear']) await createFlow(app, token, slug);
  assert.equal((await publishVersion(app, token, webhookFlow('sig-github', githubTrigger(['issues'])))).status, 200);
  assert.equal((await publishVersion(app, token, webhookFlow('sig-linear', linearTrigger()))).status, 200);
  for (const slug of ['sig-github', 'sig-linear']) {
    const missing = await view(slug);
    assert.equal(missing.status, 'signing_secret_missing', `${slug} is never active without a signing secret`);
    assert.equal(missing.externalId, null);
    assert.equal(missing.lastError, 'signing_secret_missing');
  }
  assert.equal(vendor.calls.length, 0, 'no unsigned webhook was created at the vendor');
  const unwired = await body(await noResolver.reconcile('sig-github'));
  assert.equal(unwired.webhooks[0].status, 'signing_secret_missing', 'an unconfigured secret resolver also fails closed');
  assert.equal(vendor.calls.length, 0);

  resolvable = true;
  for (const slug of ['sig-github', 'sig-linear']) assert.equal((await body(await reconcile(slug))).webhooks[0].status, 'active');
  const githubCreate = vendor.calls.find(call => call.url.includes('api.github.com') && call.method === 'POST');
  assert.equal((JSON.parse(githubCreate!.body!) as Json).config.secret, githubSigningSecret);
  const linearCreate = vendor.calls.find(call => call.url.includes('api.linear.app') && call.method === 'POST');
  assert.equal((JSON.parse(linearCreate!.body!) as Json).variables.input.secret, linearSigningSecret);
  assert.equal(stored.length, 0, 'user-supplied signing secrets are never copied into the secret store');

  await createFlow(app, token, 'sig-zendesk');
  assert.equal((await publishVersion(app, token, webhookFlow('sig-zendesk', zendeskTrigger()))).status, 200);
  const zendesk = await view('sig-zendesk');
  assert.equal(zendesk.status, 'active');
  assert.equal(zendesk.provider, 'zendesk');
  assert.deepEqual(stored.map(entry => ({ vendor: entry.vendor, flowSlug: entry.flowSlug, secret: entry.secret })), [{ vendor: 'zendesk', flowSlug: 'sig-zendesk', secret: zendeskSigningSecret }]);
  assert.ok(vendor.calls.some(call => call.method === 'GET' && call.url.startsWith('https://acme.zendesk.com/api/v2/webhooks/') && call.url.endsWith('/signing_secret')), 'the Zendesk signing secret endpoint was read');

  vendor.setZendeskSecret('inline');
  assert.equal((await body(await reconcile('sig-zendesk', { force: true }))).webhooks[0].status, 'active');
  assert.equal(stored.length, 2, 'an inline create response secret is captured as well');
  assert.equal(stored[1]?.secret, zendeskSigningSecret);

  vendor.setZendeskSecret('none');
  const deletesBefore = vendor.count('DELETE');
  const failed = await body(await reconcile('sig-zendesk', { force: true }));
  assert.equal(failed.webhooks[0].status, 'signing_secret_missing', 'a Zendesk webhook is never active without a verified signing secret');
  assert.equal(vendor.count('DELETE'), deletesBefore + 1, 'the unusable Zendesk endpoint was rolled back');
  assert.equal(stored.length, 2);

  const noStore = lifecycleApp(pool, org, vendor, { vendorCredentialResolver, webhookSecretResolver: secretFor });
  await createFlow(noStore.app, noStore.token, 'sig-zendesk-nostore');
  assert.equal((await publishVersion(noStore.app, noStore.token, webhookFlow('sig-zendesk-nostore', zendeskTrigger()))).status, 200);
  assert.equal((await noStore.view('sig-zendesk-nostore')).status, 'secret_store_unconfigured');

  const persisted = await persistedText(pool, org);
  for (const secret of [githubSigningSecret, linearSigningSecret, zendeskSigningSecret]) assert.equal(persisted.includes(secret), false);
});

const bindingRow = (credentialRef: string | undefined, enabled = true): Json => ({
  url: 'https://connect.archway.example/mcp',
  authKind: 'header_ref',
  displayName: 'Vendor binding',
  enabled,
  lastStatus: 'unknown',
  ...(credentialRef === undefined ? {} : { credentialRef }),
});

const putBinding = (pool: Pool, org: string, profile: string, value: Json) => withOrgTx(pool, org, client => client.query(
  `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at) VALUES ($1,'_connect_bindings',$2,$3,NULL)
   ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json`,
  [org, profile, JSON.stringify(value)],
));

test('Postgres 18 API: the vendor webhook runtime resolves only allow-listed Connect credentials and stays org scoped', async (t) => {
  const pool = await connectPool(t);
  if (!pool) return;
  const suffix = randomUUID().slice(0, 8);
  const orgA = `org_w4rc_a_${suffix}`;
  const orgB = `org_w4rc_b_${suffix}`;
  const connectToken = ['connect', 'managed', 'j'.repeat(24)].join('_');
  const env = {
    ARCHWAY_FLOWS_VENDOR_STRIPE_MAIN: stripeAccessToken,
    ARCHWAY_FLOWS_VENDOR_OTHER: githubAccessToken,
    ARCHWAY_FLOWS_WH_PLAIN: 'not-a-vendor-credential',
    PATH: '/usr/bin',
    ARCHWAY_FLOWS_CONNECT_SECRETS_JSON: JSON.stringify({ [orgA]: { 'connect:profile-a/api_key': connectToken, 'connect:other-profile/api_key': connectToken } }),
  };
  const runtime = createVendorWebhookRuntime({ pool, env });
  const bad = createVendorWebhookRuntime({ pool, env: { ...env, ARCHWAY_FLOWS_CONNECT_SECRETS_JSON: '{not json' } });
  await putBinding(pool, orgA, 'stripe-env', bindingRow('env:ARCHWAY_FLOWS_VENDOR_STRIPE_MAIN'));
  await putBinding(pool, orgA, 'profile-a', bindingRow('connect:profile-a/api_key'));
  await putBinding(pool, orgA, 'bad-path', bindingRow('env:PATH'));
  await putBinding(pool, orgA, 'bad-wh', bindingRow('env:ARCHWAY_FLOWS_WH_PLAIN'));
  await putBinding(pool, orgA, 'disabled', bindingRow('env:ARCHWAY_FLOWS_VENDOR_STRIPE_MAIN', false));
  await putBinding(pool, orgA, 'no-ref', bindingRow(undefined));
  await putBinding(pool, orgB, 'profile-a', bindingRow('connect:profile-a/api_key'));
  const resolve = (orgId: string, profileSlug: string, credentialRef?: string, rt = runtime) =>
    rt.credentialResolver({ orgId, profileSlug, vendor: 'stripe', flowSlug: 'any-flow', ...(credentialRef === undefined ? {} : { credentialRef }) });

  assert.deepEqual(await resolve(orgA, 'stripe-env'), { accessToken: stripeAccessToken, credentialRef: 'env:ARCHWAY_FLOWS_VENDOR_STRIPE_MAIN' });
  assert.deepEqual(await resolve(orgA, 'profile-a'), { accessToken: connectToken, credentialRef: 'connect:profile-a/api_key' });
  assert.deepEqual(await resolve(orgA, 'profile-a', 'connect:profile-a/api_key'), { accessToken: connectToken, credentialRef: 'connect:profile-a/api_key' });
  assert.equal(await resolve(orgA, 'profile-a', 'connect:other-profile/api_key'), null, 'a ref cannot borrow another profile');
  assert.equal(await resolve(orgA, 'stripe-env', 'env:ARCHWAY_FLOWS_VENDOR_OTHER'), null, 'a flow cannot pick an env credential its binding does not own');
  assert.equal(await resolve(orgA, 'stripe-env', 'env:ARCHWAY_FLOWS_VENDOR_OTHER', undefined), null);
  assert.equal(await runtime.credentialResolver({ orgId: orgA, profileSlug: 'stripe-env', vendor: 'stripe', flowSlug: 'any-flow', credentialRef: 'env:PATH', fromState: true }), null, 'a stored reference is still limited to vendor credential variables');
  assert.equal(await resolve(orgA, 'bad-path'), null, 'arbitrary environment variables are never readable');
  assert.equal(await resolve(orgA, 'bad-wh'), null, 'webhook secret variables are not vendor credentials');
  assert.equal(await resolve(orgA, 'disabled'), null);
  assert.equal(await resolve(orgA, 'no-ref'), null);
  assert.equal(await resolve(orgA, 'missing-profile'), null);
  assert.equal(await resolve(orgB, 'stripe-env'), null, 'another org has no such binding');
  assert.equal(await resolve(orgB, 'profile-a'), null, 'the Connect secrets map is org scoped');
  assert.deepEqual(await resolve(orgA, 'stripe-env', undefined, bad), { accessToken: stripeAccessToken, credentialRef: 'env:ARCHWAY_FLOWS_VENDOR_STRIPE_MAIN' }, 'a malformed secrets map never breaks env credentials');
  assert.equal(await resolve(orgA, 'profile-a', undefined, bad), null);
});

test('Postgres 18 API: vendor signing secrets are AES-256-GCM sealed in Postgres, isolated by org, and unusable without the keyring', async (t) => {
  const pool = await connectPool(t);
  if (!pool) return;
  const suffix = randomUUID().slice(0, 8);
  const orgA = `org_w4rs_a_${suffix}`;
  const orgB = `org_w4rs_b_${suffix}`;
  const keyring = { primaryKeyId: 'kid-one', keys: { 'kid-one': ['keyring', randomUUID(), randomUUID()].join('-') } };
  const otherKeyring = { primaryKeyId: 'kid-one', keys: { 'kid-one': ['keyring', randomUUID(), randomUUID()].join('-') } };
  const fallback = (ref: string): string | null => (ref === 'env:ARCHWAY_FLOWS_WH_FALLBACK' ? githubSigningSecret : null);
  const runtime = createVendorWebhookRuntime({ pool, env: {}, callbackEncryptionKeyring: keyring, fallbackWebhookSecretResolver: fallback });
  assert.equal(runtime.secretStoreConfigured, true);

  const ref = await runtime.storeWebhookSecret({ orgId: orgA, vendor: 'stripe', flowSlug: 'sealed-flow', webhookSecretRef: 'env:ARCHWAY_FLOWS_WH_STRIPE_LC', secret: stripeSigningSecret });
  assert.match(String(ref), /^enc_kv:whs_[A-Za-z0-9_-]{24}$/);
  const key = String(ref).slice('enc_kv:'.length);
  const rows = await withOrgTx(pool, orgA, client => client.query<{ namespace: string; key: string; t: string }>("SELECT namespace, key, value_json::text AS t FROM fl_state_kv WHERE namespace='vendor:webhook_secrets'"));
  assert.equal(rows.rows.length, 1);
  assert.equal(rows.rows[0]?.key, key);
  assert.equal(rows.rows[0]?.t.includes(stripeSigningSecret), false, 'the raw secret is never stored');
  const envelope = JSON.parse(rows.rows[0]!.t) as Json;
  assert.deepEqual(Object.keys(envelope).sort(), ['flowSlug', 'secret_ct', 'secret_iv', 'secret_kid', 'secret_tag', 'v', 'vendor']);
  assert.equal(envelope.secret_kid, 'kid-one');
  assert.equal(envelope.vendor, 'stripe');
  const everything = await withOrgTx(pool, orgA, client => client.query<{ t: string }>("SELECT to_jsonb(k)::text AS t FROM fl_state_kv k"));
  assert.equal(everything.rows.some(row => row.t.includes(stripeSigningSecret)), false);

  assert.equal(await runtime.webhookSecretResolver(String(ref), orgA), stripeSigningSecret, 'the secret round-trips inside its org');
  assert.equal(await runtime.webhookSecretResolver(String(ref), orgB), null, 'another org cannot read or decrypt it');
  const foreign = await withOrgTx(pool, orgB, client => client.query("SELECT 1 FROM fl_state_kv WHERE namespace='vendor:webhook_secrets'"));
  assert.equal(foreign.rows.length, 0, 'row level security hides the sealed secret from other orgs');
  const wrongKey = createVendorWebhookRuntime({ pool, env: {}, callbackEncryptionKeyring: otherKeyring });
  assert.equal(await wrongKey.webhookSecretResolver(String(ref), orgA), null, 'a different keyring cannot decrypt it');
  assert.equal(await runtime.webhookSecretResolver('enc_kv:whs_missing_missing_missing', orgA), null);
  assert.equal(await runtime.webhookSecretResolver('enc_kv:../../etc', orgA), null);

  await withOrgTx(pool, orgA, client => client.query(
    "INSERT INTO fl_state_kv (org_id,namespace,key,value_json) SELECT org_id,namespace,'whs_copied_copied_copied_1',value_json FROM fl_state_kv WHERE namespace='vendor:webhook_secrets' AND key=$1",
    [key],
  ));
  assert.equal(await runtime.webhookSecretResolver('enc_kv:whs_copied_copied_copied_1', orgA), null, 'a sealed secret is bound to its own key');

  assert.equal(await runtime.webhookSecretResolver('env:ARCHWAY_FLOWS_WH_FALLBACK', orgA), githubSigningSecret, 'non-sealed refs use the env resolver');
  assert.equal(await runtime.webhookSecretResolver('env:ARCHWAY_FLOWS_WH_UNKNOWN', orgA), null);

  const unconfigured = createVendorWebhookRuntime({ pool, env: {} });
  assert.equal(unconfigured.secretStoreConfigured, false);
  await assert.rejects(
    async () => unconfigured.storeWebhookSecret({ orgId: orgA, vendor: 'stripe', flowSlug: 'sealed-flow', webhookSecretRef: 'env:ARCHWAY_FLOWS_WH_STRIPE_LC', secret: stripeSigningSecret }),
    (error: unknown) => error instanceof VendorWebhookError && error.code === 'secret_store_unconfigured',
  );
  assert.equal(await unconfigured.webhookSecretResolver(String(ref), orgA), null);
  const untouched = await withOrgTx(pool, orgA, client => client.query("SELECT count(*)::int AS n FROM fl_state_kv WHERE namespace='vendor:webhook_secrets'"));
  assert.equal(untouched.rows[0]?.n, 2, 'a failed store writes nothing');
});

test('Postgres 18 API: lifecycle provisioning with the production runtime keeps only the sealed secret reference in Postgres', async (t) => {
  const pool = await connectPool(t);
  if (!pool) return;
  const org = `org_w4re_${randomUUID().slice(0, 8)}`;
  const vendor = vendorHarness();
  const keyring = { primaryKeyId: 'kid-e2e', keys: { 'kid-e2e': ['keyring', randomUUID(), randomUUID()].join('-') } };
  const runtime = createVendorWebhookRuntime({ pool, env: { ARCHWAY_FLOWS_VENDOR_STRIPE_MAIN: stripeAccessToken }, callbackEncryptionKeyring: keyring });
  await putBinding(pool, org, 'billing-primary', bindingRow('env:ARCHWAY_FLOWS_VENDOR_STRIPE_MAIN'));
  const { app, token, view, reconcile } = lifecycleApp(pool, org, vendor, {
    vendorCredentialResolver: runtime.credentialResolver,
    storeWebhookSecret: runtime.storeWebhookSecret,
    webhookSecretResolver: runtime.webhookSecretResolver,
  });
  await createFlow(app, token, 'runtime-flow');
  assert.equal((await publishVersion(app, token, webhookFlow('runtime-flow', stripeTrigger(['invoice.paid'])))).status, 200);
  assert.equal((await view('runtime-flow')).status, 'active');
  assert.equal(vendor.calls.at(-1)?.authorization, `Bearer ${stripeAccessToken}`, 'the Connect binding credential reached the vendor');
  const subscription = await subscriptionOf(pool, org, 'runtime-flow');
  assert.match(String(subscription.ref), /^enc_kv:whs_/);
  assert.equal(await runtime.webhookSecretResolver(String(subscription.ref), org), stripeSigningSecret, 'ingress verification resolves the sealed secret');
  assert.equal((await stateOf(pool, org, 'stripe:runtime-flow'))?.secretRef, subscription.ref);
  const callsBefore = vendor.calls.length;
  assert.equal((await body(await reconcile('runtime-flow'))).webhooks[0].status, 'active');
  assert.equal(vendor.calls.length, callsBefore, 'a sealed secret reference keeps the webhook in sync');
  const persisted = await persistedText(pool, org);
  for (const secret of [stripeSigningSecret, stripeAccessToken]) assert.equal(persisted.includes(secret), false);

  const forgedPath = `/internal/state/${org}/vendor:webhook_secrets/${String(subscription.ref).slice('enc_kv:'.length)}`;
  const forgedBody = JSON.stringify({ value: { secret_ct: 'forged' } });
  const forged = await app.request(forgedPath, {
    method: 'PUT',
    headers: { 'x-archway-org-id': org, 'x-archway-internal-signature': signInternalRequest('PUT', forgedPath, Buffer.from(forgedBody), internalSecret, Math.floor(Date.now() / 1000)) },
    body: forgedBody,
  });
  assert.equal(forged.status, 403, 'flow state writes cannot reach the sealed secret namespace');
});

test('Postgres 18 API: a publish that lands while an earlier version is reconciling still ends with an active webhook for the new version and reports the busy reconcile', async (t) => {
  const pool = await connectPool(t);
  if (!pool) return;
  const org = `org_w4rc_${randomUUID().slice(0, 8)}`;
  const vendor = vendorHarness();
  const { app, token, view } = lifecycleApp(pool, org, vendor, stripeCreds());
  await createFlow(app, token, 'race-flow');
  const first = await app.request('/v1/flows/race-flow/versions', { method: 'POST', headers: bearer(token), body: JSON.stringify(webhookFlow('race-flow', stripeTrigger(['invoice.paid']))) });
  assert.equal(first.status, 201);
  const release = vendor.hold();
  const publishV1 = app.request('/v1/flows/race-flow/publish', { method: 'POST', headers: bearer(token), body: '{}' });
  await vendor.waitForCalls(1);
  assert.equal(vendor.calls[0]?.method, 'POST', 'the first reconcile is creating its vendor webhook');

  const publishV2 = await publishVersion(app, token, webhookFlow('race-flow', stripeTrigger(['charge.failed', 'invoice.paid'])));
  assert.equal(publishV2.status, 200);
  const v2Body = await body(publishV2);
  assert.equal(v2Body.vendor_webhook_reconcile, 'in_progress', 'a publish that meets a busy reconcile says so');
  assert.equal(v2Body.vendor_webhooks, undefined);

  release();
  const v1Response = await withDeadline(Promise.resolve(publishV1), 20_000);
  assert.equal(v1Response.status, 200);
  const v1Body = await body(v1Response);
  assert.equal(v1Body.vendor_webhook_reconcile, undefined);

  const state = await stateOf(pool, org, 'stripe:race-flow');
  assert.equal(state?.status, 'active');
  assert.ok(state?.webhookId, 'the new version has a live vendor webhook');
  assert.deepEqual(state?.events, ['charge.failed', 'invoice.paid'], 'the webhook follows the active version');
  const subscription = await subscriptionOf(pool, org, 'race-flow');
  assert.equal(subscription.hash, sha256Hex(tokenOf(vendor.lastCreateUrl('api.stripe.com'))), 'ingress resolves the token registered for the active version');
  assert.equal(state?.targetUrl, `${publicBaseUrl}/v1/ingress/webhooks/sha256-${String(subscription.hash).slice(0, 12)}`);
  assert.equal(vendor.count('POST'), 2);
  assert.equal(vendor.count('DELETE'), 1, 'the endpoint created for the superseded version was removed');
  assert.equal((await view('race-flow')).externalId, state?.webhookId);
});

test('Postgres 18 API: config apply reports busy and failing reconciles instead of dropping them', async (t) => {
  const pool = await connectPool(t);
  if (!pool) return;
  const org = `org_w4ca_${randomUUID().slice(0, 8)}`;
  const vendor = vendorHarness();
  const { app, token } = lifecycleApp(pool, org, vendor, stripeCreds());
  const flow = webhookFlow('apply-flow', stripeTrigger(['invoice.paid']));
  const envelope = buildFlowsConfigEnvelope({ flows: [flow] });
  const apply = async (config: unknown, prune = false): Promise<Json> => {
    const plan = await body(await app.request('/v1/config/plan', { method: 'POST', headers: bearer(token), body: JSON.stringify({ config, prune }) }));
    const applied = await app.request('/v1/config/apply', {
      method: 'POST',
      headers: bearer(token),
      body: JSON.stringify({ config, dry_run: false, prune, expected_revision: plan.before_revision, plan_hash: plan.plan_hash }),
    });
    assert.equal(applied.status, 200, await applied.clone().text());
    return body(applied);
  };
  await withOrgTx(pool, org, client => client.query(
    "INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at) VALUES ($1,'vendor:webhook_leases','flow:apply-flow','{\"ownerId\":\"someone-else\"}'::jsonb, now() + interval '30 seconds')",
    [org],
  ));
  const busy = await apply(envelope);
  assert.deepEqual(busy.vendor_webhooks, [{ flow_slug: 'apply-flow', webhooks: [], reconcile: 'in_progress', in_progress: true }]);
  assert.equal(vendor.calls.length, 0);
  await withOrgTx(pool, org, client => client.query("DELETE FROM fl_state_kv WHERE namespace='vendor:webhook_leases'"));

  const failing = createApp({
    pool,
    publicBaseUrl,
    internalAuthSecret: internalSecret,
    ingressResolver: async () => null,
    ingressRateLimiter: roomyLimiter(),
    controlPlaneRateLimiter: roomyLimiter(),
    workflowStarter: { async startWorkflow() { throw new Error('unused'); } } as never,
    vendorWebhookFetch: vendor.fetchImpl,
    vendorCredentialResolver: async () => { throw new Error(`resolver exploded ${stripeAccessToken}`); },
    storeWebhookSecret: async () => undefined,
    authResolver: createStaticTokenAuthResolver({ [token]: { orgId: org, actorId: 'admin-x', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] } }),
  });
  const changed = buildFlowsConfigEnvelope({ flows: [webhookFlow('apply-flow', stripeTrigger(['invoice.paid', 'charge.failed']))] });
  const plan = await body(await failing.request('/v1/config/plan', { method: 'POST', headers: bearer(token), body: JSON.stringify({ config: changed, prune: false }) }));
  const degraded = await failing.request('/v1/config/apply', {
    method: 'POST',
    headers: bearer(token),
    body: JSON.stringify({ config: changed, dry_run: false, prune: false, expected_revision: plan.before_revision, plan_hash: plan.plan_hash }),
  });
  assert.equal(degraded.status, 200);
  const degradedBody = await body(degraded);
  assert.equal(degradedBody.vendor_webhooks[0].flow_slug, 'apply-flow');
  assert.equal(degradedBody.vendor_webhooks[0].webhooks[0].status, 'credential_unavailable');
  assert.equal(JSON.stringify(degradedBody).includes(stripeAccessToken), false);

  const settled = await apply(envelope);
  assert.equal(settled.vendor_webhooks[0].webhooks[0].status, 'active');

  vendor.setFailDelete(true);
  const prunedBody = await apply(buildFlowsConfigEnvelope({ flows: [] }), true);
  const pruneEntry = (prunedBody.vendor_webhooks as Json[]).find(entry => entry.flow_slug === 'apply-flow');
  assert.ok(pruneEntry, 'a prune whose vendor delete failed is reported');
  assert.equal(pruneEntry.pruned, true);
  assert.equal(pruneEntry.webhooks[0].status, 'cleanup_pending');
  assert.equal(pruneEntry.webhooks[0].lastError, 'vendor_delete_failed_500');
  assert.equal(JSON.stringify(prunedBody).includes(stripeAccessToken), false);
});

test('Postgres 18 API: re-pointing a Connect binding credential is drift, the old webhook is deleted with the old credential and the new one is created with the new credential', async (t) => {
  const pool = await connectPool(t);
  if (!pool) return;
  const org = `org_w4cr_${randomUUID().slice(0, 8)}`;
  const vendor = vendorHarness();
  const tokenA = ['sk', 'live', 'p'.repeat(24)].join('_');
  const tokenB = ['sk', 'live', 'q'.repeat(24)].join('_');
  const keyring = { primaryKeyId: 'kid-rp', keys: { 'kid-rp': ['keyring', randomUUID(), randomUUID()].join('-') } };
  const runtime = createVendorWebhookRuntime({ pool, env: { ARCHWAY_FLOWS_VENDOR_ACCT_A: tokenA, ARCHWAY_FLOWS_VENDOR_ACCT_B: tokenB }, callbackEncryptionKeyring: keyring });
  await putBinding(pool, org, 'billing-primary', bindingRow('env:ARCHWAY_FLOWS_VENDOR_ACCT_A'));
  const { app, token, view, reconcile } = lifecycleApp(pool, org, vendor, {
    vendorCredentialResolver: runtime.credentialResolver,
    storeWebhookSecret: runtime.storeWebhookSecret,
    deleteWebhookSecret: runtime.deleteWebhookSecret,
    webhookSecretResolver: runtime.webhookSecretResolver,
  });
  await createFlow(app, token, 'repoint-flow');
  assert.equal((await publishVersion(app, token, webhookFlow('repoint-flow', stripeTrigger(['invoice.paid'])))).status, 200);
  assert.equal(vendor.calls.at(-1)?.authorization, `Bearer ${tokenA}`);
  const first = await stateOf(pool, org, 'stripe:repoint-flow');
  assert.equal(first?.credentialRef, 'env:ARCHWAY_FLOWS_VENDOR_ACCT_A', 'the credential reference behind the binding is recorded');
  assert.equal(first?.profileSlug, 'billing-primary');

  const callsBefore = vendor.calls.length;
  assert.equal((await body(await reconcile('repoint-flow'))).webhooks[0].status, 'active');
  assert.equal(vendor.calls.length, callsBefore, 'an unchanged binding is in sync');

  await putBinding(pool, org, 'billing-primary', bindingRow('env:ARCHWAY_FLOWS_VENDOR_ACCT_B'));
  const repointed = await body(await reconcile('repoint-flow'));
  assert.equal(repointed.webhooks[0].status, 'active');
  const changes = vendor.calls.slice(callsBefore);
  const createIndex = changes.findIndex(call => call.method === 'POST');
  const deleteIndex = changes.findIndex(call => call.method === 'DELETE');
  assert.ok(createIndex >= 0 && deleteIndex > createIndex, 'the new endpoint is created before the old one is removed');
  assert.equal(changes[createIndex]?.authorization, `Bearer ${tokenB}`, 'the new webhook uses the new credential');
  assert.equal(changes[deleteIndex]?.authorization, `Bearer ${tokenA}`, 'the old webhook is deleted with the old credential');
  assert.ok(changes[deleteIndex]?.url.endsWith(`/webhook_endpoints/${String(first?.webhookId)}`));
  const second = await stateOf(pool, org, 'stripe:repoint-flow');
  assert.equal(second?.credentialRef, 'env:ARCHWAY_FLOWS_VENDOR_ACCT_B');
  assert.equal(second?.staleWebhooks, undefined);
  assert.equal((await view('repoint-flow')).externalId, second?.webhookId);

  const callsAfter = vendor.calls.length;
  assert.equal((await body(await reconcile('repoint-flow'))).webhooks[0].status, 'active');
  assert.equal(vendor.calls.length, callsAfter, 'the new credential is in sync');

  await withOrgTx(pool, org, client => client.query(
    "UPDATE fl_state_kv SET value_json = value_json - 'credentialRef' WHERE namespace='_vendor_webhooks' AND key='stripe:repoint-flow'",
  ));
  assert.equal((await body(await reconcile('repoint-flow'))).webhooks[0].status, 'active');
  assert.equal(vendor.calls.length, callsAfter, 'a state row from before credential tracking is backfilled without touching the vendor');
  assert.equal((await stateOf(pool, org, 'stripe:repoint-flow'))?.credentialRef, 'env:ARCHWAY_FLOWS_VENDOR_ACCT_B');
  const persisted = await persistedText(pool, org);
  for (const secret of [tokenA, tokenB, stripeSigningSecret]) assert.equal(persisted.includes(secret), false);
});

test('Postgres 18 API: five provisions and a cleanup leave no orphaned sealed signing secrets', async (t) => {
  const pool = await connectPool(t);
  if (!pool) return;
  const org = `org_w4gc_${randomUUID().slice(0, 8)}`;
  const vendor = vendorHarness();
  const keyring = { primaryKeyId: 'kid-gc', keys: { 'kid-gc': ['keyring', randomUUID(), randomUUID()].join('-') } };
  const runtime = createVendorWebhookRuntime({ pool, env: { ARCHWAY_FLOWS_VENDOR_STRIPE_MAIN: stripeAccessToken }, callbackEncryptionKeyring: keyring });
  await putBinding(pool, org, 'billing-primary', bindingRow('env:ARCHWAY_FLOWS_VENDOR_STRIPE_MAIN'));
  const { app, token, reconcile } = lifecycleApp(pool, org, vendor, {
    vendorCredentialResolver: runtime.credentialResolver,
    storeWebhookSecret: runtime.storeWebhookSecret,
    deleteWebhookSecret: runtime.deleteWebhookSecret,
    webhookSecretResolver: runtime.webhookSecretResolver,
  });
  const sealedRows = async (): Promise<string[]> => (await withOrgTx(pool, org, client => client.query<{ key: string }>("SELECT key FROM fl_state_kv WHERE namespace='vendor:webhook_secrets' ORDER BY key"))).rows.map(row => row.key);
  await createFlow(app, token, 'gc-flow');
  assert.equal((await publishVersion(app, token, webhookFlow('gc-flow', stripeTrigger(['invoice.paid'])))).status, 200);
  for (let provision = 2; provision <= 5; provision += 1) {
    assert.equal((await body(await reconcile('gc-flow', { force: true }))).webhooks[0].status, 'active');
    assert.equal((await sealedRows()).length, 1, `only the live secret remains after provision ${provision}`);
  }
  assert.equal(vendor.count('POST'), 5);
  const live = await stateOf(pool, org, 'stripe:gc-flow');
  assert.equal(`enc_kv:${(await sealedRows())[0]}`, live?.secretRef);
  assert.equal((await subscriptionOf(pool, org, 'gc-flow')).ref, live?.secretRef);

  await withOrgTx(pool, org, client => client.query("UPDATE fl_flows SET status='inactive' WHERE slug='gc-flow'"));
  assert.equal((await reconcile('gc-flow')).status, 409);
  assert.deepEqual(await sealedRows(), [], 'cleanup removes the last sealed secret');
  assert.equal(await stateOf(pool, org, 'stripe:gc-flow'), undefined);
});

test('Postgres 18 API: a signing secret stored for a webhook whose commit fails is discarded with the rolled back endpoint', async (t) => {
  const pool = await connectPool(t);
  if (!pool) return;
  const org = `org_w4gr_${randomUUID().slice(0, 8)}`;
  const vendor = vendorHarness();
  const keyring = { primaryKeyId: 'kid-gr', keys: { 'kid-gr': ['keyring', randomUUID(), randomUUID()].join('-') } };
  const runtime = createVendorWebhookRuntime({ pool, env: { ARCHWAY_FLOWS_VENDOR_STRIPE_MAIN: stripeAccessToken }, callbackEncryptionKeyring: keyring });
  await putBinding(pool, org, 'billing-primary', bindingRow('env:ARCHWAY_FLOWS_VENDOR_STRIPE_MAIN'));
  const { app, token } = lifecycleApp(pool, org, vendor, {
    vendorCredentialResolver: runtime.credentialResolver,
    storeWebhookSecret: runtime.storeWebhookSecret,
    deleteWebhookSecret: runtime.deleteWebhookSecret,
    webhookSecretResolver: runtime.webhookSecretResolver,
  });
  await createFlow(app, token, 'rollback-flow');
  const version = await app.request('/v1/flows/rollback-flow/versions', { method: 'POST', headers: bearer(token), body: JSON.stringify(webhookFlow('rollback-flow', stripeTrigger(['invoice.paid']))) });
  assert.equal(version.status, 201);
  const release = vendor.hold();
  const publishing = app.request('/v1/flows/rollback-flow/publish', { method: 'POST', headers: bearer(token), body: '{}' });
  await vendor.waitForCalls(1);
  await withOrgTx(pool, org, client => client.query("UPDATE fl_flows SET status='inactive' WHERE slug='rollback-flow'"));
  release();
  await withDeadline(Promise.resolve(publishing), 20_000);
  const rows = await withOrgTx(pool, org, client => client.query("SELECT key FROM fl_state_kv WHERE namespace='vendor:webhook_secrets'"));
  assert.deepEqual(rows.rows, [], 'no sealed secret survives a failed commit');
  assert.equal(vendor.count('DELETE'), 1, 'the endpoint was rolled back');
  assert.equal(await stateOf(pool, org, 'stripe:rollback-flow'), undefined);
});

test('scrubEventPayload preserves non-personal order numbers like #1042 while redacting person names', () => {
  const scrubbed = scrubEventPayload({
    name: '#1042',
    order_number: 1042,
    customer: { id: 'cust_1', name: '#9999', first_name: 'Ada', email: 'ada@example.com' },
    shipping_address: { name: 'Ada Lovelace' },
    note: 'leave at gate',
  }) as Record<string, unknown>;
  assert.equal(scrubbed.name, '#1042');
  assert.equal(scrubbed.order_number, 1042);
  assert.equal((scrubbed.customer as Record<string, unknown>).name, '[redacted]');
  assert.equal((scrubbed.customer as Record<string, unknown>).first_name, '[redacted]');
  assert.equal((scrubbed.shipping_address as Record<string, unknown>).name, '[redacted]');
  assert.equal(scrubbed.note, '[redacted]');

  const plainName = scrubEventPayload({ name: 'Ada Lovelace' }) as Record<string, unknown>;
  assert.equal(plainName.name, '[redacted]');
});

test('scrubEventPayload leaves an explicit marker for every credential key, long text and long list it cuts', () => {
  const scrubbed = scrubEventPayload({
    checkout_token: 'tok_live_value',
    note_attributes: [],
    long_text: 'x'.repeat(600),
    items: Array.from({ length: 30 }, (_, index) => ({ sku: `sku_${index}` })),
    wide: Object.fromEntries(Array.from({ length: 120 }, (_, index) => [`field_${index}`, index])),
  }) as Record<string, unknown>;
  assert.equal(scrubbed.checkout_token, '[redacted]');
  assert.equal(typeof scrubbed.long_text, 'string');
  assert.ok((scrubbed.long_text as string).endsWith('[truncated]'));
  const items = scrubbed.items as unknown[];
  assert.equal(items.length, 26);
  assert.equal(items[25], '[truncated]');
  assert.equal((scrubbed.wide as Record<string, unknown>).__archwayTruncated, '[truncated]');
  const short = scrubEventPayload({ items: [{ sku: 'a' }], text: 'short' }) as Record<string, unknown>;
  assert.deepEqual(short, { items: [{ sku: 'a' }], text: 'short' });
});
