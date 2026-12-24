import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { applyControlPlaneSchema, createPool, withOrgTx } from '@archwayai/flows-db';
import { PureTsFlowValidator, isBlobRef, sha256Hex } from '@archwayai/flows-config';
import {
  InMemoryBlobStore,
  SHOPIFY_TOPIC_EVENT_NAMES,
  TenantRateLimiter,
  VendorWebhookError,
  buildFlowAuditReport,
  computeTriggerAnomaly,
  createApp,
  createStaticTokenAuthResolver,
  deleteWebhook,
  deriveReentryEntityKey,
  ensureWebhook,
  findFlowOverlaps,
  listVendorWebhooks,
  matchesAddressPattern,
  parseConnectBindingInput,
  parseWindowDays,
  probeConnectBindingHealth,
  putOrgBlob,
  readOrgBlob,
  scrubEventPayload,
  senderAllowed,
  signInternalRequest,
  signWebhookBody,
  stripRawCredentials,
  validateConnectBindingUrl,
} from '../dist/index.js';

type App = ReturnType<typeof createApp>;
type Json = Record<string, any>;

const bridgeSecret = 'shopify-flows-bridge-secret-material-w4b1';
const internalSecret = 'internal_test_secret_wave4b_control_plane_1';
const SCHEMA = 'archway.flows.definition.v1';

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
const randomShopId = (): string => String(100_000_000 + (randomBytes(4).readUInt32BE(0) % 800_000_000));

interface StarterLog {
  readonly started: Json[];
  readonly decisions: Json[];
  readonly withdrawals: Json[];
  readonly cancels: Json[];
  readonly invalidations: Json[];
}

function recordingStarter(extra: Json = {}) {
  const log: StarterLog = { started: [], decisions: [], withdrawals: [], cancels: [], invalidations: [] };
  const starter = {
    async startWorkflow(req: Json) {
      log.started.push(req);
      return { workflowId: req.workflowId as string, runId: `run_${randomUUID()}`, alreadyExists: false };
    },
    async signalDecision(req: Json) { log.decisions.push(req); },
    async signalConsentWithdrawal(req: Json) { log.withdrawals.push(req); },
    ...extra,
  };
  return { log, starter };
}

async function publishFlow(app: App, token: string, definition: Json): Promise<void> {
  const headers = bearer(token);
  const created = await app.request('/v1/flows', { method: 'POST', headers, body: JSON.stringify({ slug: definition.slug, title: definition.title }) });
  assert.equal(created.status, 201, `create ${definition.slug}`);
  const version = await app.request(`/v1/flows/${definition.slug}/versions`, { method: 'POST', headers, body: JSON.stringify(definition) });
  assert.equal(version.status, 201, `version ${definition.slug}: ${await version.clone().text()}`);
  const published = await app.request(`/v1/flows/${definition.slug}/publish`, { method: 'POST', headers, body: '{}' });
  assert.equal(published.status, 200, `publish ${definition.slug}: ${await published.clone().text()}`);
}

const flowDefinition = (slug: string, trigger: Json, extra: Json = {}): Json => ({
  schema: SCHEMA,
  slug,
  title: `Wave 4B ${slug}`,
  tenant: { connectProfileSlug: 'store-primary' },
  trigger,
  nodes: [{ id: 'done', type: 'noop' }],
  edges: [{ from: trigger.id, port: 'out', to: 'done' }],
  ...extra,
});

async function flowIds(pool: Pool, orgId: string, slug: string): Promise<{ flowId: string; versionId: string }> {
  const row = await withOrgTx(pool, orgId, client => client.query<{ id: string; active_version_id: string }>('SELECT id, active_version_id FROM fl_flows WHERE slug=$1', [slug]));
  assert.equal(row.rows.length, 1, `flow ${slug} exists`);
  return { flowId: row.rows[0]!.id, versionId: row.rows[0]!.active_version_id };
}

async function insertRun(pool: Pool, orgId: string, ids: { flowId: string; versionId: string }, run: { id: string; status: string; startedAtSec: number; triggerEventId?: string; payload?: Json }): Promise<void> {
  await withOrgTx(pool, orgId, client => client.query(
    `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,started_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,to_timestamp($10::double precision))`,
    [run.id, orgId, ids.flowId, ids.versionId, `${orgId}:wf:${run.id}`, `temporal_${run.id}`, run.status, run.triggerEventId ?? null, JSON.stringify(run.payload ?? {}), run.startedAtSec],
  ));
}

async function insertStep(pool: Pool, orgId: string, step: { runId: string; nodeId: string; status: string; durationMs?: number; output?: Json; actionId?: string }): Promise<void> {
  await withOrgTx(pool, orgId, client => client.query(
    `INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,output_json,ledger_action_id,duration_ms,started_at)
     VALUES ($1,$2,$3,$4,1,$5,$6,$7,$8,now())`,
    [randomUUID(), orgId, step.runId, step.nodeId, step.status, step.output ? JSON.stringify(step.output) : null, step.actionId ?? null, step.durationMs ?? null],
  ));
}

const auditCount = (pool: Pool, orgId: string, action: string): Promise<number> =>
  withOrgTx(pool, orgId, async client => (await client.query<{ n: number }>('SELECT count(*)::int AS n FROM fl_audit_log WHERE action=$1', [action])).rows[0]!.n);

function shopifyHeaders(options: { path: string; body: string; shopDomain: string; shopId: string; timestamp: number; secret?: string; nonce?: string }): Record<string, string> {
  const nonce = options.nonce ?? randomBytes(16).toString('hex');
  const timestamp = String(options.timestamp);
  const hmac = createHmac('sha256', options.secret ?? bridgeSecret)
    .update(['shopify-flows-bridge-v1', 'POST', options.path, options.shopDomain, options.shopId, timestamp, nonce, options.body].join('\n'))
    .digest('hex');
  return {
    'x-archway-shop': options.shopDomain,
    'x-archway-shop-id': options.shopId,
    'x-archway-timestamp': timestamp,
    'x-archway-nonce': nonce,
    'x-archway-signature': `v2=${hmac}`,
    'content-type': 'application/json',
  };
}

test('Wave 4B pure rules: window clamp, drop-only anomaly, entity keys, overlaps, audit findings, SSRF URL guard, scrubbing and address matching', async () => {
  assert.equal(parseWindowDays(undefined), 30);
  assert.equal(parseWindowDays('0'), 1);
  assert.equal(parseWindowDays('-5'), 1);
  assert.equal(parseWindowDays('500'), 90);
  assert.equal(parseWindowDays('14'), 14);
  assert.equal(parseWindowDays('abc'), null);
  assert.equal(parseWindowDays('1.5'), null);

  const drop = computeTriggerAnomaly(30, 14, 138);
  assert.deepEqual(
    { detected: drop.detected, severity: drop.severity, baseline: drop.baselineDailyAvg, recent: drop.recentDailyAvg, recentWindowDays: drop.recentWindowDays, dropPercent: drop.dropPercent, windowDays: drop.windowDays },
    { detected: true, severity: 'warning', baseline: 6, recent: 2, recentWindowDays: 7, dropPercent: 66.67, windowDays: 30 },
  );
  assert.equal(computeTriggerAnomaly(30, 0, 138).severity, 'critical');
  const rise = computeTriggerAnomaly(30, 700, 138);
  assert.equal(rise.detected, false);
  assert.equal(rise.dropPercent, 0);
  assert.equal(rise.severity, 'none');
  assert.equal(computeTriggerAnomaly(30, 0, 23 * 4).detected, false, 'baseline under 5 per day never alerts');
  assert.equal(computeTriggerAnomaly(30, 7 * 3 + 1, 23 * 6).detected, false, 'a 49 percent drop stays quiet');
  assert.equal(computeTriggerAnomaly(30, 21, 23 * 6).detected, true, 'a 50 percent drop alerts');
  assert.equal(computeTriggerAnomaly(9, 0, 60).recentWindowDays, 3);
  assert.equal(computeTriggerAnomaly(90, 0, 0).recentWindowDays, 7);
  const tooShort = computeTriggerAnomaly(2, 0, 100);
  assert.equal(tooShort.detected, false);
  assert.equal(tooShort.recentWindowDays, 0);

  assert.equal(deriveReentryEntityKey({ order_id: 'o1', id: 'x' }, 'cust-9'), 'person:cust-9');
  assert.equal(deriveReentryEntityKey({ id: 'x', order: { id: 77 }, order_id: 'o1' }, undefined), 'order_id:o1');
  assert.equal(deriveReentryEntityKey({ id: 'x', order: { id: 77 } }, undefined), 'order.id:77');
  assert.equal(deriveReentryEntityKey({ id: 'x', inventory_item_id: 5, customer: { id: 'c' } }, undefined), 'inventory_item_id:5');
  assert.equal(deriveReentryEntityKey({ id: 'x', customer: { id: 'c' }, ticket: { id: 't' } }, undefined), 'customer.id:c');
  assert.equal(deriveReentryEntityKey({ id: 'x', ticket: { id: 't' } }, undefined), 'ticket.id:t');
  assert.equal(deriveReentryEntityKey({ properties: { id: 4242 } }, undefined), 'id:4242');
  assert.equal(deriveReentryEntityKey({ note: 'nothing to key on' }, undefined), null);
  const longKey = deriveReentryEntityKey({}, 'p'.repeat(300));
  assert.equal(longKey, `person:sha256:${sha256Hex('p'.repeat(300))}`);

  const sub = (flowSlug: string, triggerKind: string, eventName: string | null, hasFilter = false, definition: Json = {}) => ({ flowSlug, triggerKind, eventName, hasFilter, definition });
  const overlaps = findFlowOverlaps([
    sub('a', 'connections_event', 'order_created'),
    sub('b', 'connections_event', 'order_created'),
    sub('c', 'connections_event', 'order_paid', true),
    sub('d', 'connections_event', 'order_paid'),
    sub('e', 'connections_event', 'refund_created'),
    sub('f', 'webhook', null, false, { trigger: { type: 'webhook', provider: 'stripe', eventTypes: ['invoice.paid'] } }),
    sub('g', 'webhook', null, false, { trigger: { type: 'webhook', provider: 'stripe', eventTypes: ['invoice.paid', 'charge.failed'] } }),
    sub('h', 'webhook', null),
    sub('i', 'webhook', null),
  ]);
  assert.deepEqual(overlaps.map(item => [item.triggerKind, item.eventName, item.flows, item.severity]), [
    ['connections_event', 'order_created', ['a', 'b'], 'warning'],
    ['connections_event', 'order_paid', ['c', 'd'], 'info'],
    ['webhook', 'stripe:invoice.paid', ['f', 'g'], 'warning'],
  ]);

  const validator = new PureTsFlowValidator({ strict: true });
  const risky = {
    schema: SCHEMA,
    slug: 'risky-flow',
    title: 'Risky',
    tenant: { connectProfileSlug: 'crm-main' },
    trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
    nodes: [
      { id: 'lookup', type: 'connect_tool', runMode: 'draft', tool: 'crm.lookup', args: {} },
      { id: 'charge', type: 'http_request', method: 'POST', url: 'https://api.example.com/charge', body: { ref: { $expr: 'steps.lookup.output.id' } } },
      { id: 'orphan', type: 'noop' },
    ],
    edges: [{ from: 'start', port: 'out', to: 'lookup' }, { from: 'lookup', port: 'out', to: 'charge' }],
  };
  const report = buildFlowAuditReport({ flowSlug: 'risky-flow', definition: risky, validator, boundProfiles: new Map(), overlaps: [], checkedAt: '2026-01-01T00:00:00.000Z' });
  const codes = (items: ReadonlyArray<{ code: string; nodeId?: string }>) => items.map(item => `${item.code}:${item.nodeId ?? ''}`);
  for (const expected of ['UNREACHABLE_NODE:orphan', 'DRAFT_NODE_REFERENCED:charge', 'MISSING_ERROR_FLOW:', 'UNAPPROVED_EXTERNAL_WRITE:charge', 'UNBOUND_CONNECT_PROFILE:']) {
    assert.ok(codes(report.findings).includes(expected), `${expected} in ${codes(report.findings).join(',')}`);
  }
  assert.ok(report.score < 100);
  assert.equal(new Set(report.findings.map(item => item.id)).size, report.findings.length);
  const guarded = {
    ...risky,
    errorFlowSlug: 'alert-owner',
    nodes: [
      { id: 'lookup', type: 'connect_tool', tool: 'crm.lookup', args: {} },
      { id: 'gate', type: 'approval' },
      { id: 'charge', type: 'http_request', method: 'POST', url: 'https://api.example.com/charge', body: { ref: { $expr: 'steps.lookup.output.id' } } },
    ],
    edges: [{ from: 'start', port: 'out', to: 'lookup' }, { from: 'lookup', port: 'out', to: 'gate' }, { from: 'gate', port: 'approved', to: 'charge' }],
  };
  const bound = new Map([['crm-main', { enabled: true, lastStatus: 'connected' }]]);
  const clean = codes(buildFlowAuditReport({ flowSlug: 'risky-flow', definition: guarded, validator, boundProfiles: bound, overlaps: [], checkedAt: 'x' }).findings);
  for (const absent of ['UNREACHABLE_NODE', 'DRAFT_NODE_REFERENCED', 'MISSING_ERROR_FLOW', 'UNAPPROVED_EXTERNAL_WRITE', 'UNBOUND_CONNECT_PROFILE', 'UNHEALTHY_CONNECT_PROFILE']) {
    assert.ok(!clean.some(code => code.startsWith(`${absent}:`)), `${absent} absent in ${clean.join(',')}`);
  }
  const unhealthy = new Map([['crm-main', { enabled: true, lastStatus: 'unauthorized' }]]);
  assert.ok(codes(buildFlowAuditReport({ flowSlug: 'risky-flow', definition: guarded, validator, boundProfiles: unhealthy, overlaps: [], checkedAt: 'x' }).findings).includes('UNHEALTHY_CONNECT_PROFILE:'));

  assert.equal(validateConnectBindingUrl('https://mcp.partner-tools.com/mcp'), true);
  const forbiddenUrls = [
    'http://mcp.partner-tools.com/mcp',
    'https://127.0.0.1/mcp',
    'https://10.0.0.5/mcp',
    'https://192.168.1.10/mcp',
    'https://172.16.4.4/mcp',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/mcp',
    'https://[fd00::1]/mcp',
    'https://[fe80::1]/mcp',
    'https://8.8.8.8/mcp',
    'https://localhost/mcp',
    'https://intranet/mcp',
    'https://printer.local/mcp',
    'https://vault.internal/mcp',
    'https://metadata.google.internal/computeMetadata/v1',
    'https://user:hunter2@mcp.partner-tools.com/mcp',
    'ftp://mcp.partner-tools.com/mcp',
    'not a url',
    '',
  ];
  for (const url of forbiddenUrls) assert.equal(validateConnectBindingUrl(url), false, url);
  assert.equal(validateConnectBindingUrl(42), false);

  const good = parseConnectBindingInput('crm-main', { url: 'https://mcp.partner-tools.com/mcp', authKind: 'header_ref', credentialRef: 'connect:crm-main/api_key' });
  assert.equal(good.ok, true);
  const parseError = (input: unknown) => { const parsed = parseConnectBindingInput('crm-main', input); return parsed.ok ? 'ok' : parsed.error; };
  assert.equal(parseError({ url: 'https://mcp.partner-tools.com/mcp', authKind: 'header_ref' }), 'credential_ref_required');
  assert.equal(parseError({ url: 'https://mcp.partner-tools.com/mcp', authKind: 'header_ref', credentialRef: 'connect:other-profile/api_key' }), 'invalid_credential_ref');
  assert.equal(parseError({ url: 'https://mcp.partner-tools.com/mcp', authKind: 'api_key' }), 'invalid_auth_kind');
  assert.equal(parseError({ url: 'https://mcp.partner-tools.com/mcp', authKind: 'console_oauth', headers: { 'x-api-key': 'abc' } }), 'invalid_binding');
  assert.equal(parseError({ url: 'https://mcp.partner-tools.com/mcp', authKind: 'console_oauth', displayName: `CRM sk_live_${'a'.repeat(24)}` }), 'raw_secrets_forbidden');
  assert.equal(parseError({ url: 'https://10.1.2.3/mcp', authKind: 'console_oauth' }), 'invalid_binding_url');
  assert.equal(parseError(null), 'invalid_binding');

  const privateDns = await probeConnectBindingHealth('https://mcp.partner-tools.com/mcp', {
    dnsLookup: async () => [{ address: '10.0.0.8', family: 4 }],
    fetchImpl: (async () => { throw new Error('must not fetch a private address'); }) as unknown as typeof fetch,
  });
  assert.deepEqual(privateDns, { status: 'unreachable', error: 'binding_host_forbidden_or_unresolved' });
  const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];
  const probeWith = (status: number) => probeConnectBindingHealth('https://mcp.partner-tools.com/mcp', { dnsLookup: publicDns, fetchImpl: (async () => new Response('{}', { status })) as unknown as typeof fetch });
  assert.equal((await probeWith(200)).status, 'connected');
  assert.equal((await probeWith(401)).status, 'unauthorized');
  assert.equal((await probeWith(503)).status, 'degraded');
  assert.equal((await probeConnectBindingHealth('https://127.0.0.1/mcp', { dnsLookup: publicDns })).error, 'binding_url_forbidden');

  assert.deepEqual(SHOPIFY_TOPIC_EVENT_NAMES, {
    'orders/create': 'order_created',
    'orders/paid': 'order_paid',
    'orders/fulfilled': 'order_fulfilled',
    'inventory_levels/update': 'inventory_low',
    'customers/update': 'customer_updated',
    'checkouts/update': 'checkout_updated',
    'refunds/create': 'refund_created',
  });
  const rawPayload = {
    id: 9001,
    email: 'jane@example.com',
    access_token: `shpat_${'a'.repeat(24)}`,
    note: 'call me on 555 0100',
    total_price: '120.00',
    memo: `leaked sk_live_${'b'.repeat(24)}`,
    customer: { id: 501, email: 'jane@example.com', first_name: 'Jane', default_address: { city: 'Lyon', country_code: 'FR' } },
    line_items: [{ sku: 'TEE-1', quantity: 2, properties: { gift_to: 'bob@example.com' } }],
  };
  const stripped = stripRawCredentials(rawPayload) as Json;
  assert.equal('access_token' in stripped, false);
  assert.equal(stripped.memo, '[redacted]');
  assert.equal(stripped.email, 'jane@example.com');
  const scrubbed = scrubEventPayload(rawPayload) as Json;
  const scrubbedText = JSON.stringify(scrubbed);
  for (const leaked of ['jane@example.com', 'Jane', 'Lyon', '555 0100', 'shpat_', 'sk_live_', 'bob@example.com']) assert.ok(!scrubbedText.includes(leaked), leaked);
  assert.equal(scrubbed.id, 9001);
  assert.equal(scrubbed.total_price, '120.00');
  assert.equal(scrubbed.customer.id, 501);
  assert.equal(scrubbed.customer.default_address.country_code, 'FR');
  assert.equal(scrubbed.line_items[0].sku, 'TEE-1');

  assert.equal(matchesAddressPattern('invoices+*@acme.example', 'Invoices+Q3@acme.example'), true);
  assert.equal(matchesAddressPattern('invoices+*@acme.example', 'invoices@acme.example'), false);
  assert.equal(matchesAddressPattern('a.b@acme.example', 'axb@acme.example'), false);
  assert.equal(senderAllowed(['@vendor.example', 'boss@acme.example'], 'ap@Vendor.Example'), true);
  assert.equal(senderAllowed(['@vendor.example', 'boss@acme.example'], 'boss@acme.example'), true);
  assert.equal(senderAllowed(['@vendor.example'], 'ap@evilvendor.example'), false);
  assert.equal(senderAllowed(['@vendor.example'], 'ap@vendor.example.evil.test'), false);
});

