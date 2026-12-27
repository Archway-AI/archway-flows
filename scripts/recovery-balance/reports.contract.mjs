import { randomUUID } from 'node:crypto';
import { PgControlPlaneRepo } from 'subscriptions-src/packages/store/src/pg-control-plane-repo.ts';
import { PgPiiAccessAuditRepo } from 'subscriptions-src/packages/store/src/pg-pii-access-audit.ts';
import { runWithTenantScope } from 'subscriptions-src/packages/store/src/db.ts';
import { setupDatabase } from './postgres.mjs';
import {
  MemoryControlPlaneRepo,
  SubscriptionActionService,
} from 'subscriptions-src/packages/domain/src/actions/index.ts';
import { InMemoryPiiAccessAuditRepo } from 'subscriptions-src/packages/store/src/pg-pii-access-audit.ts';
import { createSubscriptionsApp } from 'subscriptions-src/apps/api/src/app.ts';
import { MemoryApiKeyResolver } from 'subscriptions-src/apps/api/src/middleware/auth.ts';
import { parseReportReaders } from 'subscriptions-src/apps/api/src/mcp/reports.ts';
import { PgBiReportsReadRepo, InMemoryBiReportsReadRepo } from 'subscriptions-src/packages/store/src/pg-bi-reports.ts';
import { createFederatedToolProvider } from 'connect-src/lib/connect/federation/provider.ts';
import { getCanaryPreset } from 'connect-src/lib/connect/federation/presets.ts';
import { matchesSubscriptionsPolicy } from 'connect-src/lib/connect/federation/subscriptions-policy.ts';
import { createEstateExtensionRegistry } from '../../packages/extensions/src/manifests/index.ts';
import { computeToolDigest } from '../../packages/extensions/src/mcp-bridge.ts';
import { matchesJsonSchema } from '../../packages/extensions/src/json-schema.ts';

const unexpected = vi.hoisted(() => {
  const stop = vi.fn((operation) => {
    throw Error('Unexpected ' + operation);
  });
  vi.stubGlobal('fetch', () => stop('network request'));
  return stop;
});
afterEach(() => expect(unexpected).not.toHaveBeenCalled());
vi.mock('connect-src/lib/connect/base-gate.ts', () => ({
  APPROVAL_ARG: 'connectApprovalRequestId',
  callThroughBase() {
    unexpected('write');
  },
}));

let pool;
if (process.env.REVIEW_PG) {
  beforeAll(async () => {
    pool = await setupDatabase(process.env.REVIEW_PG, process.env.SUBSCRIPTIONS_SOURCE);
  }, 60000);
  afterAll(async () => pool?.end());
}
const timestamp = '2026-12-01T12:00:00.000Z';
const retention = 'subscriptions_monthly_retention';
const email = 'subscriptions_email_health';
const slug = 'archway-subscriptions-reports';
const names = [retention, email];
const gift = 'subscriptions_gift_continuation';
const claims = 'subscriptions_recovery_claims';
const registry = createEstateExtensionRegistry().exportConnectToolDescriptors();
const qualified = (name) => slug + '__' + name;
const month = '2026-11';
const args = { month, currency: 'KWD' };

async function fixture({ opening = 2500, rejected = 1, serverTools = names, grantTools = names, viewerTools = names, claimReader = false, giftReader = false, alterReply } = {}) {
  const tenantId = randomUUID();
  const keyId = randomUUID();
  const contractId = randomUUID();
  const ending = opening + 500;
  const keys = new MemoryApiKeyResolver();
  const principal = {
    tenantId, actorKind: 'agent', actorId: 'api_key:' + keyId, role: 'viewer', canProposeWrites: false,
  };
  keys.register('fixture', principal);
  const readers = parseReportReaders(JSON.stringify([{ tenantId, keyId, tools: viewerTools }]));
  const audit = pool ? new PgPiiAccessAuditRepo(pool) : new InMemoryPiiAccessAuditRepo();
  const record = vi.spyOn(audit, 'record');
  const repo = pool ? new PgControlPlaneRepo({ pool }) : new MemoryControlPlaneRepo();
  const reports = pool ? new PgBiReportsReadRepo({ pool, runtimeRole: 'sub_app' }) :
    new InMemoryBiReportsReadRepo().setFixture(tenantId, { mrrSnapshots: [
      { month: '2026-10', subscriptionId: contractId, mrrMinor: opening },
      { month, subscriptionId: contractId, mrrMinor: ending },
    ] });
  if (pool) {
    await pool.query(
      `INSERT INTO subs.tenants(id, host_kind, tenant_key, shop_domain, deployment, currency, install_state)
       VALUES ($1,'shopify',$2,$3,'fixture','KWD','active')`,
      [tenantId, 'shop:shopify:fixture:' + tenantId, tenantId + '.myshopify.com'],
    );
    const customer = randomUUID();
    await pool.query("INSERT INTO subs.customers(id,tenant_id,external_customer_id) VALUES ($1,$2,'fixture')", [customer, tenantId]);
    await pool.query(
      `INSERT INTO subs.subscriptions
       (id,tenant_id,customer_id,host_kind,status,currency,billing_interval,billing_interval_count,delivery_interval,delivery_interval_count,created_at)
       VALUES ($1,$2,$3,'shopify','active','KWD','month',1,'month',1,'2026-10-01T00:00:00Z')`,
      [contractId, tenantId, customer],
    );
    for (const [cycle, at, amount] of [[1, '2026-10-01', opening], [2, '2026-11-01', ending]]) {
      await pool.query(
        `INSERT INTO subs.charges
         (tenant_id,subscription_id,cycle_index,host_kind,state,scheduled_at,currency,subtotal_minor,discount_minor,total_minor,idempotency_key)
         VALUES ($1,$2,$3,'shopify','paid',$4,'KWD',$5,0,$5,$6)`,
        [tenantId, contractId, cycle, at, amount, contractId + '-' + cycle],
      );
    }
    for (let n = 0; n < rejected; n++) {
      await pool.query(
        `INSERT INTO subs.subscription_events
         (id,tenant_id,event_type,actor_kind,actor_id,payload,created_at)
         VALUES (gen_random_uuid(),$1,'gift.email_delivery','system','gift-email',$2::jsonb,'2026-11-15T00:00:00Z')`,
        [tenantId, JSON.stringify({ giftId: randomUUID(), result: 'rejected' })],
      );
    }
  } else {
    reports.emailHealth = async () => ({
      tenantId,
      operations: { version: 1, start: '2026-11-01T12:00:00.000Z', endExclusive: timestamp, rows: [] },
      guestEvents: { sent: 0, suppressed: 0, rejected, uncertain: 0, unclassified: 0 },
      giftQueue: { due: 0, overdueDay: 0, held: 0, uncertain: 0 },
    });
  }
  const unavailable = new Proxy(
    {},
    {
      get() {
        unexpected('engine use');
      },
    },
  );
  let recoveryClaimReader;
  if (claimReader) {
    const { createRecoveryClaimReader } = await import('subscriptions-src/packages/store/src/pg-recovery-claim-report.ts');
    recoveryClaimReader = createRecoveryClaimReader('true', pool, 'sub_app');
  }
  let giftContinuationReader;
  if (giftReader) {
    const { createGiftContinuationReader } = await import('subscriptions-src/packages/store/src/pg-gift-continuation-report.ts');
    giftContinuationReader = createGiftContinuationReader('true', pool, 'sub_app');
  }
  const app = createSubscriptionsApp({
    giftContinuationReader,
    recoveryClaimReader,
    controlPlaneRepo: repo,
    kernel: unavailable,
    twin: unavailable,
    actionService: new SubscriptionActionService({ repo, kernel: unavailable }),
    apiKeyResolver: keys,
    now: () => new Date(timestamp),
    biAnalytics: { reports },
    reportReadBinding: { audit, apiKeyResolver: keys, readers },
    runInTenantReadScope: async (tenant, run, scope) => {
      expect(tenant).toBe(tenantId);
      expect(scope.isolationLevel).toBe('repeatable_read');
      if (!pool) return run();
      return runWithTenantScope(pool, tenant, async (client) => {
        const { rows } = await client.query(
          `SELECT current_user AS role, current_setting('transaction_read_only') AS read_only,
                  current_setting('transaction_isolation') AS isolation, subs.current_tenant_id() AS tenant`,
        );
        expect(rows).toEqual([{
          role: 'sub_app', read_only: 'on', isolation: 'repeatable read', tenant,
        }]);
        return run();
      }, {
        role: 'sub_app', readOnly: true, isolationLevel: scope.isolationLevel,
      });
    },
  });
  const server = {
    ...getCanaryPreset(slug),
    revision: 1,
    endpointUrl: 'https://fixture.example.org/mcp/reports',
    allowedReadTools: serverTools,
  };
  expect(getCanaryPreset(slug)?.allowedReadTools).toEqual(names);
  expect(getCanaryPreset(slug)?.allowedWriteTools).toEqual([]);
  expect(matchesSubscriptionsPolicy(server)).toBe(true);
  const grant = {
    tenantId,
    botInstanceId: 'local',
    grantId: 'synthetic',
    grantRevision: 1,
    grantExpiresAtMs: Date.parse(timestamp) + 300000,
    connectionId: 'fixture',
    connectionRevision: 1,
    server,
    allowedTools: grantTools,
    writeAllowedTools: [],
  };
  const calls = [];
  const client = createFederatedToolProvider({
    tenantId,
    botInstanceId: 'local',
    client: 'local',
    now: () => Date.parse(timestamp),
    activeGrants: async () => [grant],
    canDispatch: async () => true,
    openAuth: async () => ({
      kind: 'bearer',
      accessToken: 'fixture',
    }),
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetch: async (url, init) => {
      expect(String(url)).toBe(server.endpointUrl);
      const body = JSON.parse(init.body);
      if (body.method === 'tools/call') calls.push(body.params.name);
      const response = await app.request('/mcp/reports', init);
      if (!alterReply || body.method !== 'tools/call') return response;
      const wire = await response.json();
      // Mutate only a successful response after the real reader and audit have run.
      if (!wire.result?.structuredContent || wire.result.isError) throw new Error('Expected a successful report');
      alterReply(wire.result);
      return Response.json(wire);
    },
  });
  const read = (name, input = {}) => client.resolveAndCallTool('read', qualified(name), input);
  function direct(path = '/mcp/reports') {
    return app.request(path, {
      method: 'POST',
      headers: { authorization: 'Bearer fixture', 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
  }
  return { client, read, tenantId, calls, grant, record, direct, keys, principal };
}

function expectDenied(result) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  expect(result.content).toEqual([
    { type: 'text', text: 'Unable to complete the read. Check arguments and store access.' },
  ]);
}

function checkCatalog(list, expected) {
  expect(list.map((d) => d.name).sort()).toEqual([...expected].sort());
  for (const descriptor of list) {
    const pinned = registry[descriptor.name];
    expect(pinned.schemaHash).toBe(computeToolDigest(descriptor));
    expect(pinned.sideEffects).toBe('none');
    expect(pinned.kind).toBe('query');
  }
}

it('pins both profiles and checks exact minor units, basis points and gift evidence', async () => {
  const { direct, client, read, record, tenantId } = await fixture();
  checkCatalog((await (await direct()).json()).result.tools, names);
  expect((await direct('/mcp/flows')).status).toBe(404);
  checkCatalog(await client.listTools(), names.map(qualified));
  const monthly = (await read(retention, args)).result;
  expect(monthly.structuredContent).toEqual({
    ...args, as_of: timestamp, currency_minor_exponent: 3, opening_mrr_minor: 2500,
    gross_retained_mrr_minor: 2500, net_retained_mrr_minor: 3000, ending_mrr_minor: 3000,
    has_opening: true, gross_retention_bps: 10000, net_retention_bps: 12000,
  });
  const health = (await read(email)).result;
  expect(health.structuredContent).toEqual({
    window_start: '2026-11-01T12:00:00.000Z', as_of: timestamp, review_required: true,
    notifications_to_review: 0, guest_events_to_review: 1, gift_queue_to_review: 0,
    gifts_overdue_day: 0, gifts_held: 0, gifts_uncertain: 0,
  });
  for (const [name, result] of [[retention, monthly], [email, health]]) {
    expect(matchesJsonSchema(result.structuredContent, registry[qualified(name)].outputSchema)).toBe(true);
    expect(JSON.stringify(result)).not.toContain(tenantId);
    expect(record).toHaveBeenCalledWith(tenantId, expect.objectContaining({ operation: 'mcp.' + name, recordCount: 1, targetId: null }));
  }
});

it.each(['serverTools', 'grantTools', 'viewerTools'])('discovery and calls respect %s independently', async (field) => {
  const { client, read, record } = await fixture({ [field]: [email] });
  checkCatalog(await client.listTools(), [qualified(email)]);
  expect((await read(retention, args)).result?.structuredContent).toBeUndefined();
  expect(record).not.toHaveBeenCalled();
  expect((await read(email)).result.structuredContent.review_required).toBe(true);
});

it.each(['expired', 'narrowed', 'policy'])('revalidates %s access after discovery', async (change) => {
  const { client, read, grant, calls } = await fixture();
  checkCatalog(await client.listTools(), names.map(qualified));
  if (change === 'expired') grant.grantExpiresAtMs = Date.parse(timestamp);
  if (change === 'narrowed') { grant.allowedTools = [email]; grant.grantRevision++; }
  if (change === 'policy') { grant.server.allowedReadTools = [email]; grant.server.revision++; }
  expect((await read(retention, args)).result?.structuredContent).toBeUndefined();
  expect(calls).toEqual([]);
});

it('withholds results after viewer reassignment, bad input or an audit outage', async () => {
  const { read, keys, principal, record, direct } = await fixture();
  expectDenied((await read(retention, { ...args, month: '2026-12' })).result);
  expect((await read(email, { tenantId: randomUUID() })).result?.structuredContent).toBeUndefined();
  expect(record).not.toHaveBeenCalled();
  record.mockRejectedValueOnce(new Error('private'));
  expectDenied((await read(email)).result);
  keys.register('fixture', { ...principal, tenantId: randomUUID() });
  expect((await direct()).status).toBe(401);
  expect((await read(email)).result?.structuredContent).toBeUndefined();
  expect(record).toHaveBeenCalledTimes(1);
});

function changeAggregate(patch) {
  return (reply) => {
    Object.assign(reply.structuredContent, patch);
    reply.content[0].text = JSON.stringify(reply.structuredContent);
  };
}

async function expectRefusedReport(name, input, profile, alterReply) {
  const { read, record, calls } = await fixture({ ...profile, alterReply });
  const { result } = await read(name, input);
  expect(calls).toEqual([name]);
  expect(record).toHaveBeenCalledTimes(1);
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  expect(JSON.parse(result.content[0].text).code).toBe('SUBSCRIPTIONS_REPORT_INVALID');
  expect(JSON.stringify(result)).not.toContain('private-note');
}

it.each([
  ['incorrect period', retention, args, changeAggregate({ month: '2026-10' })],
  ['incorrect currency', retention, args, changeAggregate({ currency: 'USD' })],
  ['wrong retained rate', retention, args, changeAggregate({ net_retention_bps: 10000 })],
  ['missing queue count', email, {}, changeAggregate({ gifts_held: 1 })],
  ['incorrect review flag', email, {}, changeAggregate({ review_required: false })],
  ['missing data', email, {}, (r) => { delete r.structuredContent; }],
  ['contradictory text', email, {}, (r) => { r.content[0].text = 'private-note'; }],
])('withholds a report from the flow after %s', async (_, name, input, alterReply) => {
  await expectRefusedReport(name, input, {}, alterReply);
});

const paidSave = 'subscriptions_paid_save_cohort';
const paidGrant = { viewerTools: [paidSave], serverTools: [paidSave], grantTools: [paidSave] };
const paidQuery = { offer_kind: 'delay_days', currency: 'KWD', horizon_days: 30 };

it('pins both paid retention lookups, audits one row and rechecks the viewer grant', async () => {
  const a = await fixture(paidGrant);
  checkCatalog((await (await a.direct()).json()).result.tools, [paidSave]);
  checkCatalog(await a.client.listTools(), [qualified(paidSave)]);
  const { result } = await a.read(paidSave, paidQuery);
  expect(result.structuredContent).toEqual({
    ...paidQuery, window_start: '2026-06-04T12:00:00.000Z', as_of: timestamp,
    coverage: 'first_customer_saves_180d', amount_basis: 'first_gross_receipt', currency_minor_exponent: 3,
    has_evidence: false, has_mature_cohort: false, eligible: 0, pending: 0, undated_cancellations: 0,
    paid: 0, paid_and_retained: 0, recancelled: 0, first_paid_minor: 0,
  });
  expect(matchesJsonSchema(result.structuredContent, registry[qualified(paidSave)].outputSchema)).toBe(true);
  expect(a.record).toHaveBeenCalledWith(a.tenantId, expect.objectContaining({
    operation: 'mcp.' + paidSave, recordCount: 1, targetId: null,
  }));
  a.grant.allowedTools = names;
  a.grant.grantRevision++;
  expect((await a.read(paidSave, paidQuery)).result?.structuredContent).toBeUndefined();
  expect(a.calls).toEqual([paidSave]);
});

it.each(['viewerTools', 'grantTools', 'serverTools'])('requires a named paid retention report at %s', async layer => {
  const a = await fixture({ ...paidGrant, [layer]: names });
  checkCatalog(await a.client.listTools(), []);
  expect((await a.read(paidSave, paidQuery)).result?.structuredContent).toBeUndefined();
  expect(a.calls).toEqual([]);
  expect(a.record).not.toHaveBeenCalled();
});

it.each([
  ['invented rate', { paid_retention_rate_bps: 0 }],
  ['unrequested offer', { offer_kind: 'other' }],
  ['unrequested horizon', { horizon_days: 60 }],
  ['unearned gross payment', { first_paid_minor: 2500 }],
  ['customer details', { subscriber: 'private' }],
])('withholds paid retention on %s', async (_, patch) => {
  await expectRefusedReport(paidSave, paidQuery, paidGrant, changeAggregate(patch));
});

if (process.env.REVIEW_PG) {
  it('counts a payment at day 30 and a cancellation at day 60 without crediting another offer or tenant', async () => {
    const a = await fixture(paidGrant);
    const b = await fixture(paidGrant);
    await pool.query(
      `INSERT INTO subs.subscription_events
       (id,tenant_id,subscription_id,event_type,actor_kind,actor_id,payload,created_at)
       SELECT gen_random_uuid(),s.tenant_id,s.id,e.kind,'customer','fixture',e.body::jsonb,e.at::timestamptz
       FROM subs.subscriptions s CROSS JOIN (VALUES
         ('retention.offer_accepted','{"offerKind":"delay_days"}','2026-10-02T12:00:00Z'),
         ('retention.offer_accepted','{"offerKind":"swap_product"}','2026-10-04T12:00:00Z'),
         ('portal.cancel','{}','2026-12-01T12:00:00Z')
       ) e(kind,body,at) WHERE s.tenant_id=$1`,
      [a.tenantId],
    );
    await pool.query(
      `INSERT INTO subs.billing_attempts
       (tenant_id,charge_id,subscription_id,cycle_index,attempt_seq,event_kind,
        idempotency_key,host_kind,amount_minor,currency,host_order_id,created_at)
       SELECT tenant_id,id,subscription_id,cycle_index,1,'succeeded',idempotency_key,
              host_kind,total_minor,currency,'save-order','2026-11-01T12:00:00Z'
       FROM subs.charges WHERE tenant_id=$1 AND cycle_index=2`,
      [a.tenantId],
    );
    const lookup = async (patch) => (await a.read(paidSave, { ...paidQuery, ...patch })).result.structuredContent;
    expect(await lookup({})).toMatchObject({
      eligible: 1, paid: 1, paid_and_retained: 1, paid_retention_rate_bps: 10000, first_paid_minor: 3000,
    });
    expect(await lookup({ horizon_days: 60 })).toMatchObject({
      eligible: 1, paid: 1, paid_and_retained: 0, recancelled: 1, paid_retention_rate_bps: 0, first_paid_minor: 3000,
    });
    const pending = await lookup({ horizon_days: 90 });
    expect(pending).toMatchObject({ eligible: 0, pending: 1, has_evidence: true, first_paid_minor: 0 });
    expect(pending).not.toHaveProperty('paid_retention_rate_bps');
    expect(await lookup({ offer_kind: 'swap_product' })).toMatchObject({ has_evidence: false, eligible: 0 });
    expect(await lookup({ currency: 'JPY' })).toMatchObject({ has_evidence: false, currency_minor_exponent: 0 });
    expect((await b.read(paidSave, paidQuery)).result.structuredContent).toMatchObject({ has_evidence: false });
    a.record.mockRejectedValueOnce(new Error('private'));
    expectDenied((await a.read(paidSave, paidQuery)).result);
  });
}

const cohort = 'subscriptions_recovery_cohort';
const cohortGrant = { viewerTools: [cohort], serverTools: [cohort], grantTools: [cohort] };
const cohortQuery = { currency: 'KWD', horizon_days: 7 };

it('keeps no recovery observations distinct from zero recovered charges', async () => {
  const a = await fixture(cohortGrant);
  checkCatalog((await (await a.direct()).json()).result.tools, [cohort]);
  checkCatalog(await a.client.listTools(), [qualified(cohort)]);
  const { result } = await a.read(cohort, cohortQuery);
  expect(result.structuredContent).toEqual({
    ...cohortQuery, window_start: '2026-09-02T12:00:00.000Z', as_of: timestamp,
    coverage: 'first_failures_90d', amount_basis: 'gross_receipts', currency_minor_exponent: 3,
    has_evidence: false, has_mature_cohort: false, eligible: 0, pending: 0, recovered: 0,
    failed_minor: 0, recovered_minor: 0,
  });
  expect(matchesJsonSchema(result.structuredContent, registry[qualified(cohort)].outputSchema)).toBe(true);
  expect(a.record).toHaveBeenCalledWith(a.tenantId, expect.objectContaining({
    operation: 'mcp.' + cohort, recordCount: 1, targetId: null,
  }));
  a.grant.allowedTools = names;
  a.grant.grantRevision++;
  expect((await a.read(cohort, cohortQuery)).result?.structuredContent).toBeUndefined();
  expect(a.calls).toEqual([cohort]);
});

it.each(['viewerTools', 'grantTools', 'serverTools'])('requires a named recovery report at %s', async layer => {
  const a = await fixture({ ...cohortGrant, [layer]: names });
  checkCatalog(await a.client.listTools(), []);
  expect((await a.read(cohort, cohortQuery)).result?.structuredContent).toBeUndefined();
  expect(a.calls).toEqual([]);
  expect(a.record).not.toHaveBeenCalled();
});

it.each([
  ['unsupported rate', { recovery_rate_bps: 0 }],
  ['different observation window', { horizon_days: 30 }],
  ['profit instead of gross receipts', { amount_basis: 'profit' }],
  ['unearned recovery', { recovered: 1, recovered_minor: 2000 }],
])('rejects %s after the recovery read', async (_, patch) => {
  await expectRefusedReport(cohort, cohortQuery, cohortGrant, changeAggregate(patch));
});

if (process.env.REVIEW_PG) {
  it('isolates charges and counts success at the exact horizon while another observation is pending', async () => {
    const a = await fixture(cohortGrant);
    const b = await fixture(cohortGrant);
    await pool.query(
      `INSERT INTO subs.billing_attempts
       (tenant_id,charge_id,subscription_id,cycle_index,attempt_seq,event_kind,
        idempotency_key,host_kind,amount_minor,currency,decline_class,decline_code,created_at)
       SELECT tenant_id,id,subscription_id,cycle_index,1,'failed',idempotency_key,host_kind,
              total_minor,currency,'soft','funds',
              $2::timestamptz - CASE WHEN cycle_index=1 THEN interval '336 hours' ELSE interval '72 hours' END
       FROM subs.charges WHERE tenant_id=$1`,
      [a.tenantId, timestamp],
    );
    await pool.query(
      `INSERT INTO subs.billing_attempts
       (tenant_id,charge_id,subscription_id,cycle_index,attempt_seq,event_kind,
        idempotency_key,host_kind,amount_minor,currency,host_order_id,created_at)
       SELECT tenant_id,id,subscription_id,cycle_index,2,'succeeded',idempotency_key || '-retry',
              host_kind,total_minor,currency,'order-fixture',$2::timestamptz - interval '168 hours'
       FROM subs.charges WHERE tenant_id=$1 AND cycle_index=1`,
      [a.tenantId, timestamp],
    );
    for (const horizon_days of [7, 14]) {
      const { result } = await a.read(cohort, { ...cohortQuery, horizon_days });
      expect(result.structuredContent).toMatchObject({
        horizon_days, currency: 'KWD', eligible: 1, pending: 1, recovered: 1, recovery_rate_bps: 10000,
        failed_minor: 2500, recovered_minor: 2500, has_evidence: true, has_mature_cohort: true,
      });
      expect(JSON.stringify(result)).not.toContain(a.tenantId);
    }
    const pending = (await a.read(cohort, { ...cohortQuery, horizon_days: 30 })).result.structuredContent;
    expect(pending).toMatchObject({ pending: 2, eligible: 0, has_evidence: true, has_mature_cohort: false });
    expect(pending).not.toHaveProperty('recovery_rate_bps');
    expect((await b.read(cohort, cohortQuery)).result.structuredContent).toMatchObject({
      has_evidence: false, eligible: 0, pending: 0, recovered: 0,
    });
    a.record.mockRejectedValueOnce(new Error('private'));
    expectDenied((await a.read(cohort, cohortQuery)).result);
  });
}

if (process.env.REVIEW_PG) {
  const giftPolicy = { viewerTools: [gift], serverTools: [gift], grantTools: [gift], giftReader: true };

  it('reports a recorded gift handoff without treating it as a payment or exposing the recipient', async () => {
    const { recordGiftCheckoutDecision } = await import('subscriptions-src/apps/api/src/routes/gift-continuation.ts');
    const a = await fixture(giftPolicy);
    const b = await fixture(giftPolicy);
    checkCatalog((await (await a.direct()).json()).result.tools, [gift]);
    checkCatalog(await a.client.listTools(), [qualified(gift)]);
    const id = randomUUID();
    const customer = randomUUID();
    await pool.query("INSERT INTO subs.customers(id,tenant_id,external_customer_id) VALUES ($1,$2,$3)", [customer, a.tenantId, customer]);
    await pool.query(
      `INSERT INTO subs.subscriptions(id,tenant_id,customer_id,host_kind,status,currency,billing_interval,
         billing_interval_count,delivery_interval,delivery_interval_count,paused_at,current_cycle_index)
       VALUES ($1,$2,$3,'shopify','paused','KWD','month',1,'month',1,'2026-11-01T00:00:00Z',2)`,
      [id, a.tenantId, customer],
    );
    await pool.query(
      `INSERT INTO subs.gift_redemptions(tenant_id,subscription_id,recipient_customer_id,code_hash,
         prepaid_cycles,plan_variant_id,plan_title,currency,status,expires_at,redeemed_at)
       VALUES ($1,$2,$3,repeat('a',64),1,'gid://shopify/ProductVariant/11','Gift','KWD','redeemed',
         '2026-12-01T00:00:00Z','2026-11-01T00:00:00Z')`,
      [a.tenantId, id, customer],
    );
    const repo = new PgControlPlaneRepo({ pool, runtimeRole: 'sub_app' });
    const sub = await repo.getSubscription(a.tenantId, id);
    const at = Date.parse('2026-11-30T23:59:59.000Z');
    const receipt = randomUUID();
    await recordGiftCheckoutDecision({ repo, now: () => new Date(at) }, sub, receipt, at, 'requested');
    await recordGiftCheckoutDecision({ repo, now: () => new Date(at + 5000) }, sub, receipt, at, 'handedOff');
    const report = (await a.read(gift, { month })).result.structuredContent;
    expect(matchesJsonSchema(report, registry[qualified(gift)].outputSchema)).toBe(true);
    expect(report).toMatchObject({
      month, coverage: 'decisions_only', has_evidence: true, review_required: false, payments_verified: false,
      distinct_gifts: 1, decision_reviews: 1, gifts_requested: 1, requests: 1, gifts_handed_off: 1,
      handoffs: 1, unconfirmed: 0, evidence_end_exclusive: '2026-12-01T00:10:00.000Z',
    });
    for (const value of [a.tenantId, id, customer, receipt]) expect(JSON.stringify(report)).not.toContain(value);
    expect((await b.read(gift, { month })).result.structuredContent).toMatchObject({
      handoffs: 0, has_evidence: false, review_required: true, payments_verified: false,
    });
    expect(a.record).toHaveBeenCalledWith(a.tenantId, expect.objectContaining({
      operation: 'mcp.' + gift, targetId: null, recordCount: 1,
    }));
    expect((await a.read(gift, { month, tenantId: b.tenantId })).result?.structuredContent).toBeUndefined();
    expect(a.record).toHaveBeenCalledTimes(1);
    a.record.mockRejectedValueOnce(new Error('private'));
    expectDenied((await a.read(gift, { month })).result);
    const count = a.calls.length;
    a.grant.allowedTools = [];
    a.grant.grantRevision++;
    expect((await a.read(gift, { month })).result?.structuredContent).toBeUndefined();
    expect(a.calls).toHaveLength(count);
  });

  it.each(['viewerTools', 'grantTools', 'serverTools', 'giftReader'])('withholds gift decisions without %s', async (layer) => {
    const { client, read, calls, record } = await fixture({ ...giftPolicy, [layer]: layer === 'giftReader' ? false : names });
    checkCatalog(await client.listTools(), []);
    expect((await read(gift, { month })).result?.structuredContent).toBeUndefined();
    expect(calls).toEqual([]);
    expect(record).not.toHaveBeenCalled();
  });

  const optIn = { viewerTools: [claims], serverTools: [claims], grantTools: [claims], claimReader: true };
  const query = { threshold_minutes: 60 };

  it.each([
    ['gift receipt claims payment', gift, { month }, giftPolicy, { payments_verified: true }],
    ['empty gift evidence marked clean', gift, { month }, giftPolicy, { review_required: false }],
    ['wrong claim threshold', claims, query, optIn, { threshold_minutes: 30 }],
    ['empty claims marked clean', claims, query, optIn, { review_required: false }],
    ['claims with no group', claims, query, optIn, { pending: 1 }],
  ])('withholds optional reports after %s', async (_, name, input, profile, patch) => {
    await expectRefusedReport(name, input, profile, changeAggregate(patch));
  });

  it('reads only the granted tenant reservations through Connect and rechecks the grant before dispatch', async () => {
    const a = await fixture(optIn);
    const b = await fixture(optIn);
    checkCatalog((await (await a.direct()).json()).result.tools, [claims]);
    checkCatalog(await a.client.listTools(), [qualified(claims)]);
    const ticket = randomUUID();
    for (const [path, code, status, age] of [
      ['shopify-update-v1', 202, 'unknown', 90],
      ['portal-update-v1', 200, 'refused', 15],
      ['portal-update-v1', 200, 'simulated', 2],
    ]) {
      const key = (randomUUID() + randomUUID()).replaceAll('-', '');
      await pool.query(
        `INSERT INTO subs.api_idempotency_keys
          (tenant_id,method,path,idempotency_key,request_body_sha256,response_status,response_body,expires_at,created_at)
         VALUES ($1,'RECOVERY_EMAIL',$2,$3,$3,$4,$5,'infinity',now()-$6*interval '1 minute')`,
        [a.tenantId, path, key, code, JSON.stringify({ ticket, status }), age],
      );
    }
    const report = (await a.read(claims, query)).result.structuredContent;
    expect(matchesJsonSchema(report, registry[qualified(claims)].outputSchema)).toBe(true);
    expect(report).toEqual({
      ...query, as_of: expect.any(String), coverage: 'reservations_only', claims: 3, has_evidence: true,
      review_required: true, pending: 1, refused: 1, rejected: 0, unconfirmed: 0, simulated: 1,
      branded_to_review: 0, shopify_to_review: 1, portal_to_review: 2,
      aged_for_review: 1, oldest_review_minutes: 90,
    });
    expect(JSON.stringify(report)).not.toContain(ticket);
    expect((await b.read(claims, query)).result.structuredContent).toMatchObject({
      claims: 0, has_evidence: false, review_required: true,
    });
    expect(a.record).toHaveBeenCalledWith(a.tenantId, expect.objectContaining({
      operation: 'mcp.' + claims, targetId: null, recordCount: 1,
    }));
    a.record.mockRejectedValueOnce(new Error('private'));
    expectDenied((await a.read(claims, query)).result);
    const count = a.calls.length;
    a.grant.allowedTools = [];
    a.grant.grantRevision++;
    expect((await a.read(claims, query)).result?.structuredContent).toBeUndefined();
    expect(a.calls).toHaveLength(count);
  });

  it.each(['viewerTools', 'grantTools', 'serverTools', 'claimReader'])('withholds reservations without %s', async (layer) => {
    const { client, read, calls, record } = await fixture({ ...optIn, [layer]: layer === 'claimReader' ? false : names });
    checkCatalog(await client.listTools(), []);
    expect((await read(claims, query)).result?.structuredContent).toBeUndefined();
    expect(calls).toEqual([]);
    expect(record).not.toHaveBeenCalled();
  });

  it('separates tenant totals and audit rows through the real application role', async () => {
    const a = await fixture();
    const b = await fixture({ opening: 9012, rejected: 0 });
    for (const [reader, opening, rejected] of [[a, 2500, 1], [b, 9012, 0]]) {
      expect((await reader.read(retention, args)).result.structuredContent.opening_mrr_minor).toBe(opening);
      expect((await reader.read(email)).result.structuredContent.guest_events_to_review).toBe(rejected);
      const rows = await runWithTenantScope(pool, reader.tenantId, async (client) =>
        (await client.query('SELECT tenant_id, operation FROM subs.pii_access_audit_log ORDER BY operation')).rows,
        { role: 'sub_app', readOnly: true, isolationLevel: 'repeatable_read' });
      expect(rows).toEqual([email, retention].map(name => ({ tenant_id: reader.tenantId, operation: 'mcp.' + name })));
    }
  });
}