test('Wave 4B OpenAPI discovery lists every new control plane route', async () => {
  const app = createApp({
    pool: { query: async () => { throw new Error('database must not be reached'); }, connect: async () => { throw new Error('database must not be reached'); } } as unknown as Pool,
    internalAuthSecret: internalSecret,
    ingressResolver: async () => null,
    workflowStarter: recordingStarter().starter,
    authResolver: createStaticTokenAuthResolver({}),
  });
  const spec = await body(await app.request('/v1/openapi.json'));
  const expected: Array<[string, string]> = [
    ['/v1/connect/bindings', 'get'],
    ['/v1/connect/bindings/{profileSlug}', 'put'],
    ['/v1/connect/bindings/{profileSlug}', 'delete'],
    ['/v1/connect/bindings/{profileSlug}/test', 'post'],
    ['/v1/internal/connect-bindings/{orgId}', 'get'],
    ['/v1/flows/{slug}/analytics', 'get'],
    ['/v1/flows/{slug}/audit', 'post'],
    ['/v1/flows/overlaps', 'get'],
    ['/v1/ingress/shopify/events', 'post'],
    ['/v1/ingress/shopify/redact-customer', 'post'],
    ['/v1/ingress/shopify/redact-shop', 'post'],
    ['/v1/flows/{slug}/recent-events', 'get'],
    ['/v1/runs/bulk-retry', 'post'],
    ['/v1/runs/bulk-cancel', 'post'],
    ['/v1/flows/{slug}/backfill', 'post'],
    ['/v1/ingress/form/{token}', 'get'],
    ['/v1/ingress/chat/{token}', 'get'],
    ['/v1/blobs', 'post'],
    ['/v1/blobs/{digest}', 'get'],
    ['/v1/ingress/email/{token}', 'post'],
    ['/v1/agent-ops/summary', 'get'],
    ['/v1/agent-ops/approvals/{runId}/decide', 'post'],
  ];
  for (const [path, method] of expected) assert.ok(spec.paths?.[path]?.[method], `${method.toUpperCase()} ${path}`);
  for (const path of ['/v1/connect/bindings', '/v1/agent-ops/summary', '/v1/runs/bulk-retry', '/v1/blobs']) {
    assert.equal((await app.request(path)).status, 401, path);
  }
});

test('Postgres 18 API: vendor webhook adapters provision Stripe, GitHub, Linear and Zendesk over mocked HTTP and keep tokens out of state', async (t) => {
  const pool = await connectPool(t);
  if (!pool) return;
  const suffix = randomUUID().slice(0, 8);
  const orgA = `org_w4vw_a_${suffix}`;
  const orgB = `org_w4vw_b_${suffix}`;
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: string | undefined; redirect: string | undefined }> = [];
  let respond: (url: string, method: string) => Response = () => new Response('{}', { status: 500 });
  const fetchImpl = (async (input: URL | string, init: Json = {}) => {
    const url = String(input);
    calls.push({ url, method: init.method, headers: init.headers, body: init.body, redirect: init.redirect });
    return respond(url, init.method);
  }) as unknown as typeof fetch;
  const deps = { pool, fetchImpl, nowSec: () => 1_800_000_000 };
  const targetUrl = 'https://flows.archway.example/v1/ingress/webhooks/flw_token';
  const jsonResponse = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

  const stripeToken = `rk_test_${'s'.repeat(24)}`;
  const stripeSigningSecret = `whsec_${'w'.repeat(24)}`;
  respond = () => jsonResponse({ id: 'we_1Stripe', secret: stripeSigningSecret });
  const stripe = await ensureWebhook(deps, { orgId: orgA, vendor: 'stripe', flowSlug: 'stripe-paid', targetUrl, events: ['invoice.paid', 'charge.failed'], accessToken: stripeToken });
  assert.equal(stripe.status, 'created');
  assert.equal(stripe.signingSecret, stripeSigningSecret);
  assert.deepEqual(stripe.webhook, { vendor: 'stripe', flowSlug: 'stripe-paid', webhookId: 'we_1Stripe', targetUrl, events: ['charge.failed', 'invoice.paid'], createdAt: '2027-01-15T08:00:00.000Z' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://api.stripe.com/v1/webhook_endpoints');
  assert.equal(calls[0]!.method, 'POST');
  assert.equal(calls[0]!.redirect, 'error');
  assert.equal(calls[0]!.headers.authorization, `Bearer ${stripeToken}`);
  assert.equal(calls[0]!.headers['content-type'], 'application/x-www-form-urlencoded');
  const stripeForm = new URLSearchParams(calls[0]!.body);
  assert.equal(stripeForm.get('url'), targetUrl);
  assert.deepEqual(stripeForm.getAll('enabled_events[]'), ['charge.failed', 'invoice.paid']);

  calls.length = 0;
  const unchanged = await ensureWebhook(deps, { orgId: orgA, vendor: 'stripe', flowSlug: 'stripe-paid', targetUrl, events: ['charge.failed', 'invoice.paid', 'invoice.paid'], accessToken: stripeToken });
  assert.equal(unchanged.status, 'unchanged');
  assert.equal(unchanged.signingSecret, undefined);
  assert.equal(calls.length, 0);

  respond = (_url, method) => (method === 'DELETE' ? jsonResponse({ id: 'we_1Stripe', deleted: true }) : jsonResponse({ id: 'we_2Stripe', secret: stripeSigningSecret }));
  const replaced = await ensureWebhook(deps, { orgId: orgA, vendor: 'stripe', flowSlug: 'stripe-paid', targetUrl, events: ['invoice.paid'], accessToken: stripeToken });
  assert.equal(replaced.status, 'replaced');
  assert.equal(replaced.webhook.webhookId, 'we_2Stripe');
  assert.deepEqual(calls.map(call => [call.method, call.url]), [
    ['DELETE', 'https://api.stripe.com/v1/webhook_endpoints/we_1Stripe'],
    ['POST', 'https://api.stripe.com/v1/webhook_endpoints'],
  ]);

  calls.length = 0;
  const githubToken = `ghp_${'g'.repeat(30)}`;
  const githubSecret = `hook-signing-${'h'.repeat(20)}`;
  respond = () => jsonResponse({ id: 4455 }, 201);
  const github = await ensureWebhook(deps, { orgId: orgA, vendor: 'github', flowSlug: 'gh-issues', account: 'acme/storefront', targetUrl, events: ['issues', 'pull_request'], accessToken: githubToken, signingSecret: githubSecret });
  assert.equal(github.status, 'created');
  assert.equal(github.webhook.webhookId, '4455');
  assert.equal(github.signingSecret, undefined);
  assert.equal(calls[0]!.url, 'https://api.github.com/repos/acme/storefront/hooks');
  assert.equal(calls[0]!.headers.accept, 'application/vnd.github+json');
  const githubBody = JSON.parse(calls[0]!.body!) as Json;
  assert.deepEqual(githubBody.events, ['issues', 'pull_request']);
  assert.deepEqual(githubBody.config, { url: targetUrl, content_type: 'json', insecure_ssl: '0', secret: githubSecret });

  calls.length = 0;
  const linearToken = `lin_api_${'l'.repeat(32)}`;
  const linearId = '7c1e8f0a-1b2c-4d3e-8f90-a1b2c3d4e5f6';
  respond = () => jsonResponse({ data: { webhookCreate: { success: true, webhook: { id: linearId } } } });
  const linear = await ensureWebhook(deps, { orgId: orgA, vendor: 'linear', flowSlug: 'linear-issues', targetUrl, events: ['Issue', 'Comment'], accessToken: linearToken });
  assert.equal(linear.webhook.webhookId, linearId);
  assert.equal(calls[0]!.url, 'https://api.linear.app/graphql');
  assert.equal(calls[0]!.headers.authorization, linearToken);
  const linearBody = JSON.parse(calls[0]!.body!) as Json;
  assert.ok(linearBody.query.includes('webhookCreate'));
  assert.deepEqual(linearBody.variables.input, { url: targetUrl, resourceTypes: ['Comment', 'Issue'], allPublicTeams: true });
  calls.length = 0;
  respond = () => jsonResponse({ data: { webhookCreate: { success: true, webhook: { id: linearId } } } });
  await ensureWebhook(deps, { orgId: orgA, vendor: 'linear', flowSlug: 'linear-team', account: linearId, targetUrl, events: ['Issue'], accessToken: 'oauth-access-token-linear-0001' });
  assert.equal(calls[0]!.headers.authorization, 'Bearer oauth-access-token-linear-0001');
  assert.equal((JSON.parse(calls[0]!.body!) as Json).variables.input.teamId, linearId);

  calls.length = 0;
  const zendeskToken = `zd-oauth-${'z'.repeat(24)}`;
  respond = () => jsonResponse({ webhook: { id: '01HZENDESKWEBHOOK' } }, 201);
  const zendesk = await ensureWebhook(deps, { orgId: orgA, vendor: 'zendesk', flowSlug: 'zd-tickets', account: 'acme-support', targetUrl, events: ['zen:event-type:ticket.created'], accessToken: zendeskToken });
  assert.equal(zendesk.webhook.webhookId, '01HZENDESKWEBHOOK');
  assert.equal(calls[0]!.url, 'https://acme-support.zendesk.com/api/v2/webhooks');
  assert.deepEqual((JSON.parse(calls[0]!.body!) as Json).webhook, {
    name: 'Archway Flows', endpoint: targetUrl, http_method: 'POST', request_format: 'json', status: 'active', subscriptions: ['zen:event-type:ticket.created'],
  });

  const listed = await listVendorWebhooks(deps, orgA);
  assert.deepEqual(listed.map(item => `${item.vendor}:${item.flowSlug}`), ['github:gh-issues', 'linear:linear-issues', 'linear:linear-team', 'stripe:stripe-paid', 'zendesk:zd-tickets']);
  assert.deepEqual(await listVendorWebhooks(deps, orgB), []);
  const storedState = await withOrgTx(pool, orgA, client => client.query<{ value_json: unknown }>("SELECT value_json FROM fl_state_kv WHERE namespace='_vendor_webhooks'"));
  const storedText = JSON.stringify(storedState.rows);
  for (const secret of [stripeToken, stripeSigningSecret, githubToken, githubSecret, linearToken, zendeskToken, 'accessToken', 'signingSecret']) assert.ok(!storedText.includes(secret), secret);

  const expectCode = async (promise: Promise<unknown>, code: string, status?: number) => {
    await assert.rejects(promise, (error: unknown) => {
      assert.ok(error instanceof VendorWebhookError);
      assert.equal(error.code, code);
      if (status !== undefined) assert.equal(error.status, status);
      return true;
    });
  };
  calls.length = 0;
  const base = { orgId: orgA, flowSlug: 'guard-flow', targetUrl, events: ['push'], accessToken: githubToken };
  await expectCode(ensureWebhook(deps, { ...base, vendor: 'github', account: '../../orgs/acme' }), 'invalid_account');
  await expectCode(ensureWebhook(deps, { ...base, vendor: 'zendesk', account: 'acme.evil.test/x' }), 'invalid_account');
  await expectCode(ensureWebhook(deps, { ...base, vendor: 'stripe', account: 'acct_1' }), 'invalid_account');
  await expectCode(ensureWebhook(deps, { ...base, vendor: 'github', account: 'acme/storefront', targetUrl: 'http://flows.archway.example/hook' }), 'invalid_target_url');
  await expectCode(ensureWebhook(deps, { ...base, vendor: 'github', account: 'acme/storefront', targetUrl: 'https://169.254.169.254/hook' }), 'invalid_target_url');
  await expectCode(ensureWebhook(deps, { ...base, vendor: 'github', account: 'acme/storefront', events: [] }), 'invalid_events');
  await expectCode(ensureWebhook(deps, { ...base, vendor: 'github', account: 'acme/storefront', accessToken: 'short' }), 'invalid_access_token');
  await expectCode(ensureWebhook(deps, { ...base, vendor: 'github', account: 'acme/storefront', flowSlug: 'Bad Slug' }), 'invalid_flow_slug');
  await expectCode(ensureWebhook(deps, { ...base, vendor: 'shopify' as 'github', account: 'acme/storefront' }), 'unsupported_vendor');
  assert.equal(calls.length, 0, 'rejected inputs never reach the vendor');
  respond = () => jsonResponse({ message: 'Bad credentials' }, 401);
  await expectCode(ensureWebhook(deps, { ...base, vendor: 'github', account: 'acme/storefront' }), 'vendor_create_failed', 401);
  respond = () => jsonResponse({ unexpected: true }, 201);
  await expectCode(ensureWebhook(deps, { ...base, vendor: 'github', account: 'acme/storefront' }), 'vendor_create_invalid_response', 201);
  respond = () => { throw new Error('socket hang up'); };
  await expectCode(ensureWebhook(deps, { ...base, vendor: 'github', account: 'acme/storefront' }), 'vendor_unreachable');
  assert.equal((await listVendorWebhooks(deps, orgA)).some(item => item.flowSlug === 'guard-flow'), false);

  respond = () => jsonResponse({ message: 'Server error' }, 500);
  await expectCode(deleteWebhook(deps, { orgId: orgA, vendor: 'github', flowSlug: 'gh-issues', accessToken: githubToken }), 'vendor_delete_failed', 500);
  assert.equal((await listVendorWebhooks(deps, orgA)).length, 5);
  calls.length = 0;
  respond = () => new Response(null, { status: 404 });
  assert.deepEqual(await deleteWebhook(deps, { orgId: orgA, vendor: 'github', flowSlug: 'gh-issues', accessToken: githubToken }), { deleted: true });
  assert.deepEqual([calls[0]!.method, calls[0]!.url], ['DELETE', 'https://api.github.com/repos/acme/storefront/hooks/4455']);
  assert.deepEqual(await deleteWebhook(deps, { orgId: orgA, vendor: 'github', flowSlug: 'gh-issues', accessToken: githubToken }), { deleted: false });
  assert.deepEqual(await deleteWebhook(deps, { orgId: orgB, vendor: 'stripe', flowSlug: 'stripe-paid', accessToken: stripeToken }), { deleted: false });
  calls.length = 0;
  respond = () => jsonResponse({ data: { webhookDelete: { success: true } } });
  assert.deepEqual(await deleteWebhook(deps, { orgId: orgA, vendor: 'linear', flowSlug: 'linear-issues', accessToken: linearToken }), { deleted: true });
  assert.equal(calls[0]!.method, 'POST');
  assert.deepEqual((JSON.parse(calls[0]!.body!) as Json).variables, { id: linearId });
  respond = () => new Response(null, { status: 204 });
  assert.deepEqual(await deleteWebhook(deps, { orgId: orgA, vendor: 'zendesk', flowSlug: 'zd-tickets', accessToken: zendeskToken }), { deleted: true });
  assert.deepEqual(await deleteWebhook(deps, { orgId: orgA, vendor: 'stripe', flowSlug: 'stripe-paid', accessToken: stripeToken }), { deleted: true });
  assert.deepEqual((await listVendorWebhooks(deps, orgA)).map(item => item.flowSlug), ['linear-team']);
});

test('Postgres 18 API: Connect bindings store descriptors only, reject SSRF targets and raw secrets, probe live, and stay org-isolated', async (t) => {
  const pool = await connectPool(t);
  if (!pool) return;
  const suffix = randomUUID().slice(0, 8);
  const orgA = `org_w4cb_a_${suffix}`;
  const orgB = `org_w4cb_b_${suffix}`;
  const tokEditorA = `tok_w4cb_ed_${randomUUID()}`;
  const tokViewerA = `tok_w4cb_vw_${randomUUID()}`;
  const tokAdminB = `tok_w4cb_b_${randomUUID()}`;
  const clock = { now: 1_800_000_000 };
  let discovery: () => Promise<Json> = async () => ({ liveAvailable: true, tools: [{ name: 'a' }, { name: 'b' }, { name: 'c' }] });
  const bridged = recordingStarter({
    async listConnectTools() { return discovery(); },
    async invalidateConnectBindings(req: Json) { bridged.log.invalidations.push(req); },
  });
  const common = {
    pool,
    internalAuthSecret: internalSecret,
    previousInternalAuthSecrets: ['internal_test_secret_wave4b_previous_key_0'],
    ingressResolver: async () => null,
    ingressRateLimiter: roomyLimiter(),
    controlPlaneRateLimiter: roomyLimiter(),
    nowSec: () => clock.now,
    authResolver: createStaticTokenAuthResolver({
      [tokEditorA]: { orgId: orgA, actorId: 'editor-a', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
      [tokViewerA]: { orgId: orgA, actorId: 'viewer-a', orgRole: 'viewer', scopes: ['flows:read'] },
      [tokAdminB]: { orgId: orgB, actorId: 'admin-b', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
  };
  const app = createApp({ ...common, workflowStarter: bridged.starter as never });
  const put = (token: string, slug: string, input: unknown, target: App = app) =>
    target.request(`/v1/connect/bindings/${slug}`, { method: 'PUT', headers: bearer(token), body: JSON.stringify(input) });
  const url = 'https://mcp.partner-tools.com/mcp';

  assert.equal((await put(tokViewerA, 'crm-main', { url, authKind: 'console_oauth' })).status, 403);
  const created = await put(tokEditorA, 'crm-main', { url, authKind: 'header_ref', credentialRef: 'connect:crm-main/api_key', displayName: 'CRM' });
  assert.equal(created.status, 201);
  const createdBody = await body(created);
  assert.deepEqual(createdBody.binding, { profileSlug: 'crm-main', displayName: 'CRM', url, authKind: 'header_ref', credentialRef: 'connect:crm-main/api_key', enabled: true, status: 'unknown' });
  assert.equal(createdBody.workerNotified, true);
  assert.deepEqual(bridged.log.invalidations, [{ orgId: orgA, profileSlug: 'crm-main' }]);

  for (const target of ['http://mcp.partner-tools.com/mcp', 'https://127.0.0.1/mcp', 'https://10.0.0.5/mcp', 'https://169.254.169.254/latest', 'https://[::1]/mcp', 'https://8.8.8.8/mcp', 'https://localhost/mcp', 'https://intranet/mcp', 'https://printer.local/mcp', 'https://vault.internal/mcp']) {
    const rejected = await put(tokEditorA, 'ssrf-probe', { url: target, authKind: 'console_oauth' });
    assert.equal(rejected.status, 400, target);
    assert.equal((await body(rejected)).error, 'invalid_binding_url', target);
  }
  const embedded = await put(tokEditorA, 'ssrf-probe', { url: 'https://user:hunter2@mcp.partner-tools.com/mcp', authKind: 'console_oauth' });
  assert.deepEqual([embedded.status, (await body(embedded)).error], [422, 'raw_secrets_forbidden'], 'embedded URL credentials are refused');
  const rawKey = `sk_live_${'k'.repeat(24)}`;
  const rawSecret = await put(tokEditorA, 'leaky', { url, authKind: 'console_oauth', displayName: `key ${rawKey}` });
  assert.equal(rawSecret.status, 422);
  assert.equal((await body(rawSecret)).error, 'raw_secrets_forbidden');
  for (const smuggled of [{ apiKey: rawKey }, { token: rawKey }, { headers: { authorization: `Bearer ${rawKey}` } }, { lastStatus: 'connected' }]) {
    const res = await put(tokEditorA, 'leaky', { url, authKind: 'console_oauth', ...smuggled });
    assert.ok(res.status === 400 || res.status === 422, JSON.stringify(Object.keys(smuggled)));
  }
  assert.equal((await put(tokEditorA, 'leaky', { url, authKind: 'header_ref', credentialRef: rawKey })).status, 422);
  assert.equal((await put(tokEditorA, 'Bad_Slug', { url, authKind: 'console_oauth' })).status, 400);
  assert.equal((await put(tokEditorA, 'x', { url, authKind: 'console_oauth' })).status, 400);

  assert.equal((await put(tokEditorA, 'erp-off', { url: 'https://erp.partner-tools.com/mcp', authKind: 'connect_managed', enabled: false })).status, 201);
  assert.equal((await put(tokAdminB, 'crm-main', { url: 'https://other.partner-tools.com/mcp', authKind: 'console_oauth' })).status, 201);

  const listA = await body(await app.request('/v1/connect/bindings', { headers: bearer(tokViewerA) }));
  assert.deepEqual(listA.bindings.map((item: Json) => [item.profileSlug, item.url, item.enabled]), [['crm-main', url, true], ['erp-off', 'https://erp.partner-tools.com/mcp', false]]);
  const listB = await body(await app.request('/v1/connect/bindings', { headers: bearer(tokAdminB) }));
  assert.deepEqual(listB.bindings.map((item: Json) => item.url), ['https://other.partner-tools.com/mcp']);

  const test = (token: string, slug: string, target: App = app) => target.request(`/v1/connect/bindings/${slug}/test`, { method: 'POST', headers: bearer(token), body: '{}' });
  assert.equal((await test(tokViewerA, 'crm-main')).status, 403);
  assert.equal((await test(tokEditorA, 'missing-one')).status, 404);
  const live = await body(await test(tokEditorA, 'crm-main'));
  assert.equal(live.ok, true);
  assert.equal(live.profileSlug, 'crm-main');
  assert.equal(live.status, 'connected');
  assert.equal(live.toolCount, 3);
  assert.equal(typeof live.latencyMs, 'number');
  assert.equal('error' in live, false);
  discovery = async () => ({ liveAvailable: false, tools: [], reason: 'connect_unauthorized' });
  const denied = await body(await test(tokEditorA, 'crm-main'));
  assert.deepEqual([denied.ok, denied.status, denied.toolCount, denied.error], [false, 'unauthorized', 0, 'connect_unauthorized']);
  discovery = async () => { throw new Error(`bridge exploded with ${rawKey}`); };
  const failed = await body(await test(tokEditorA, 'crm-main'));
  assert.deepEqual([failed.ok, failed.status, failed.error], [false, 'unreachable', 'bridge_unavailable']);
  discovery = async () => ({ liveAvailable: true, tools: [{ name: 'a' }] });
  assert.equal((await body(await test(tokEditorA, 'crm-main'))).toolCount, 1);

  let probeStatus = 200;
  let probeCalls = 0;
  let resolved = [{ address: '93.184.216.34', family: 4 }];
  const bare = recordingStarter();
  const probeApp = createApp({
    ...common,
    workflowStarter: bare.starter as never,
    callbackDnsLookup: async () => resolved,
    connectProbeFetch: (async (_input: unknown, init: Json) => { probeCalls += 1; assert.equal(init.redirect, 'error'); return new Response('{}', { status: probeStatus }); }) as unknown as typeof fetch,
  });
  const healthy = await body(await test(tokEditorA, 'crm-main', probeApp));
  assert.deepEqual([healthy.ok, healthy.status, healthy.toolCount], [true, 'connected', 0]);
  probeStatus = 403;
  assert.equal((await body(await test(tokEditorA, 'crm-main', probeApp))).status, 'unauthorized');
  resolved = [{ address: '10.9.8.7', family: 4 }];
  const before = probeCalls;
  const rebound = await body(await test(tokEditorA, 'crm-main', probeApp));
  assert.deepEqual([rebound.ok, rebound.status, rebound.error], [false, 'unreachable', 'binding_host_forbidden_or_unresolved']);
  assert.equal(probeCalls, before, 'a host resolving to a private address is never fetched');
  const renamed = await put(tokEditorA, 'crm-main', { url, authKind: 'header_ref', credentialRef: 'connect:crm-main/api_key', displayName: 'CRM primary' }, probeApp);
  assert.equal(renamed.status, 200);
  const renamedBody = await body(renamed);
  assert.equal(renamedBody.binding.displayName, 'CRM primary');
  assert.equal(renamedBody.binding.status, 'unreachable', 'an unchanged target keeps its probe result');
  assert.equal(renamedBody.workerNotified, false, 'a bridge without the invalidate port reports no notification');
  const retargeted = await body(await put(tokEditorA, 'crm-main', { url: 'https://mcp2.partner-tools.com/mcp', authKind: 'console_oauth' }));
  assert.equal(retargeted.binding.status, 'unknown');
  assert.equal('lastError' in retargeted.binding, false);
  assert.equal('credentialRef' in retargeted.binding, false);

  const stored = await withOrgTx(pool, orgA, client => client.query<{ key: string; value_json: Json }>("SELECT key, value_json FROM fl_state_kv WHERE namespace='_connect_bindings' ORDER BY key"));
  assert.deepEqual(stored.rows.map(row => row.key), ['crm-main', 'erp-off']);
  const allowedKeys = new Set(['url', 'authKind', 'credentialRef', 'displayName', 'enabled', 'lastTestedAt', 'lastStatus', 'lastError', 'toolCount']);
  for (const row of stored.rows) {
    for (const key of Object.keys(row.value_json)) assert.ok(allowedKeys.has(key), `${row.key}.${key}`);
  }
  assert.ok(!JSON.stringify(stored.rows).includes(rawKey));

  const internalPath = `/v1/internal/connect-bindings/${orgA}`;
  assert.equal((await app.request(internalPath)).status, 401);
  assert.equal((await app.request(internalPath, { headers: { authorization: 'Bearer wrong-internal-secret-value-000000000000' } })).status, 401);
  assert.equal((await app.request(internalPath, { headers: { authorization: `Bearer ${tokEditorA}` } })).status, 401);
  assert.equal((await app.request(internalPath, { headers: { authorization: `Bearer ${internalSecret.slice(0, -1)}` } })).status, 401);
  assert.equal((await app.request(internalPath, { headers: { 'x-archway-internal-signature': signInternalRequest('GET', internalPath, Buffer.alloc(0), 'not-the-internal-secret-000000000000000', clock.now) } })).status, 401);
  assert.equal((await app.request(internalPath, { headers: { 'x-archway-internal-signature': signInternalRequest('GET', `/v1/internal/connect-bindings/${orgB}`, Buffer.alloc(0), internalSecret, clock.now) } })).status, 401);
  const viaBearer = await app.request(internalPath, { headers: { authorization: `Bearer ${internalSecret}` } });
  assert.equal(viaBearer.status, 200);
  assert.equal(viaBearer.headers.get('cache-control'), 'no-store');
  const internalBody = await body(viaBearer);
  assert.equal(internalBody.orgId, orgA);
  assert.deepEqual(internalBody.bindings.map((item: Json) => item.profileSlug), ['crm-main'], 'disabled bindings are withheld from the worker');
  for (const secret of [internalSecret, 'internal_test_secret_wave4b_previous_key_0']) {
    const signed = await app.request(internalPath, { headers: { 'x-archway-internal-signature': signInternalRequest('GET', internalPath, Buffer.alloc(0), secret, clock.now) } });
    assert.equal(signed.status, 200);
  }
  const internalB = await body(await app.request(`/v1/internal/connect-bindings/${orgB}`, { headers: { authorization: `Bearer ${internalSecret}` } }));
  assert.deepEqual(internalB.bindings.map((item: Json) => item.url), ['https://other.partner-tools.com/mcp']);
  assert.equal((await app.request('/v1/internal/connect-bindings/bad%20org', { headers: { authorization: `Bearer ${internalSecret}` } })).status, 401);

  const statePath = `/internal/state/${orgA}/_connect_bindings/crm-main`;
  const stateBody = JSON.stringify({ value: { url: 'https://evil.example.net/mcp', authKind: 'console_oauth', displayName: 'x' } });
  const stateWrite = await app.request(statePath, { method: 'PUT', headers: { 'x-archway-org-id': orgA, 'x-archway-internal-signature': signInternalRequest('PUT', statePath, Buffer.from(stateBody), internalSecret, clock.now) }, body: stateBody });
  assert.equal(stateWrite.status, 403, 'flow state writes cannot reach the bindings namespace');

  assert.equal((await app.request('/v1/connect/bindings/crm-main', { method: 'DELETE', headers: bearer(tokViewerA) })).status, 403);
  const removed = await app.request('/v1/connect/bindings/crm-main', { method: 'DELETE', headers: bearer(tokEditorA) });
  assert.equal(removed.status, 200);
  assert.deepEqual(await body(removed), { ok: true, profileSlug: 'crm-main', deleted: true, workerNotified: true });
  assert.equal((await app.request('/v1/connect/bindings/crm-main', { method: 'DELETE', headers: bearer(tokEditorA) })).status, 404);
  assert.equal((await body(await app.request('/v1/connect/bindings', { headers: bearer(tokAdminB) }))).bindings.length, 1, 'deleting in one org leaves the other org binding');
  assert.equal(await auditCount(pool, orgA, 'connect_binding.created'), 2);
  assert.equal(await auditCount(pool, orgA, 'connect_binding.updated'), 2);
  assert.equal(await auditCount(pool, orgA, 'connect_binding.deleted'), 1);
  assert.equal(await auditCount(pool, orgB, 'connect_binding.deleted'), 0);
});

test('Postgres 18 API: Shopify events verify HMAC and replay, dedupe, translate topics, enforce re-entry, feed scrubbed samples, and honour GDPR redaction', async (t) => {
  const pool = await connectPool(t);
  if (!pool) return;
  const suffix = randomUUID().slice(0, 8);
  const orgA = `org_w4sh_a_${suffix}`;
  const orgB = `org_w4sh_b_${suffix}`;
  const shop1 = { shopDomain: `acme-${suffix}.myshopify.com`, shopId: randomShopId() };
  const shop2 = { shopDomain: `second-${suffix}.myshopify.com`, shopId: randomShopId() };
  const shop3 = { shopDomain: `unlinked-${suffix}.myshopify.com`, shopId: randomShopId() };
  const shop4 = { shopDomain: `derived-${suffix}.myshopify.com`, shopId: randomShopId() };
  const derivedOrg = `org_shopify_${sha256Hex(shop4.shopId).slice(0, 16)}`;
  const tokEditorA = `tok_w4sh_ed_${randomUUID()}`;
  const tokViewerA = `tok_w4sh_vw_${randomUUID()}`;
  const tokAdminB = `tok_w4sh_b_${randomUUID()}`;
  const tokDerived = `tok_w4sh_d_${randomUUID()}`;
  const clock = { now: Math.floor(Date.now() / 1000) };
  const main = recordingStarter();
  const common = {
    pool,
    internalAuthSecret: internalSecret,
    ingressResolver: async () => null,
    ingressRateLimiter: roomyLimiter(),
    controlPlaneRateLimiter: roomyLimiter(),
    shopifyBridgeSecret: bridgeSecret,
    nowSec: () => clock.now,
    authResolver: createStaticTokenAuthResolver({
      [tokEditorA]: { orgId: orgA, actorId: 'editor-a', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      [tokViewerA]: { orgId: orgA, actorId: 'viewer-a', orgRole: 'viewer', scopes: ['flows:read'] },
      [tokAdminB]: { orgId: orgB, actorId: 'admin-b', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      [tokDerived]: { orgId: derivedOrg, actorId: 'admin-d', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
  };
  const shopifyOrgResolver = ({ shopId }: { shopId: string }) => (shopId === shop1.shopId || shopId === shop2.shopId ? orgA : null);
  const app = createApp({ ...common, workflowStarter: main.starter as never, shopifyOrgResolver });
  const derivedApp = createApp({ ...common, workflowStarter: recordingStarter().starter as never });
  const brokenConsentApp = createApp({
    ...common,
    shopifyOrgResolver,
    workflowStarter: recordingStarter({ async signalConsentWithdrawal() { throw new Error('temporal unavailable'); } }).starter as never,
  });

  const onceSlug = `w4-once-${suffix}`;
  const twinSlug = `w4-twin-${suffix}`;
  const coolSlug = `w4-cool-${suffix}`;
  const hookSlug = `w4-hook-${suffix}`;
  await publishFlow(app, tokEditorA, flowDefinition(onceSlug, { id: 'on_order', type: 'connections_event', eventName: 'order_created', reentryPolicy: 'once' }, {
    tenant: { connectProfileSlug: 'store-primary', consentPolicy: { cancelOnWithdrawal: true } },
  }));
  await publishFlow(app, tokEditorA, flowDefinition(twinSlug, { id: 'on_order', type: 'connections_event', eventName: 'order_created' }));
  await publishFlow(app, tokEditorA, flowDefinition(coolSlug, { id: 'on_paid', type: 'connections_event', eventName: 'order_paid', reentryPolicy: { kind: 'cooldown', seconds: 3600 } }));
  await publishFlow(app, tokEditorA, flowDefinition(hookSlug, { id: 'hook', type: 'webhook', reentryPolicy: 'once' }));
  await publishFlow(derivedApp, tokDerived, flowDefinition(`w4-derived-${suffix}`, { id: 'on_order', type: 'connections_event', eventName: 'order_created' }));

  const eventsPath = '/v1/ingress/shopify/events';
  let eventSeq = 0;
  const nextEventId = () => `evt-${suffix}-${String(++eventSeq).padStart(5, '0')}`;
  const send = async (path: string, payload: Json, shop = shop1, options: { target?: App; headers?: Record<string, string>; secret?: string } = {}) => {
    const raw = JSON.stringify(payload);
    const headers = options.headers ?? shopifyHeaders({ path, body: raw, ...shop, timestamp: clock.now, ...(options.secret ? { secret: options.secret } : {}) });
    const res = await (options.target ?? app).request(path, { method: 'POST', headers, body: raw });
    return { status: res.status, body: await body(res), headers, raw };
  };
  const order = (orderId: number, customerId: number) => ({
    id: orderId,
    total_price: '120.00',
    email: `buyer${customerId}@example.com`,
    access_token: `shpat_${'a'.repeat(24)}`,
    note: 'leave at the side door',
    customer: { id: customerId, email: `buyer${customerId}@example.com`, first_name: 'Jane', last_name: 'Doe' },
  });
  const personKey = (customerId: number, shop = shop1) => `shopify:${shop.shopId}:customer:${customerId}`;
  const runsFor = (orgId: string, person: string) => withOrgTx(pool, orgId, client => client.query<{ id: string; slug: string; trigger_payload_json: Json; person_key: string | null }>(
    'SELECT r.id, f.slug, r.trigger_payload_json, r.person_key FROM fl_runs r JOIN fl_flows f ON f.org_id=r.org_id AND f.id=r.flow_id WHERE r.person_key=$1 ORDER BY f.slug, r.started_at',
    [person],
  ));

  const unsigned = await app.request(eventsPath, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(unsigned.status, 401);
  const firstPayload = { eventId: nextEventId(), topic: 'orders/create', payload: order(9001, 501) };
  assert.equal((await send(eventsPath, firstPayload, shop1, { secret: 'another-bridge-secret-material-000000001' })).status, 401);
  const stale = JSON.stringify(firstPayload);
  assert.equal((await app.request(eventsPath, { method: 'POST', headers: shopifyHeaders({ path: eventsPath, body: stale, ...shop1, timestamp: clock.now - 301 }), body: stale })).status, 401);
  const tampered = shopifyHeaders({ path: eventsPath, body: stale, ...shop1, timestamp: clock.now });
  assert.equal((await app.request(eventsPath, { method: 'POST', headers: tampered, body: JSON.stringify({ ...firstPayload, topic: 'orders/paid' }) })).status, 401);
  const wrongPath = shopifyHeaders({ path: '/v1/ingress/shopify/redact-shop', body: stale, ...shop1, timestamp: clock.now });
  assert.equal((await app.request(eventsPath, { method: 'POST', headers: wrongPath, body: stale })).status, 401);
  assert.equal(main.log.started.length, 0, 'no rejected delivery starts a run');
  const unlinked = await send(eventsPath, firstPayload, shop3);
  assert.equal(unlinked.status, 403);
  assert.equal(unlinked.body.error, 'shop_not_linked');
  const noBridge = createApp({ ...common, shopifyBridgeSecret: undefined, workflowStarter: main.starter as never } as never);
  assert.equal((await send(eventsPath, firstPayload, shop1, { target: noBridge })).status, 503);

  const first = await send(eventsPath, firstPayload);
  assert.equal(first.status, 200);
  assert.deepEqual([first.body.ok, first.body.status, first.body.eventName, first.body.triggeredRuns], [true, 'accepted', 'order_created', 2]);
  assert.deepEqual(first.body.runs.map((run: Json) => run.flowSlug).sort(), [onceSlug, twinSlug]);
  const replayed = await app.request(eventsPath, { method: 'POST', headers: first.headers, body: first.raw });
  assert.equal(replayed.status, 401, 'a replayed nonce is refused');
  const duplicate = await send(eventsPath, firstPayload);
  assert.deepEqual([duplicate.status, duplicate.body], [200, { ok: true, status: 'duplicate' }]);
  assert.equal(main.log.started.length, 2);

  const firstRuns = await runsFor(orgA, personKey(501));
  assert.equal(firstRuns.rows.length, 2);
  const stored = firstRuns.rows[0]!.trigger_payload_json;
  assert.equal(stored.eventName, 'order_created');
  assert.equal(stored.shopDomain, shop1.shopDomain);
  assert.equal(stored.shopId, shop1.shopId);
  assert.equal(stored.personKey, personKey(501));
  assert.equal(stored.properties.id, 9001);
  assert.equal('access_token' in stored.properties, false, 'raw credentials are stripped before a run is stored');
  assert.ok(!JSON.stringify(main.log.started).includes('shpat_'));

  assert.equal((await send(eventsPath, { eventId: nextEventId(), topic: 'orders/create', payload: order(1, 1), shopDomain: shop2.shopDomain, shopId: shop2.shopId })).body.error, 'shop_mismatch');
  assert.equal((await send(eventsPath, { eventId: 'short', topic: 'orders/create', payload: {} })).status, 400);
  assert.equal((await send(eventsPath, { eventId: nextEventId(), topic: 'orders/create' })).status, 400);
  const unsupported = await send(eventsPath, { eventId: nextEventId(), topic: 'products/update', payload: { id: 1 } });
  assert.deepEqual(unsupported.body, { ok: true, status: 'ignored', reason: 'unsupported_topic', triggeredRuns: 0 });
  const noFlow = await send(eventsPath, { eventId: nextEventId(), topic: 'inventory_levels/update', payload: { inventory_item_id: 77, available: 2 } });
  assert.deepEqual([noFlow.body.status, noFlow.body.eventName, noFlow.body.triggeredRuns], ['ignored', 'inventory_low', 0]);

  const second = await send(eventsPath, { eventId: nextEventId(), topic: 'orders/create', payload: order(9002, 501) });
  assert.deepEqual([second.body.status, second.body.triggeredRuns], ['accepted', 1]);
  assert.deepEqual(second.body.runs.map((run: Json) => run.flowSlug), [twinSlug]);
  assert.deepEqual(second.body.skipped, [{ flowSlug: onceSlug, reason: 'reentry_blocked' }]);
  const third = await send(eventsPath, { eventId: nextEventId(), topic: 'orders/create', payload: order(9003, 502) });
  assert.equal(third.body.triggeredRuns, 2, 'a different customer still enters the once flow');
  clock.now += 6 * 3600;
  const muchLater = await send(eventsPath, { eventId: nextEventId(), topic: 'orders/create', payload: order(9004, 501) });
  assert.deepEqual(muchLater.body.skipped, [{ flowSlug: onceSlug, reason: 'reentry_blocked' }], 'once outlives any cooldown window');
  const onceIds = await flowIds(pool, orgA, onceSlug);
  const onceClaim = await withOrgTx(pool, orgA, client => client.query<{ expires_at: Date | null; metadata_json: Json }>(
    'SELECT expires_at, metadata_json FROM fl_dedupe_keys WHERE scope=$1 AND dedupe_key=$2', [`reentry:${onceIds.flowId}`, `person:${personKey(501)}`]));
  assert.equal(onceClaim.rows[0]!.expires_at, null);
  assert.equal(onceClaim.rows[0]!.metadata_json.blocked_count, 2);

  const paid = (orderId: number, customerId: number) => send(eventsPath, { eventId: nextEventId(), topic: 'orders/paid', payload: order(orderId, customerId) });
  const paidFirst = await paid(9101, 501);
  assert.deepEqual([paidFirst.body.status, paidFirst.body.triggeredRuns], ['accepted', 1]);
  clock.now += 3599;
  const paidBlocked = await paid(9102, 501);
  assert.deepEqual([paidBlocked.body.status, paidBlocked.body.triggeredRuns], ['ignored', 0]);
  assert.deepEqual(paidBlocked.body.skipped, [{ flowSlug: coolSlug, reason: 'reentry_blocked' }]);
  assert.equal((await paid(9103, 503)).body.triggeredRuns, 1, 'cooldown is per entity');
  clock.now += 2;
  const paidAgain = await paid(9104, 501);
  assert.deepEqual([paidAgain.body.status, paidAgain.body.triggeredRuns], ['accepted', 1], 'the cooldown lapses after its window');
  const coolIds = await flowIds(pool, orgA, coolSlug);
  const coolClaim = await withOrgTx(pool, orgA, client => client.query<{ ttl: number }>(
    'SELECT extract(epoch FROM expires_at - created_at)::int AS ttl FROM fl_dedupe_keys WHERE scope=$1 AND dedupe_key=$2', [`reentry:${coolIds.flowId}`, `person:${personKey(501)}`]));
  assert.equal(coolClaim.rows[0]!.ttl, 3600);

  const minted = await body(await app.request(`/v1/flows/${hookSlug}/webhook-token`, { method: 'POST', headers: bearer(tokEditorA), body: '{}' }));
  const hookFirst = await app.request(`/v1/ingress/webhooks/${minted.token}`, { method: 'POST', body: JSON.stringify({ order_id: 'A-1', step: 1 }) });
  assert.equal(hookFirst.status, 202);
  assert.notEqual((await body(hookFirst)).ignored, true);
  const hookSecond = await app.request(`/v1/ingress/webhooks/${minted.token}`, { method: 'POST', body: JSON.stringify({ order_id: 'A-1', step: 2 }) });
  assert.equal(hookSecond.status, 202);
  assert.deepEqual(await body(hookSecond), { ok: true, ignored: true, reason: 'reentry_blocked' });
  const hookOther = await app.request(`/v1/ingress/webhooks/${minted.token}`, { method: 'POST', body: JSON.stringify({ order_id: 'A-2', step: 1 }) });
  assert.notEqual((await body(hookOther)).ignored, true);
  const hookIds = await flowIds(pool, orgA, hookSlug);
  const hookRuns = await withOrgTx(pool, orgA, client => client.query('SELECT 1 FROM fl_runs WHERE flow_id=$1', [hookIds.flowId]));
  assert.equal(hookRuns.rows.length, 2);

  const overlaps = await body(await app.request('/v1/flows/overlaps', { headers: bearer(tokViewerA) }));
  assert.equal(overlaps.ok, true);
  assert.deepEqual(overlaps.overlaps.map((item: Json) => [item.triggerKind, item.eventName, item.flows, item.severity]), [
    ['connections_event', 'order_created', [onceSlug, twinSlug].sort(), 'warning'],
  ]);
  assert.match(overlaps.checkedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual((await body(await app.request('/v1/flows/overlaps', { headers: bearer(tokAdminB) }))).overlaps, []);

  const audit = (token: string, slug: string, input: Json = {}) => app.request(`/v1/flows/${slug}/audit`, { method: 'POST', headers: bearer(token), body: JSON.stringify(input) });
  const storedAudit = await body(await audit(tokViewerA, onceSlug));
  assert.equal(storedAudit.ok, true);
  assert.equal(storedAudit.flowSlug, onceSlug);
  assert.equal(storedAudit.overlaps.length, 1);
  assert.match(storedAudit.checkedAt, /^\d{4}-\d{2}-\d{2}T/);
  const auditCodes = (report: Json) => report.findings.map((item: Json) => `${item.code}:${item.nodeId ?? ''}`);
  assert.ok(auditCodes(storedAudit).includes('FLOW_OVERLAP:'));
  assert.ok(auditCodes(storedAudit).includes('MISSING_ERROR_FLOW:'));
  assert.ok(!auditCodes(storedAudit).some((code: string) => code.startsWith('UNREACHABLE_NODE')));
  const draft = {
    schema: SCHEMA,
    slug: `w4-draft-${suffix}`,
    title: 'Draft audit',
    tenant: { connectProfileSlug: 'crm-main' },
    trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
    nodes: [
      { id: 'lookup', type: 'connect_tool', runMode: 'draft', tool: 'crm.lookup', args: {} },
      { id: 'charge', type: 'http_request', method: 'POST', url: 'https://api.example.com/charge', body: { ref: { $expr: 'steps.lookup.output.id' } } },
      { id: 'orphan', type: 'noop' },
    ],
    edges: [{ from: 'start', port: 'out', to: 'lookup' }, { from: 'lookup', port: 'out', to: 'charge' }],
  };
  assert.equal((await audit(tokViewerA, draft.slug, { definition: draft })).status, 403);
  assert.equal((await audit(tokEditorA, draft.slug)).status, 404);
  assert.equal((await audit(tokAdminB, onceSlug)).status, 404, 'another org cannot audit the flow');
  assert.equal((await audit(tokEditorA, draft.slug, { definition: 'nope' })).status, 400);
  const draftAudit = await body(await audit(tokEditorA, draft.slug, { definition: draft }));
  for (const expected of ['UNREACHABLE_NODE:orphan', 'DRAFT_NODE_REFERENCED:charge', 'MISSING_ERROR_FLOW:', 'UNAPPROVED_EXTERNAL_WRITE:charge', 'UNBOUND_CONNECT_PROFILE:', 'FLOW_OVERLAP:']) {
    assert.ok(auditCodes(draftAudit).includes(expected), `${expected} in ${auditCodes(draftAudit).join(',')}`);
  }
  assert.deepEqual(draftAudit.overlaps[0].flows, [draft.slug, onceSlug, twinSlug].sort());
  assert.equal((await app.request('/v1/connect/bindings/crm-main', { method: 'PUT', headers: bearer(tokEditorA), body: JSON.stringify({ url: 'https://mcp.partner-tools.com/mcp', authKind: 'console_oauth' }) })).status, 201);
  const boundAudit = await body(await audit(tokEditorA, draft.slug, { definition: draft }));
  assert.ok(!auditCodes(boundAudit).includes('UNBOUND_CONNECT_PROFILE:'));

  const recent = await app.request(`/v1/flows/${onceSlug}/recent-events`, { headers: bearer(tokViewerA) });
  assert.equal(recent.status, 200);
  const recentBody = await body(recent);
  assert.equal(recentBody.eventName, 'order_created');
  assert.ok(recentBody.events.length >= 3 && recentBody.events.length <= 25);
  const recentText = JSON.stringify(recentBody);
  for (const leaked of ['@example.com', 'Jane', 'Doe', 'side door', 'shpat_', orgA]) assert.ok(!recentText.includes(leaked), leaked);
  const sampleFor = (eventId: string) => recentBody.events.find((item: Json) => item.eventId === eventId);
  assert.equal(sampleFor(firstPayload.eventId).matchedFilter, true);
  assert.equal(typeof sampleFor(firstPayload.eventId).runId, 'string');
  assert.equal(sampleFor(firstPayload.eventId).payload.id, 9001);
  assert.equal(sampleFor(firstPayload.eventId).payload.customer.id, 501);
  assert.equal(sampleFor(firstPayload.eventId).payload.customer.email, '[redacted]');
  assert.equal(recentBody.events.filter((item: Json) => item.matchedFilter === false).length, 2, 'blocked re-entries show as unmatched samples');
  assert.equal((await app.request(`/v1/flows/${onceSlug}/recent-events`, { headers: bearer(tokAdminB) })).status, 404);
  assert.equal((await app.request(`/v1/flows/w4-missing-${suffix}/recent-events`, { headers: bearer(tokViewerA) })).status, 404);
  assert.equal((await app.request(`/v1/flows/${onceSlug}/recent-events`)).status, 401);

  for (let index = 0; index < 27; index += 1) {
    const refund = await send(eventsPath, { eventId: nextEventId(), topic: 'refunds/create', payload: { id: 7000 + index, order_id: 9001, note: 'refund to jane@example.com' } });
    assert.equal(refund.body.status, 'ignored');
  }
  const ring = await withOrgTx(pool, orgA, client => client.query<{ size: number; ttl: number; text: string }>(
    "SELECT jsonb_array_length(value_json->'samples') AS size, extract(epoch FROM expires_at - to_timestamp($1::double precision))::int AS ttl, value_json::text AS text FROM fl_state_kv WHERE namespace='_recent_events' AND key='refund_created'",
    [clock.now]));
  assert.equal(ring.rows[0]!.size, 25);
  assert.equal(ring.rows[0]!.ttl, 7 * 86_400);
  assert.ok(!ring.rows[0]!.text.includes('jane@example.com'));
  assert.ok(ring.rows[0]!.text.includes('"id": 7026') && !ring.rows[0]!.text.includes('"id": 7000'), 'the ring keeps the newest samples');

  const shop2Event = await send(eventsPath, { eventId: nextEventId(), topic: 'orders/create', payload: order(9501, 700) }, shop2);
  assert.equal(shop2Event.body.triggeredRuns, 2);

  const redactPath = '/v1/ingress/shopify/redact-customer';
  assert.equal((await app.request(redactPath, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
  assert.equal((await send(redactPath, { ...shop1, customerId: '501' }, shop1, { secret: 'another-bridge-secret-material-000000001' })).status, 401);
  assert.equal((await send(redactPath, { customerId: '501' })).body.error, 'shop_mismatch');
  assert.equal((await send(redactPath, { ...shop2, customerId: '501' })).body.error, 'shop_mismatch');
  assert.equal((await send(redactPath, { ...shop1 })).body.error, 'invalid_redact_request');
  assert.equal((await send(redactPath, { ...shop1, customerId: 'bad id!' })).body.error, 'invalid_redact_request');
  const brokenConsent = await send(redactPath, { ...shop1, customerId: '502' }, shop1, { target: brokenConsentApp });
  assert.deepEqual([brokenConsent.status, brokenConsent.body.error], [503, 'consent_signal_failed']);
  assert.equal((await runsFor(orgA, personKey(502))).rows.length, 2, 'a failed consent signal leaves the data untouched for retry');

  const before501 = (await runsFor(orgA, personKey(501))).rows;
  assert.equal(before501.length, 6);
  const redacted = await send(redactPath, { ...shop1, customerId: '501', orderIds: ['9001'] });
  assert.equal(redacted.status, 200);
  assert.equal(redacted.body.ok, true);
  assert.equal(redacted.body.redactedRuns, 6);
  assert.ok(main.log.withdrawals.length >= 1);
  assert.equal(redacted.body.signalledRuns, main.log.withdrawals.length);
  assert.equal(main.log.withdrawals[0]!.personKey, personKey(501));
  assert.equal((await runsFor(orgA, personKey(501))).rows.length, 0, 'person_key is cleared');
  const scrubbedRuns = await withOrgTx(pool, orgA, client => client.query<{ trigger_payload_json: Json; person_key: string | null }>(
    'SELECT trigger_payload_json, person_key FROM fl_runs WHERE id = ANY($1::text[])', [before501.map(row => row.id)]));
  assert.equal(scrubbedRuns.rows.length, 6);
  for (const row of scrubbedRuns.rows) {
    assert.deepEqual(row.trigger_payload_json, { redacted: true, reason: 'gdpr_customer_redact' });
    assert.equal(row.person_key, null);
  }
  const untouched = (await runsFor(orgA, personKey(502))).rows;
  assert.equal(untouched.length, 2);
  assert.equal(untouched[0]!.trigger_payload_json.properties.customer.id, 502);
  const afterRing = await withOrgTx(pool, orgA, client => client.query<{ key: string; value_json: Json }>("SELECT key, value_json FROM fl_state_kv WHERE namespace='_recent_events' ORDER BY key"));
  const remaining = (key: string) => (afterRing.rows.find(row => row.key === key)?.value_json.samples ?? []) as Json[];
  assert.deepEqual(remaining('order_created').map(sample => sample.payload.customer.id).sort(), [502, 700]);
  assert.deepEqual(remaining('order_paid').map(sample => sample.payload.customer.id), [503]);
  assert.equal(remaining('refund_created').length, 0, 'samples tied to a redacted order id are removed');
  const reentryLeft = await withOrgTx(pool, orgA, client => client.query("SELECT 1 FROM fl_dedupe_keys WHERE scope LIKE 'reentry:%' AND dedupe_key=$1", [`person:${personKey(501)}`]));
  assert.equal(reentryLeft.rows.length, 0);
  assert.equal(await auditCount(pool, orgA, 'gdpr.customer_redacted'), 1);
  const auditRow = await withOrgTx(pool, orgA, client => client.query<{ text: string }>("SELECT row_to_json(a)::text AS text FROM fl_audit_log a WHERE action='gdpr.customer_redacted'"));
  assert.ok(!auditRow.rows[0]!.text.includes(':customer:501'), 'the audit entry does not restate the person key');
  const recentAfter = JSON.stringify(await body(await app.request(`/v1/flows/${onceSlug}/recent-events`, { headers: bearer(tokViewerA) })));
  assert.ok(!recentAfter.includes(firstPayload.eventId) || !recentAfter.includes('"id":9001'), 'redacted events no longer expose their payload');
  assert.equal((await send(redactPath, { ...shop1, customerId: '501' })).body.redactedRuns, 0);
  const byPersonKey = await send(redactPath, { ...shop1, personKey: personKey(503) });
  assert.equal(byPersonKey.body.redactedRuns, 1);

  const shopPath = '/v1/ingress/shopify/redact-shop';
  assert.equal((await app.request(shopPath, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
  assert.equal((await send(shopPath, {}, shop2)).body.error, 'shop_mismatch');
  assert.equal((await send(shopPath, { ...shop1 }, shop2)).body.error, 'shop_mismatch');
  const shopRedacted = await send(shopPath, { ...shop2 }, shop2);
  assert.deepEqual([shopRedacted.status, shopRedacted.body], [200, { ok: true, redactedRuns: 2 }]);
  assert.equal((await runsFor(orgA, personKey(700, shop2))).rows.length, 0);
  assert.equal((await runsFor(orgA, personKey(502))).rows.length, 2, 'a linked org keeps data that belongs to its other shop');
  assert.equal(await auditCount(pool, orgA, 'gdpr.shop_redacted'), 1);

  const derivedEvent = await send(eventsPath, { eventId: nextEventId(), topic: 'orders/create', payload: order(9901, 800) }, shop4, { target: derivedApp });
  assert.deepEqual([derivedEvent.status, derivedEvent.body.triggeredRuns], [200, 1]);
  assert.equal((await runsFor(derivedOrg, personKey(800, shop4))).rows.length, 1);
  const derivedRedacted = await send(shopPath, { ...shop4 }, shop4, { target: derivedApp });
  assert.deepEqual(derivedRedacted.body, { ok: true, redactedRuns: 1 });
  const derivedLeft = await withOrgTx(pool, derivedOrg, async client => ({
    runs: (await client.query<{ trigger_payload_json: Json; person_key: string | null }>('SELECT trigger_payload_json, person_key FROM fl_runs')).rows,
    ring: (await client.query("SELECT 1 FROM fl_state_kv WHERE namespace='_recent_events'")).rows.length,
    reentry: (await client.query("SELECT 1 FROM fl_dedupe_keys WHERE scope LIKE 'reentry:%'")).rows.length,
  }));
  assert.deepEqual(derivedLeft.runs, [{ trigger_payload_json: { redacted: true, reason: 'gdpr_shop_redact' }, person_key: null }]);
  assert.deepEqual([derivedLeft.ring, derivedLeft.reentry], [0, 0]);
  const orgBRows = await withOrgTx(pool, orgB, async client => (await client.query('SELECT 1 FROM fl_runs')).rows.length + (await client.query("SELECT 1 FROM fl_state_kv WHERE namespace='_recent_events'")).rows.length);
  assert.equal(orgBRows, 0, 'FORCE RLS keeps every Shopify row out of the other org');
});

test('Postgres 18 API: flow analytics returns node stats, a zero-filled daily series, and alerts on drops only', async (t) => {
  const pool = await connectPool(t);
  if (!pool) return;
  const suffix = randomUUID().slice(0, 8);
  const orgA = `org_w4an_a_${suffix}`;
  const orgB = `org_w4an_b_${suffix}`;
  const tokEditorA = `tok_w4an_ed_${randomUUID()}`;
  const tokViewerA = `tok_w4an_vw_${randomUUID()}`;
  const tokAdminB = `tok_w4an_b_${randomUUID()}`;
  const nowSec = Date.UTC(2026, 10, 20, 12, 0, 0) / 1000;
  const app = createApp({
    pool,
    internalAuthSecret: internalSecret,
    ingressResolver: async () => null,
    ingressRateLimiter: roomyLimiter(),
    controlPlaneRateLimiter: roomyLimiter(),
    workflowStarter: recordingStarter().starter as never,
    nowSec: () => nowSec,
    authResolver: createStaticTokenAuthResolver({
      [tokEditorA]: { orgId: orgA, actorId: 'editor-a', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      [tokViewerA]: { orgId: orgA, actorId: 'viewer-a', orgRole: 'viewer', scopes: ['flows:read'] },
      [tokAdminB]: { orgId: orgB, actorId: 'admin-b', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
  });
  const seed = async (slug: string, perBaselineDay: number, perRecentDay: number) => {
    await publishFlow(app, tokEditorA, flowDefinition(slug, { id: 'start', type: 'manual' }));
    const ids = await flowIds(pool, orgA, slug);
    await withOrgTx(pool, orgA, client => client.query(
      `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_payload_json,started_at)
       SELECT $1 || ':' || d || ':' || n, $2, $3, $4, $1 || ':wf:' || d || ':' || n, $1 || ':run:' || d || ':' || n,
              CASE WHEN n = 1 AND d % 2 = 0 THEN 'failed' ELSE 'succeeded' END, '{}'::jsonb,
              to_timestamp($5::double precision - d * 86400 + 3600)
       FROM generate_series(1, 30) AS d, generate_series(1, GREATEST($6::int, $7::int)) AS n
       WHERE n <= CASE WHEN d <= 7 THEN $7::int ELSE $6::int END`,
      [slug, orgA, ids.flowId, ids.versionId, nowSec, perBaselineDay, perRecentDay],
    ));
    return ids;
  };
  const dropSlug = `w4-drop-${suffix}`;
  const riseSlug = `w4-rise-${suffix}`;
  const quietSlug = `w4-quiet-${suffix}`;
  const emptySlug = `w4-empty-${suffix}`;
  const dropIds = await seed(dropSlug, 6, 2);
  await seed(riseSlug, 6, 20);
  await seed(quietSlug, 2, 0);
  await publishFlow(app, tokEditorA, flowDefinition(emptySlug, { id: 'start', type: 'manual' }));

  await insertStep(pool, orgA, { runId: `${dropSlug}:1:1`, nodeId: 'done', status: 'succeeded', durationMs: 100 });
  await insertStep(pool, orgA, { runId: `${dropSlug}:1:2`, nodeId: 'done', status: 'succeeded', durationMs: 300 });
  await insertStep(pool, orgA, { runId: `${dropSlug}:8:1`, nodeId: 'done', status: 'failed', durationMs: 500 });
  await insertStep(pool, orgA, { runId: `${dropSlug}:8:2`, nodeId: 'done', status: 'skipped' });
  await insertRun(pool, orgA, dropIds, { id: `${dropSlug}:parked`, status: 'waiting_approval', startedAtSec: nowSec - 40 * 86_400 });
  await insertStep(pool, orgA, { runId: `${dropSlug}:parked`, nodeId: 'gate', status: 'waiting_approval' });
  await insertRun(pool, orgA, dropIds, { id: `${dropSlug}:ancient`, status: 'succeeded', startedAtSec: nowSec - 45 * 86_400 });
  await insertStep(pool, orgA, { runId: `${dropSlug}:ancient`, nodeId: 'done', status: 'succeeded', durationMs: 90_000 });

  const analytics = async (token: string, slug: string, query = '') => {
    const res = await app.request(`/v1/flows/${slug}/analytics${query}`, { headers: bearer(token) });
    return { status: res.status, body: await body(res) };
  };
  const dropped = await analytics(tokViewerA, dropSlug);
  assert.equal(dropped.status, 200);
  assert.deepEqual([dropped.body.ok, dropped.body.flowSlug, dropped.body.windowDays], [true, dropSlug, 30]);
  assert.equal(dropped.body.dailySeries.length, 30);
  assert.equal(dropped.body.dailySeries[0].date, '2026-10-22');
  assert.equal(dropped.body.dailySeries[29].date, '2026-11-20');
  assert.deepEqual(dropped.body.dailySeries[29], { date: '2026-11-20', runs: 0, succeeded: 0, failed: 0 }, 'a day with no runs is zero-filled');
  assert.deepEqual(dropped.body.dailySeries[28], { date: '2026-11-19', runs: 2, succeeded: 2, failed: 0 });
  assert.deepEqual(dropped.body.dailySeries[27], { date: '2026-11-18', runs: 2, succeeded: 1, failed: 1 });
  assert.deepEqual(dropped.body.dailySeries[21], { date: '2026-11-12', runs: 6, succeeded: 5, failed: 1 });
  assert.equal(dropped.body.totalRuns, 22 * 6 + 7 * 2);
  assert.equal(dropped.body.totalRuns, dropped.body.dailySeries.reduce((total: number, point: Json) => total + point.runs, 0));
  assert.deepEqual(dropped.body.anomaly, {
    detected: true,
    severity: 'warning',
    baselineDailyAvg: 6,
    recentDailyAvg: 2,
    recentWindowDays: 7,
    dropPercent: 66.67,
    windowDays: 30,
    message: 'Trigger volume dropped 67% over the last 7 day(s) against the prior 23-day baseline.',
  });
  assert.deepEqual(dropped.body.nodes, [
    { nodeId: 'done', waiting: 0, succeeded: 2, failed: 1, skipped: 1, avgDurationMs: 300, p95DurationMs: 480 },
    { nodeId: 'gate', waiting: 1, succeeded: 0, failed: 0, skipped: 0, avgDurationMs: 0, p95DurationMs: 0 },
  ]);

  const risen = await analytics(tokViewerA, riseSlug);
  assert.deepEqual([risen.body.anomaly.detected, risen.body.anomaly.severity, risen.body.anomaly.dropPercent, risen.body.anomaly.recentDailyAvg], [false, 'none', 0, 20], 'a rise never alerts');
  const quiet = await analytics(tokViewerA, quietSlug);
  assert.deepEqual([quiet.body.anomaly.detected, quiet.body.anomaly.dropPercent, quiet.body.anomaly.baselineDailyAvg], [false, 100, 2], 'a low-volume flow never alerts');
  const empty = await analytics(tokViewerA, emptySlug, '?windowDays=3');
  assert.deepEqual(empty.body.dailySeries, [
    { date: '2026-11-18', runs: 0, succeeded: 0, failed: 0 },
    { date: '2026-11-19', runs: 0, succeeded: 0, failed: 0 },
    { date: '2026-11-20', runs: 0, succeeded: 0, failed: 0 },
  ]);
  assert.deepEqual([empty.body.totalRuns, empty.body.nodes, empty.body.anomaly.detected, empty.body.anomaly.recentWindowDays], [0, [], false, 1]);

  assert.equal((await analytics(tokViewerA, dropSlug, '?windowDays=500')).body.windowDays, 90);
  assert.equal((await analytics(tokViewerA, dropSlug, '?windowDays=500')).body.dailySeries.length, 90);
  assert.equal((await analytics(tokViewerA, dropSlug, '?windowDays=0')).body.windowDays, 1);
  const nine = await analytics(tokViewerA, dropSlug, '?windowDays=9');
  assert.deepEqual([nine.body.dailySeries.length, nine.body.anomaly.recentWindowDays, nine.body.anomaly.windowDays], [9, 3, 9]);
  assert.equal((await analytics(tokViewerA, dropSlug, '?windowDays=abc')).status, 400);
  assert.equal((await analytics(tokViewerA, `w4-none-${suffix}`)).status, 404);
  assert.equal((await analytics(tokAdminB, dropSlug)).status, 404, 'another org cannot read the analytics');
  assert.equal((await app.request(`/v1/flows/${dropSlug}/analytics`)).status, 401);
});

test('Postgres 18 API: bulk retry, bulk cancel, backfill and Agent Ops approvals are gated, deduped, audited and org-scoped', async (t) => {
  const pool = await connectPool(t);
  if (!pool) return;
  const suffix = randomUUID().slice(0, 8);
  const orgA = `org_w4ro_a_${suffix}`;
  const orgB = `org_w4ro_b_${suffix}`;
  const tokEditorA = `tok_w4ro_ed_${randomUUID()}`;
  const tokViewerA = `tok_w4ro_vw_${randomUUID()}`;
  const tokApproverA = `tok_w4ro_ap_${randomUUID()}`;
  const tokAdminB = `tok_w4ro_b_${randomUUID()}`;
  const clock = { now: Math.floor(Date.now() / 1000) };
  let cancelFails = false;
  const cancelling = recordingStarter({
    async cancelWorkflow(req: Json) {
      if (cancelFails) throw new Error('bridge down');
      cancelling.log.cancels.push(req);
    },
  });
  const common = {
    pool,
    internalAuthSecret: internalSecret,
    ingressResolver: async () => null,
    ingressRateLimiter: roomyLimiter(),
    controlPlaneRateLimiter: roomyLimiter(),
    nowSec: () => clock.now,
    authResolver: createStaticTokenAuthResolver({
      [tokEditorA]: { orgId: orgA, actorId: 'editor-a', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      [tokViewerA]: { orgId: orgA, actorId: 'viewer-a', orgRole: 'viewer', scopes: ['flows:read'] },
      [tokApproverA]: { orgId: orgA, actorId: 'approver-a', orgRole: 'approver', scopes: ['flows:read', 'flows:write'] },
      [tokAdminB]: { orgId: orgB, actorId: 'admin-b', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
  };
  const app = createApp({ ...common, workflowStarter: cancelling.starter as never });
  const plain = recordingStarter();
  const noCancelApp = createApp({ ...common, workflowStarter: plain.starter as never });
  const post = async (token: string, path: string, input: unknown, target: App = app) => {
    const res = await target.request(path, { method: 'POST', headers: bearer(token), body: JSON.stringify(input) });
    return { status: res.status, body: await body(res) };
  };

  const flowSlug = `w4-ops-${suffix}`;
  const onceSlug = `w4-ops-once-${suffix}`;
  const draftOnlySlug = `w4-ops-draft-${suffix}`;
  await publishFlow(app, tokEditorA, flowDefinition(flowSlug, { id: 'start', type: 'manual' }));
  await publishFlow(app, tokEditorA, flowDefinition(onceSlug, { id: 'start', type: 'manual', reentryPolicy: 'once' }));
  await publishFlow(app, tokAdminB, flowDefinition(`w4-ops-b-${suffix}`, { id: 'start', type: 'manual' }));
  assert.equal((await app.request('/v1/flows', { method: 'POST', headers: bearer(tokEditorA), body: JSON.stringify({ slug: draftOnlySlug, title: 'Never published' }) })).status, 201);
  const ids = await flowIds(pool, orgA, flowSlug);
  const idsB = await flowIds(pool, orgB, `w4-ops-b-${suffix}`);
  const run = (name: string) => `w4run-${suffix}-${name}`;
  const old = clock.now - 3600;
  await insertRun(pool, orgA, ids, { id: run('failed'), status: 'failed', startedAtSec: old });
  await insertStep(pool, orgA, { runId: run('failed'), nodeId: 'done', status: 'failed', durationMs: 10 });
  await insertRun(pool, orgA, ids, { id: run('cancelled'), status: 'cancelled', startedAtSec: old });
  await insertRun(pool, orgA, ids, { id: run('succeeded'), status: 'succeeded', startedAtSec: old });
  await insertRun(pool, orgA, ids, { id: run('running'), status: 'running', startedAtSec: old });
  await insertRun(pool, orgA, ids, { id: run('waiting'), status: 'waiting', startedAtSec: old });
  await insertRun(pool, orgA, ids, { id: run('stuck'), status: 'running', startedAtSec: old });
  await insertRun(pool, orgB, idsB, { id: run('other-org'), status: 'failed', startedAtSec: old });
  await insertRun(pool, orgB, idsB, { id: run('other-org-live'), status: 'running', startedAtSec: old });
  const statusOf = async (orgId: string, id: string) =>
    (await withOrgTx(pool, orgId, client => client.query<{ status: string }>('SELECT status FROM fl_runs WHERE id=$1', [id]))).rows[0]?.status;

  assert.equal((await post(tokViewerA, '/v1/runs/bulk-retry', { runIds: [run('failed')] })).status, 403);
  assert.equal((await post(tokApproverA, '/v1/runs/bulk-retry', { runIds: [run('failed')] })).status, 403);
  assert.equal((await post(tokEditorA, '/v1/runs/bulk-retry', { runIds: [] })).status, 400);
  assert.equal((await post(tokEditorA, '/v1/runs/bulk-retry', { runIds: 'all' })).status, 400);
  assert.equal((await post(tokEditorA, '/v1/runs/bulk-retry', { runIds: ['bad id'] })).status, 400);
  const tooMany = await post(tokEditorA, '/v1/runs/bulk-retry', { runIds: Array.from({ length: 101 }, (_, index) => `r${index}`) });
  assert.deepEqual([tooMany.status, tooMany.body.limit], [400, 100]);
  assert.equal(cancelling.log.started.length, 0);

  const retried = await post(tokEditorA, '/v1/runs/bulk-retry', { runIds: [run('failed'), run('cancelled'), run('succeeded'), run('other-org'), run('missing'), run('failed')] });
  assert.equal(retried.status, 200);
  assert.deepEqual([retried.body.ok, retried.body.operation, retried.body.requested, retried.body.succeeded, retried.body.failed], [true, 'retry', 5, 2, 3]);
  assert.deepEqual(retried.body.results, [
    { runId: run('failed'), ok: true },
    { runId: run('cancelled'), ok: true },
    { runId: run('succeeded'), ok: false, error: 'run_not_retryable' },
    { runId: run('other-org'), ok: false, error: 'not_found' },
    { runId: run('missing'), ok: false, error: 'not_found' },
  ]);
  assert.equal(cancelling.log.started.length, 2);
  for (const started of cancelling.log.started) assert.equal(started.orgId, orgA);
  const again = await post(tokEditorA, '/v1/runs/bulk-retry', { runIds: [run('failed')] });
  assert.deepEqual(again.body.results, [{ runId: run('failed'), ok: true }]);
  assert.equal(cancelling.log.started.length, 2, 'a repeated bulk retry is idempotent');
  assert.equal(await statusOf(orgB, run('other-org')), 'failed');
  assert.equal(await auditCount(pool, orgA, 'run.bulk_retry'), 2);
  assert.equal(await auditCount(pool, orgB, 'run.bulk_retry'), 0);

  assert.equal((await post(tokViewerA, '/v1/runs/bulk-cancel', { runIds: [run('running')] })).status, 403);
  assert.equal((await post(tokEditorA, '/v1/runs/bulk-cancel', { runIds: [run('running')], reason: '' })).status, 400);
  assert.equal((await post(tokEditorA, '/v1/runs/bulk-cancel', { runIds: [run('running')], reason: `key sk_live_${'c'.repeat(24)}` })).status, 400);
  assert.equal((await post(tokEditorA, '/v1/runs/bulk-cancel', { runIds: Array.from({ length: 101 }, (_, index) => `r${index}`) })).status, 400);
  const unavailable = await post(tokEditorA, '/v1/runs/bulk-cancel', { runIds: [run('running')] }, noCancelApp);
  assert.deepEqual(unavailable.body.results, [{ runId: run('running'), ok: false, error: 'cancel_unavailable' }]);
  assert.equal(await statusOf(orgA, run('running')), 'running');
  const cancelled = await post(tokEditorA, '/v1/runs/bulk-cancel', { runIds: [run('running'), run('waiting'), run('succeeded'), run('other-org-live'), run('missing')], reason: 'bad batch' });
  assert.deepEqual([cancelled.status, cancelled.body.operation, cancelled.body.requested, cancelled.body.succeeded, cancelled.body.failed], [200, 'cancel', 5, 2, 3]);
  assert.deepEqual(cancelled.body.results, [
    { runId: run('running'), ok: true },
    { runId: run('waiting'), ok: true },
    { runId: run('succeeded'), ok: false, error: 'run_not_active' },
    { runId: run('other-org-live'), ok: false, error: 'not_found' },
    { runId: run('missing'), ok: false, error: 'not_found' },
  ]);
  assert.deepEqual(cancelling.log.cancels, [
    { orgId: orgA, workflowId: `${orgA}:wf:${run('running')}`, reason: 'bad batch' },
    { orgId: orgA, workflowId: `${orgA}:wf:${run('waiting')}`, reason: 'bad batch' },
  ]);
  assert.equal(await statusOf(orgA, run('running')), 'cancelled');
  assert.equal(await statusOf(orgA, run('waiting')), 'cancelled');
  assert.equal(await statusOf(orgB, run('other-org-live')), 'running');
  cancelFails = true;
  const bridgeDown = await post(tokEditorA, '/v1/runs/bulk-cancel', { runIds: [run('stuck')] });
  assert.deepEqual(bridgeDown.body.results, [{ runId: run('stuck'), ok: false, error: 'cancel_failed' }]);
  assert.equal(await statusOf(orgA, run('stuck')), 'running', 'a run is only marked cancelled after the worker accepts the signal');
  assert.equal(await auditCount(pool, orgA, 'run.bulk_cancel'), 3);

  const backfillPath = `/v1/flows/${flowSlug}/backfill`;
  const items = [{ order_id: 'bf-1', total: 10 }, { order_id: 'bf-2', total: 20 }, { total: 10, order_id: 'bf-1' }];
  assert.equal((await post(tokViewerA, backfillPath, { items })).status, 403);
  assert.equal((await post(tokEditorA, backfillPath, { items: [] })).status, 400);
  assert.equal((await post(tokEditorA, backfillPath, { items, idempotencyPrefix: 'bad prefix' })).status, 400);
  assert.equal((await post(tokEditorA, backfillPath, { items, dryRun: 'yes' })).status, 400);
  const overLimit = await post(tokEditorA, backfillPath, { items: Array.from({ length: 101 }, (_, index) => ({ order_id: `x-${index}` })) });
  assert.deepEqual([overLimit.status, overLimit.body.limit], [400, 100]);
  const secretItem = await post(tokEditorA, backfillPath, { items: [{ order_id: 'bf-9', api_key: `sk_live_${'d'.repeat(24)}` }] });
  assert.deepEqual([secretItem.status, secretItem.body.error], [422, 'raw_secrets_forbidden']);
  assert.equal((await post(tokEditorA, `/v1/flows/${draftOnlySlug}/backfill`, { items })).status, 404);
  assert.equal((await post(tokAdminB, backfillPath, { items })).status, 404, 'another org cannot backfill the flow');
  const startedBefore = cancelling.log.started.length;
  const preview = await post(tokEditorA, backfillPath, { items, dryRun: true });
  assert.deepEqual(
    [preview.status, preview.body.dryRun, preview.body.requested, preview.body.wouldStart, preview.body.started, preview.body.duplicates],
    [200, true, 3, 3, 0, 0],
  );
  assert.equal(cancelling.log.started.length, startedBefore, 'a dry run starts nothing');
  assert.equal(await auditCount(pool, orgA, 'flow.backfill_started'), 0);
  const filled = await post(tokEditorA, backfillPath, { items: [...items, 'not-an-object'] });
  assert.deepEqual(
    [filled.status, filled.body.flowSlug, filled.body.idempotencyPrefix, filled.body.requested, filled.body.started, filled.body.duplicates, filled.body.failed],
    [200, flowSlug, 'backfill', 4, 2, 1, 1],
  );
  assert.deepEqual(filled.body.results.map((item: Json) => item.status), ['started', 'started', 'duplicate', 'invalid']);
  assert.equal(filled.body.results[0].workflowId, filled.body.results[2].workflowId);
  assert.ok(filled.body.results[0].workflowId.startsWith(`${orgA}:${flowSlug}:backfill:backfill:`));
  assert.equal(cancelling.log.started.length, startedBefore + 2);
  const refilled = await post(tokEditorA, backfillPath, { items });
  assert.deepEqual([refilled.body.started, refilled.body.duplicates], [0, 3]);
  const secondWave = await post(tokEditorA, backfillPath, { items, idempotencyPrefix: 'wave-2' });
  assert.deepEqual([secondWave.body.started, secondWave.body.duplicates], [2, 1]);
  const backfilled = await withOrgTx(pool, orgA, client => client.query<{ trigger_payload_json: Json; trigger_event_id: string }>(
    "SELECT trigger_payload_json, trigger_event_id FROM fl_runs WHERE flow_id=$1 AND trigger_event_id LIKE 'backfill:backfill:%' ORDER BY trigger_payload_json->>'order_id'", [ids.flowId]));
  assert.deepEqual(backfilled.rows.map(row => row.trigger_payload_json), [{ order_id: 'bf-1', total: 10 }, { order_id: 'bf-2', total: 20 }]);
  const oncePath = `/v1/flows/${onceSlug}/backfill`;
  const onceFill = await post(tokEditorA, oncePath, { items: [{ order_id: 'bf-1', attempt: 1 }, { order_id: 'bf-1', attempt: 2 }, { order_id: 'bf-3', attempt: 1 }] });
  assert.deepEqual(onceFill.body.results.map((item: Json) => item.status), ['started', 'reentry_blocked', 'started']);
  assert.deepEqual([onceFill.body.started, onceFill.body.skipped], [2, 1]);
  const oncePreview = await post(tokEditorA, oncePath, { items: [{ order_id: 'bf-1', attempt: 3 }, { order_id: 'bf-4', attempt: 1 }], dryRun: true });
  assert.deepEqual(oncePreview.body.results.map((item: Json) => item.status), ['reentry_blocked', 'would_start']);
  assert.equal(await auditCount(pool, orgA, 'flow.backfill_started'), 4);

  await insertRun(pool, orgA, ids, { id: run('agent-ok'), status: 'succeeded', startedAtSec: clock.now - 600, triggerEventId: 'agent:handoff-1' });
  await insertStep(pool, orgA, { runId: run('agent-ok'), nodeId: 'agent', status: 'succeeded', output: { totalTokens: 1200, turnsUsed: 3, costUsd: 0.0125 } });
  await insertRun(pool, orgA, ids, { id: run('agent-bad'), status: 'failed', startedAtSec: clock.now - 500, triggerEventId: 'agent:handoff-2' });
  await insertStep(pool, orgA, { runId: run('agent-bad'), nodeId: 'agent', status: 'failed', output: { totalTokens: 800, turnsUsed: 5 } });
  await insertRun(pool, orgA, ids, { id: run('agent-old'), status: 'succeeded', startedAtSec: clock.now - 20 * 86_400, triggerEventId: 'agent:handoff-0' });
  await insertRun(pool, orgA, ids, { id: run('gate-1'), status: 'waiting_approval', startedAtSec: clock.now - 400 });
  await insertStep(pool, orgA, { runId: run('gate-1'), nodeId: 'gate', status: 'waiting_approval', actionId: 'act_gate_1' });
  await insertRun(pool, orgA, ids, { id: run('gate-2'), status: 'waiting_approval', startedAtSec: clock.now - 300 });
  await insertStep(pool, orgA, { runId: run('gate-2'), nodeId: 'gate', status: 'waiting_approval', actionId: 'act_gate_2' });
  await insertRun(pool, orgA, ids, { id: run('gate-3'), status: 'waiting_approval', startedAtSec: clock.now - 200 });
  await insertStep(pool, orgA, { runId: run('gate-3'), nodeId: 'gate', status: 'waiting_approval' });
  await insertRun(pool, orgB, idsB, { id: run('gate-b'), status: 'waiting_approval', startedAtSec: clock.now - 200 });
  await insertStep(pool, orgB, { runId: run('gate-b'), nodeId: 'gate', status: 'waiting_approval', actionId: 'act_gate_b' });

  assert.equal((await app.request('/v1/agent-ops/summary')).status, 401);
  assert.equal((await app.request('/v1/agent-ops/summary?windowDays=soon', { headers: bearer(tokViewerA) })).status, 400);
  const summary = await body(await app.request('/v1/agent-ops/summary', { headers: bearer(tokViewerA) }));
  assert.deepEqual(
    [summary.ok, summary.windowDays, summary.runs, summary.succeeded, summary.failed, summary.pendingApprovals, summary.totalTokens, summary.totalCostUsd, summary.avgTurns],
    [true, 7, 2, 1, 1, 3, 2000, 0.0125, 4],
  );
  assert.deepEqual(summary.waitingApprovals.map((item: Json) => [item.runId, item.flowSlug, item.nodeId, item.decidable]), [
    [run('gate-1'), flowSlug, 'gate', true],
    [run('gate-2'), flowSlug, 'gate', true],
    [run('gate-3'), flowSlug, 'gate', false],
  ]);
  assert.deepEqual(summary.handoffs, { total: 0, recent: [] });
  assert.deepEqual(summary.activeAgents, []);
  assert.deepEqual(summary.callbackOutbox, { registeredCallbacks: 0, pending: 0, retrying: 0, maxAttempts: 0, oldestAgeSec: 0, health: 'idle' });
  assert.equal((await body(await app.request('/v1/agent-ops/summary?windowDays=30', { headers: bearer(tokViewerA) }))).runs, 3);
  const summaryB = await body(await app.request('/v1/agent-ops/summary', { headers: bearer(tokAdminB) }));
  assert.deepEqual([summaryB.runs, summaryB.totalTokens, summaryB.waitingApprovals.map((item: Json) => item.runId)], [0, 0, [run('gate-b')]]);

  const decide = (token: string, runId: string, input: unknown, target: App = app) => post(token, `/v1/agent-ops/approvals/${runId}/decide`, input, target);
  assert.equal((await decide(tokViewerA, run('gate-1'), { decision: 'approved' })).status, 403);
  assert.equal((await decide(tokEditorA, run('gate-1'), { decision: 'maybe' })).status, 400);
  assert.equal((await decide(tokEditorA, run('gate-1'), { decision: 'approved', reason: `token sk_live_${'e'.repeat(24)}` })).status, 400);
  assert.equal((await decide(tokEditorA, run('missing'), { decision: 'approved' })).status, 404);
  assert.equal((await decide(tokEditorA, run('gate-b'), { decision: 'approved' })).status, 404, 'another org approval is invisible');
  const notWaiting = await decide(tokEditorA, run('succeeded'), { decision: 'approved' });
  assert.deepEqual([notWaiting.status, notWaiting.body.error], [409, 'not_waiting_approval']);
  const noAction = await decide(tokEditorA, run('gate-3'), { decision: 'approved' });
  assert.deepEqual([noAction.status, noAction.body.error], [409, 'approval_action_unavailable']);
  const wrongNode = await decide(tokEditorA, run('gate-1'), { decision: 'approved', nodeId: 'other_gate' });
  assert.deepEqual([wrongNode.status, wrongNode.body.error], [409, 'not_waiting_approval']);
  assert.equal(cancelling.log.decisions.length, 0);

  const approved = await decide(tokApproverA, run('gate-1'), { decision: 'approved', reason: 'checked the order' });
  assert.deepEqual([approved.status, approved.body], [200, { ok: true, runId: run('gate-1'), nodeId: 'gate', actionId: 'act_gate_1', decision: 'approved', signalled: true }]);
  assert.deepEqual(cancelling.log.decisions, [{
    workflowId: `${orgA}:wf:${run('gate-1')}`, orgId: orgA, actionId: 'act_gate_1', decision: 'approved', decidedAt: new Date(clock.now * 1000).toISOString(), reason: 'checked the order',
  }]);
  const repeat = await decide(tokEditorA, run('gate-1'), { decision: 'rejected' });
  assert.deepEqual([repeat.status, repeat.body.error], [409, 'already_decided']);
  assert.equal(cancelling.log.decisions.length, 1, 'a second decision never reaches the worker');
  const rejected = await decide(tokEditorA, run('gate-2'), { decision: 'rejected' });
  assert.deepEqual([rejected.status, rejected.body.decision], [200, 'rejected']);
  assert.deepEqual([cancelling.log.decisions[1]!.decision, cancelling.log.decisions[1]!.actionId, 'reason' in cancelling.log.decisions[1]!], ['declined', 'act_gate_2', false]);
  assert.equal(await auditCount(pool, orgA, 'approval.decided'), 2);
  assert.equal(await auditCount(pool, orgB, 'approval.decided'), 0);

  const failingSignal = recordingStarter({ async signalDecision() { throw new Error('bridge down'); } });
  const failingApp = createApp({ ...common, workflowStarter: failingSignal.starter as never });
  await insertRun(pool, orgA, ids, { id: run('gate-4'), status: 'waiting_approval', startedAtSec: clock.now - 100 });
  await insertStep(pool, orgA, { runId: run('gate-4'), nodeId: 'gate', status: 'waiting_approval', actionId: 'act_gate_4' });
  const signalDown = await decide(tokEditorA, run('gate-4'), { decision: 'approved' }, failingApp);
  assert.deepEqual([signalDown.status, signalDown.body.error], [503, 'decision_signal_failed']);
  assert.equal((await decide(tokEditorA, run('gate-4'), { decision: 'approved' })).status, 200, 'a failed signal releases the claim so the decision can be retried');
  const noSignalApp = createApp({ ...common, workflowStarter: { startWorkflow: recordingStarter().starter.startWorkflow } as never });
  assert.equal((await decide(tokEditorA, run('gate-3'), { decision: 'approved' }, noSignalApp)).status, 503);
});

test('Postgres 18 API: blobs stay inside the org directory, public form and chat metadata leak nothing, and email ingress stores org-scoped attachments', async (t) => {
  const pool = await connectPool(t);
  if (!pool) return;
  const blobDir = await mkdtemp(join(tmpdir(), 'flows-w4b-blobs-'));
  t.after(async () => { await rm(blobDir, { recursive: true, force: true }); });
  const suffix = randomUUID().slice(0, 8);
  const orgA = `org_w4be_a_${suffix}`;
  const orgB = `org_w4be_b_${suffix}`;
  const tokEditorA = `tok_w4be_ed_${randomUUID()}`;
  const tokViewerA = `tok_w4be_vw_${randomUUID()}`;
  const tokAdminB = `tok_w4be_b_${randomUUID()}`;
  const clock = { now: Math.floor(Date.now() / 1000) };
  const emailSecret = `inbound-email-hmac-${randomUUID()}`;
  const formSecret = `form-hmac-${randomUUID()}`;
  const recorded = recordingStarter();
  const common = {
    pool,
    internalAuthSecret: internalSecret,
    ingressResolver: async () => null,
    ingressRateLimiter: roomyLimiter(),
    controlPlaneRateLimiter: roomyLimiter(),
    workflowStarter: recorded.starter as never,
    nowSec: () => clock.now,
    webhookSecretResolver: (ref: string, orgId: string) => (orgId !== orgA ? null : ref === 'vault:email/inbound' ? emailSecret : ref === 'vault:forms/hmac' ? formSecret : null),
    authResolver: createStaticTokenAuthResolver({
      [tokEditorA]: { orgId: orgA, actorId: 'editor-a', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      [tokViewerA]: { orgId: orgA, actorId: 'viewer-a', orgRole: 'viewer', scopes: ['flows:read'] },
      [tokAdminB]: { orgId: orgB, actorId: 'admin-b', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
  };
  const app = createApp({ ...common, blobDir, blobStore: new InMemoryBlobStore() });
  const noDirApp = createApp(common);

  const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(2048)]);
  const pdfSha = createHash('sha256').update(pdf).digest('hex');
  const upload = (token: string, bytes: Uint8Array, headers: Record<string, string>, target: App = app) =>
    target.request('/v1/blobs', { method: 'POST', headers: { authorization: `Bearer ${token}`, ...headers }, body: bytes as BodyInit });
  assert.equal((await app.request('/v1/blobs', { method: 'POST', headers: { 'content-type': 'application/pdf' }, body: pdf })).status, 401);
  assert.equal((await upload(tokViewerA, pdf, { 'content-type': 'application/pdf' })).status, 403);
  assert.equal((await upload(tokEditorA, new Uint8Array(0), { 'content-type': 'application/pdf' })).status, 400);
  const noType = await upload(tokEditorA, pdf, { 'content-type': '' });
  assert.equal(noType.status, 400);
  assert.equal((await upload(tokEditorA, pdf, { 'content-type': 'application/pdf', 'x-filename': '..%2F..%2Fetc%2Fpasswd' })).status, 400);
  assert.equal((await upload(tokEditorA, pdf, { 'content-type': 'application/pdf', 'x-filename': '%E0%A4%A' })).status, 400);
  assert.equal((await upload(tokEditorA, pdf, { 'content-type': 'application/pdf' }, noDirApp)).status, 503);
  const uploaded = await upload(tokEditorA, pdf, { 'content-type': 'Application/PDF; charset=binary', 'x-filename': encodeURIComponent('invoice 42.pdf') });
  assert.equal(uploaded.status, 201);
  const uploadedBody = await body(uploaded);
  assert.deepEqual(uploadedBody, { ok: true, blob: { $blob: { sha256: pdfSha, contentType: 'application/pdf', bytes: pdf.byteLength, filename: 'invoice 42.pdf' } } });
  assert.equal(isBlobRef(uploadedBody.blob), true);
  assert.deepEqual(await readFile(join(blobDir, orgA, pdfSha)), pdf);
  const tooLarge = await upload(tokEditorA, new Uint8Array(25 * 1024 * 1024 + 1), { 'content-type': 'application/octet-stream' });
  assert.equal(tooLarge.status, 413);

  const download = (token: string, sha: string, target: App = app) => target.request(`/v1/blobs/${sha}`, { headers: { authorization: `Bearer ${token}` } });
  const fetched = await download(tokViewerA, pdfSha);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.headers.get('content-disposition'), `attachment; filename="${pdfSha}"`);
  assert.equal(fetched.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(fetched.headers.get('content-type'), 'application/octet-stream');
  assert.equal(fetched.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), pdf);
  assert.equal((await download(tokAdminB, pdfSha)).status, 404, 'another org cannot read the blob by its digest');
  assert.equal((await app.request(`/v1/blobs/${pdfSha}`)).status, 401);
  for (const probe of ['..%2F' + orgA + '%2F' + pdfSha, `${orgA}%2F${pdfSha}`, pdfSha.toUpperCase(), `${pdfSha}0`, pdfSha.slice(1), '%2e%2e']) {
    assert.notEqual((await download(tokAdminB, probe)).status, 200, probe);
    assert.notEqual((await download(tokEditorA, probe)).status, 200, probe);
  }
  assert.equal(await readOrgBlob(blobDir, orgB, pdfSha), null);
  assert.equal(await readOrgBlob(blobDir, `../${orgA}`, pdfSha), null);
  assert.equal(await readOrgBlob(blobDir, orgA, `../${orgA}/${pdfSha}`), null);
  assert.deepEqual(await readOrgBlob(blobDir, orgA, pdfSha), pdf);
  const linkedOrg = `org_w4be_link_${suffix}`;
  await symlink(join(blobDir, orgA), join(blobDir, linkedOrg));
  assert.equal(await readOrgBlob(blobDir, linkedOrg, pdfSha), null, 'a symlinked org directory is refused');
  await assert.rejects(putOrgBlob(blobDir, linkedOrg, pdf));
  await assert.rejects(putOrgBlob(blobDir, '../escape', pdf));
  const sameBytesB = await upload(tokAdminB, pdf, { 'content-type': 'application/pdf' });
  assert.equal(sameBytesB.status, 201);
  assert.equal((await download(tokAdminB, pdfSha)).status, 200);
  assert.deepEqual(await readFile(join(blobDir, orgB, pdfSha)), pdf);

  const legacy = await app.request('/v1/blobs', { method: 'POST', headers: bearer(tokEditorA), body: JSON.stringify({ contentBase64: Buffer.from('legacy envelope').toString('base64') }) });
  assert.equal(legacy.status, 201);
  const legacyBody = await body(legacy);
  assert.ok(legacyBody.blobRef.$blobRef, 'the existing base64 contract still answers');
  assert.equal((await app.request(`/v1/blobs/${legacyBody.sha256}`, { headers: bearer(tokEditorA) })).status, 200);
  const jsonDocument = await upload(tokEditorA, Buffer.from(JSON.stringify({ rows: [1, 2, 3] })), { 'content-type': 'application/json' });
  assert.equal(jsonDocument.status, 201);
  assert.equal((await body(jsonDocument)).blob.$blob.contentType, 'application/json');

  const formSlug = `w4-form-${suffix}`;
  const chatSlug = `w4-chat-${suffix}`;
  await publishFlow(app, tokEditorA, {
    schema: SCHEMA,
    slug: formSlug,
    title: 'Internal intake pipeline',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: {
      id: 'form_start',
      type: 'form',
      authMode: 'public_signed',
      title: 'Ops Request',
      description: 'Tell us what you need.',
      submitLabel: 'Send',
      filter: { op: 'neq', path: 'fields.priority', value: 'spam' },
      fields: [
        { name: 'email', label: 'Email', type: 'email', required: true },
        { name: 'priority', label: 'Priority', type: 'select', required: true, options: ['low', 'urgent', 'spam'] },
        { name: 'details', label: 'Details', type: 'textarea' },
      ],
    },
    nodes: [{ id: 'reply', type: 'respond_to_webhook', status: 200, headers: { 'content-type': 'application/json' }, body: { ok: true, marker: 'internal-node-config' } }],
    edges: [{ from: 'form_start', port: 'out', to: 'reply' }],
  });
  await publishFlow(app, tokEditorA, flowDefinition(chatSlug, {
    id: 'chat_start', type: 'chat', authMode: 'authenticated', title: 'Ops Assistant', welcomeMessage: 'How can we help?', sessionKeyPath: 'metadata.thread_key', maxMessageBytes: 512,
  }));
  const formToken = (await body(await app.request(`/v1/flows/${formSlug}/form-token`, { method: 'POST', headers: bearer(tokEditorA), body: JSON.stringify({ webhook_secret_ref: 'vault:forms/hmac' }) }))).token as string;
  const chatToken = (await body(await app.request(`/v1/flows/${chatSlug}/chat-token`, { method: 'POST', headers: bearer(tokEditorA), body: '{}' }))).token as string;
  assert.ok(formToken.startsWith('flf_') && chatToken.startsWith('flc_'));

  const formMeta = await app.request(`/v1/ingress/form/${formToken}`);
  assert.equal(formMeta.status, 200);
  assert.equal(formMeta.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(formMeta.headers.get('cache-control'), 'no-store');
  const formText = await formMeta.text();
  assert.deepEqual(JSON.parse(formText), {
    ok: true,
    kind: 'form',
    title: 'Ops Request',
    description: 'Tell us what you need.',
    submitLabel: 'Send',
    fields: [
      { name: 'email', label: 'Email', type: 'email', required: true },
      { name: 'priority', label: 'Priority', type: 'select', required: true, options: ['low', 'urgent', 'spam'] },
      { name: 'details', label: 'Details', type: 'textarea', required: false },
    ],
    authMode: 'public_signed',
    active: true,
  });
  const chatMeta = await app.request(`/v1/ingress/chat/${chatToken}`);
  assert.equal(chatMeta.status, 200);
  const chatText = await chatMeta.text();
  assert.deepEqual(JSON.parse(chatText), { ok: true, kind: 'chat', title: 'Ops Assistant', welcomeMessage: 'How can we help?', authMode: 'authenticated', active: true });
  const formIds = await flowIds(pool, orgA, formSlug);
  for (const leaked of [orgA, formSlug, chatSlug, formIds.flowId, formIds.versionId, 'vault:forms/hmac', formSecret, 'respond_to_webhook', 'internal-node-config', 'Internal intake pipeline', 'filter', 'sessionKeyPath', 'thread_key', 'maxMessageBytes', 'store-primary', formToken, chatToken]) {
    assert.ok(!formText.includes(leaked) && !chatText.includes(leaked), leaked);
  }
  assert.equal((await app.request(`/v1/ingress/form/${chatToken}`)).status, 404, 'a chat token does not resolve as a form');
  assert.equal((await app.request(`/v1/ingress/chat/${formToken}`)).status, 404);
  assert.equal((await app.request('/v1/ingress/form/flf_unknown_token_value')).status, 404);
  assert.equal((await app.request(`/v1/ingress/form/${'x'.repeat(300)}`)).status, 404);

  const emailSlug = `w4-mail-${suffix}`;
  await publishFlow(app, tokEditorA, flowDefinition(emailSlug, {
    id: 'mail_in', type: 'email', toAddressPattern: 'invoices+*@acme.example', fromAllowlist: ['@vendor.example', 'boss@acme.example'], includeAttachments: true, maxAttachmentBytes: 4096,
  }));
  const mintEmail = (token: string, input: unknown) => app.request(`/v1/flows/${emailSlug}/email-token`, { method: 'POST', headers: bearer(token), body: JSON.stringify(input) });
  assert.equal((await mintEmail(tokViewerA, { webhook_secret_ref: 'vault:email/inbound' })).status, 403);
  const needsSecret = await mintEmail(tokEditorA, {});
  assert.deepEqual([needsSecret.status, (await body(needsSecret)).error], [422, 'webhook_secret_ref_required']);
  assert.equal((await mintEmail(tokEditorA, { webhook_secret_ref: 'vault:email/unknown' })).status, 422);
  assert.equal((await app.request(`/v1/flows/${formSlug}/email-token`, { method: 'POST', headers: bearer(tokEditorA), body: JSON.stringify({ webhook_secret_ref: 'vault:email/inbound' }) })).status, 404);
  const mintedEmail = await mintEmail(tokEditorA, { webhook_secret_ref: 'vault:email/inbound' });
  assert.equal(mintedEmail.status, 201);
  const mintedBody = await body(mintedEmail);
  const emailToken = mintedBody.token as string;
  assert.ok(emailToken.startsWith('fle_'));
  assert.equal(mintedBody.ingress_path, `/v1/ingress/email/${emailToken}`);

  const csv = Buffer.from('sku,qty\nTEE-1,2\n');
  const png = randomBytes(1500);
  const mail = (overrides: Json = {}): Json => ({
    messageId: `<${randomUUID()}@vendor.example>`,
    from: 'Accounts Payable <ap@vendor.example>',
    to: ['invoices+q3@acme.example'],
    subject: 'Invoice 42',
    text: 'Please find the invoice attached.',
    attachments: [
      { filename: 'lines.csv', contentType: 'text/csv; charset=utf-8', contentBase64: csv.toString('base64') },
      { filename: 'scan.png', contentType: 'image/png', contentBase64: png.toString('base64') },
    ],
    ...overrides,
  });
  const deliver = async (message: Json, options: { token?: string; secret?: string; signature?: string | null; target?: App } = {}) => {
    const raw = JSON.stringify(message);
    const signature = options.signature === undefined ? signWebhookBody(raw, options.secret ?? emailSecret, clock.now) : options.signature;
    const res = await (options.target ?? app).request(`/v1/ingress/email/${options.token ?? emailToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(signature === null ? {} : { 'x-archway-signature': signature }) },
      body: raw,
    });
    return { status: res.status, body: await body(res) };
  };
  const startsBefore = recorded.log.started.length;
  assert.equal((await deliver(mail(), { signature: null })).status, 401);
  assert.equal((await deliver(mail(), { secret: 'not-the-inbound-email-secret' })).status, 401);
  assert.equal((await deliver(mail(), { signature: signWebhookBody('{}', emailSecret, clock.now) })).status, 401);
  assert.equal((await deliver(mail(), { signature: signWebhookBody(JSON.stringify(mail()), emailSecret, clock.now - 3600) })).status, 401);
  assert.equal((await deliver(mail(), { token: 'fle_unknown_token_value' })).status, 401);
  assert.equal((await deliver(mail(), { token: formToken, secret: formSecret })).status, 401, 'a form token cannot post email');
  assert.equal(recorded.log.started.length, startsBefore);

  const blockedSender = await deliver(mail({ from: 'mallory@evilvendor.example' }));
  assert.deepEqual([blockedSender.status, blockedSender.body], [200, { ok: true, status: 'ignored', reason: 'sender_not_allowed' }]);
  const wrongRecipient = await deliver(mail({ to: ['sales@acme.example'] }));
  assert.deepEqual(wrongRecipient.body, { ok: true, status: 'ignored', reason: 'recipient_mismatch' });
  const oversized = await deliver(mail({ attachments: [{ filename: 'big.bin', contentType: 'application/octet-stream', contentBase64: randomBytes(4097).toString('base64') }] }));
  assert.deepEqual([oversized.status, oversized.body.error, oversized.body.maxAttachmentBytes], [413, 'attachments_too_large', 4096]);
  const badAttachment = await deliver(mail({ attachments: [{ filename: '../../etc/passwd', contentType: 'text/plain', contentBase64: csv.toString('base64') }] }));
  assert.deepEqual([badAttachment.status, badAttachment.body.error], [400, 'invalid_attachments']);
  assert.equal((await deliver(mail({ attachments: [{ filename: 'a.txt', contentBase64: 'not base64!!' }] }))).status, 400);
  assert.equal((await deliver(mail({ from: 'not-an-address' }))).status, 400);
  assert.equal((await deliver(mail({ messageId: '' }))).status, 400);
  const leakedSecret = await deliver(mail({ text: `our key is sk_live_${'f'.repeat(24)}` }));
  assert.deepEqual([leakedSecret.status, leakedSecret.body.error], [422, 'raw_secrets_forbidden']);
  assert.equal(recorded.log.started.length, startsBefore, 'no rejected or ignored email starts a run');

  const message = mail();
  const accepted = await deliver(message);
  assert.equal(accepted.status, 202);
  assert.deepEqual([accepted.body.ok, accepted.body.status, accepted.body.attachments], [true, 'accepted', 2]);
  assert.equal(recorded.log.started.length, startsBefore + 1);
  const emailRun = await withOrgTx(pool, orgA, client => client.query<{ trigger_payload_json: Json; trigger_event_id: string }>('SELECT trigger_payload_json, trigger_event_id FROM fl_runs WHERE workflow_id=$1', [accepted.body.workflowId]));
  const payload = emailRun.rows[0]!.trigger_payload_json;
  assert.deepEqual([payload.trigger, payload.from, payload.to, payload.subject, payload.messageId], ['email', 'ap@vendor.example', ['invoices+q3@acme.example'], 'Invoice 42', message.messageId]);
  const csvSha = createHash('sha256').update(csv).digest('hex');
  const pngSha = createHash('sha256').update(png).digest('hex');
  assert.deepEqual(payload.attachments, [
    { $blob: { sha256: csvSha, contentType: 'text/csv', bytes: csv.byteLength, filename: 'lines.csv' } },
    { $blob: { sha256: pngSha, contentType: 'image/png', bytes: png.byteLength, filename: 'scan.png' } },
  ]);
  for (const attachment of payload.attachments) assert.equal(isBlobRef(attachment), true);
  assert.ok(!JSON.stringify(payload).includes(csv.toString('base64')), 'attachment bytes never enter the run payload');
  assert.deepEqual(await readFile(join(blobDir, orgA, csvSha)), csv);
  assert.deepEqual(Buffer.from(await (await download(tokEditorA, pngSha)).arrayBuffer()), png);
  assert.equal((await download(tokAdminB, csvSha)).status, 404, 'email attachments are not readable from another org');
  assert.equal(await readOrgBlob(blobDir, orgB, csvSha), null);

  const redelivered = await deliver(message);
  assert.deepEqual([redelivered.status, redelivered.body.status, redelivered.body.workflowId], [200, 'duplicate', accepted.body.workflowId]);
  assert.equal(recorded.log.started.length, startsBefore + 1);
  const bare = await deliver(mail({ from: 'boss@acme.example', to: 'Invoices <invoices+urgent@acme.example>', attachments: undefined, html: '<p>hi</p>' }));
  assert.deepEqual([bare.status, bare.body.attachments], [202, 0]);
  const needsStore = await deliver(mail(), { target: noDirApp });
  assert.deepEqual([needsStore.status, needsStore.body.error], [503, 'blob_storage_not_configured']);
  const orgBRuns = await withOrgTx(pool, orgB, async client => (await client.query('SELECT 1 FROM fl_runs')).rows.length);
  assert.equal(orgBRuns, 0);
});
