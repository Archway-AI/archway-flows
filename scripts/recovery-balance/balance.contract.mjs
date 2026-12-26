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
import { parseFlowsReaders } from 'subscriptions-src/apps/api/src/mcp/flows.ts';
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
const attempt = 'subscriptions_check_recovery_attempt';
const review = 'subscriptions_review_recovery_balance';
const legacy = ['subscriptions_get_contract', 'subscriptions_get_dunning_state', attempt];
const extended = [...legacy, review];
const slug = 'archway-subscriptions-flows';
const qualified = (name) => slug + '__' + name;
const preset = getCanaryPreset(slug);
const registry = createEstateExtensionRegistry().exportConnectToolDescriptors();

async function fixture(currency = 'USD') {
  const tenantId = randomUUID();
  const customerId = randomUUID();
  const contractId = randomUUID();
  const chargeId = randomUUID();
  const args = { contract_id: contractId, billing_attempt_id: 'attempt-2' };
  if (pool) {
    await pool.query(
      `INSERT INTO subs.tenants(id, host_kind, tenant_key, shop_domain, deployment, currency)
       VALUES ($1, 'shopify', $2, $3, 'fixture', $4)`,
      [tenantId, 'shop:shopify:fixture:' + tenantId, tenantId + '.myshopify.com', currency],
    );
    await pool.query(
      "INSERT INTO subs.customers(id, tenant_id, external_customer_id) VALUES ($1, $2, 'fixture')",
      [customerId, tenantId],
    );
  }
  const repo = pool ? new PgControlPlaneRepo({ pool }) : new MemoryControlPlaneRepo();
  const amount = 3383;
  const common = { tenantId, hostKind: 'shopify', currency, createdAt: timestamp };
  await repo.saveSubscription(tenantId, {
    ...common,
    id: contractId,
    customerId,
    sellingPlanId: 'plan',
    activeHostContractId: 'gid://shopify/SubscriptionContract/19',
    contractLineage: [],
    status: 'paused',
    currentCycleIndex: 2,
    pausedAt: timestamp,
    version: 1,
    updatedAt: timestamp,
    paymentMethodId: null,
    addressId: null,
    externalRechargeId: null,
    billingInterval: 'month',
    billingIntervalCount: 1,
    deliveryInterval: 'month',
    deliveryIntervalCount: 1,
    anchorDay: null,
    ianaTimezone: 'UTC',
    nextBillingAt: null,
    prepaidCyclesRemaining: 0,
    cancelledAt: null,
    cancelReason: null,
  });
  const obligation = {
    ...common,
    subscriptionId: contractId,
    cycleIndex: 2,
    idempotencyKey: 'cycle-2',
    hostBillingAttemptId: args.billing_attempt_id,
    hostOrderId: null,
  };
  const failure = { lastDeclineClass: 'soft', lastDeclineCode: 'insufficient_funds' };
  await repo.saveCharge(tenantId, {
    ...obligation,
    ...failure,
    id: chargeId,
    activeAttemptSeq: 2,
    settlementMode: 'host_billing_attempt',
    scheduledAt: timestamp,
    state: 'failed',
    holdReason: null,
    holdRetryAt: null,
    version: 3,
    updatedAt: timestamp,
    subtotalMinor: amount,
    discountMinor: 0,
    orderDiscountMinor: 0,
    discountCode: null,
    shippingMinor: 0,
    taxMinor: 0,
    totalMinor: amount,
  });
  await repo.saveDunningState(tenantId, {
    id: randomUUID(),
    tenantId,
    chargeId,
    subscriptionId: contractId,
    declineClass: failure.lastDeclineClass,
    lastDeclineCode: failure.lastDeclineCode,
    status: 'exhausted',
    retryCount: 1,
    maxRetries: 1,
    nextRetryAt: null,
    resolvedAt: timestamp,
    policyVersion: 1,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  for (const seq of [1, 2]) {
    const receipt = {
      ...obligation,
      chargeId,
      attemptSeq: seq,
      amountMinor: amount,
      idempotencyKey: 'cycle-' + seq,
      providerErrorCode: null,
      providerErrorMessage: null,
    };
    await repo.appendBillingAttempt(tenantId, {
      ...receipt,
      id: randomUUID(),
      eventKind: 'started',
      hostBillingAttemptId: null,
      declineClass: null,
      declineCode: null,
    });
    await repo.appendBillingAttempt(tenantId, {
      ...receipt,
      id: randomUUID(),
      eventKind: 'failed',
      hostBillingAttemptId: 'attempt-' + seq,
      declineClass: failure.lastDeclineClass,
      declineCode: failure.lastDeclineCode,
    });
  }

  const keys = new MemoryApiKeyResolver();
  const audit = pool ? new PgPiiAccessAuditRepo(pool) : new InMemoryPiiAccessAuditRepo();
  const record = vi.spyOn(audit, 'record');
  const readers = [
    { tenantId, keyId: '01940000-0000-7000-8000-000000004115' },
    { tenantId, keyId: '01940000-0000-7000-8000-000000004116', reviewBalance: true },
  ];
  for (const entry of readers) {
    keys.register(entry.reviewBalance ? 'review-fixture' : 'default-fixture', {
      tenantId,
      actorKind: 'agent',
      actorId: 'api_key:' + entry.keyId,
      role: 'viewer',
      canProposeWrites: false,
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
  const app = createSubscriptionsApp({
    controlPlaneRepo: repo,
    kernel: unavailable,
    twin: unavailable,
    actionService: new SubscriptionActionService({ repo, kernel: unavailable }),
    apiKeyResolver: keys,
    flowsReadBinding: { audit, apiKeyResolver: keys, readers: parseFlowsReaders(JSON.stringify(readers)) },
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
  async function direct(viewer, name, input = args) {
    const response = await app.request('/mcp/flows', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + viewer,
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: name ? 'tools/call' : 'tools/list',
        params: name ? { name, arguments: input } : {},
      }),
    });
    expect(response.status).toBe(200);
    return response.json();
  }
  return {
    tenantId, contractId, chargeId, args, record, direct,
    connect: (options) => connect(app, tenantId, args, options),
  };
}

function connect(app, tenantId, args, { serverEnabled = true, grantEnabled = true, readerEnabled = true } = {}) {
  const server = {
    ...preset,
    slug,
    revision: 1,
    endpointUrl: 'https://fixture.example.org/mcp/flows',
    timeoutMs: 3000,
    maxResponseBytes: 100000,
    allowedReadTools: serverEnabled ? extended : preset.allowedReadTools,
  };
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
    allowedTools: grantEnabled ? extended : legacy,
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
      accessToken: readerEnabled ? 'review-fixture' : 'default-fixture',
    }),
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetch: async (url, init) => {
      expect(String(url)).toBe(server.endpointUrl);
      const body = JSON.parse(init.body);
      if (body.method === 'tools/call') calls.push(body.params.name);
      return app.request('/mcp/flows', init);
    },
  });
  const read = (name = review, input = args) => client.resolveAndCallTool('read', qualified(name), input);
  return { client, grant, calls, read };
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

it('preserves default discovery and compares each read with both Flows pins', async () => {
  const { connect, args, contractId, direct, record } = await fixture();
  expect(preset.allowedReadTools).toEqual(legacy);
  expect(preset.allowedWriteTools).toEqual([]);
  checkCatalog((await direct('default-fixture')).result.tools, legacy);
  checkCatalog((await direct('review-fixture')).result.tools, extended);
  expect((await direct('default-fixture', review)).error.code).toBe(-32602);
  expect(record).not.toHaveBeenCalled();
  const { client, read } = connect();
  checkCatalog(await client.listTools(), extended.map(qualified));
  for (const name of legacy) {
    const input = name === attempt ? args : { contract_id: contractId };
    const original = (await direct('default-fixture', name, input)).result.structuredContent;
    expect(matchesJsonSchema(original, registry[name].outputSchema)).toBe(true);
    expect((await direct('review-fixture', name, input)).result.structuredContent).toEqual(original);
    expect((await read(name, input)).result.structuredContent).toEqual(original);
  }
});

it.each([
  ['JPY', 0],
  ['USD', 2],
  ['KWD', 3],
])('keeps %s obligations in native units', async (currency, exponent) => {
  const { connect, tenantId, contractId, chargeId, direct, record } = await fixture(currency);
  const { read } = connect();
  const data = (await direct('review-fixture', review)).result.structuredContent;
  expect(data).toMatchObject({
    contract_id: contractId,
    charge_id: chargeId,
    amount_due_minor: 3383,
    currency,
    currency_exponent: exponent,
    review_only: true,
    attempt_matches: true,
    contract_status: 'paused',
    dunning_status: 'exhausted',
    attempt_seq: 2,
    charge_version: 3,
    contract_version: 1,
  });
  expect(data).not.toHaveProperty('amount_due_cents');
  expect(matchesJsonSchema(data, registry[review].outputSchema)).toBe(true);
  const routed = await read();
  expect(routed.kind).toBe('result');
  expect(routed.result.structuredContent).toEqual(data);
  expect(record).toHaveBeenCalledTimes(2);
  expect(record).toHaveBeenCalledWith(
    tenantId,
    expect.objectContaining({ operation: 'mcp.' + review, recordCount: 1 }),
  );
  const old = (await read(attempt)).result;
  if (exponent === 2) expect(old.structuredContent.amount_due_cents).toBe(3383);
  else expect(old.isError).toBe(true);
});

it.each([
  { serverEnabled: false, grantEnabled: false, readerEnabled: false },
  { serverEnabled: false, grantEnabled: false, readerEnabled: true },
  { serverEnabled: false, grantEnabled: true, readerEnabled: false },
  { serverEnabled: false, grantEnabled: true, readerEnabled: true },
  { serverEnabled: true, grantEnabled: false, readerEnabled: false },
  { serverEnabled: true, grantEnabled: false, readerEnabled: true },
  { serverEnabled: true, grantEnabled: true, readerEnabled: false },
])('withholds a partially enabled read %j', async (options) => {
  const { connect, record } = await fixture();
  const { client, read, calls } = connect(options);
  checkCatalog(await client.listTools(), legacy.map(qualified));
  expect((await read()).result?.structuredContent).toBeUndefined();
  expect(calls).toEqual([]);
  expect(record).not.toHaveBeenCalled();
});

it.each(['narrowed', 'expired', 'server restriction'])(
  'rechecks %s permissions after cached discovery',
  async (change) => {
    const { connect } = await fixture();
    const { client, grant, calls, read } = connect();
    checkCatalog(await client.listTools(), extended.map(qualified));
    if (change === 'expired') grant.grantExpiresAtMs = Date.parse(timestamp);
    else if (change === 'narrowed') {
      grant.allowedTools = legacy;
      grant.grantRevision++;
    } else {
      grant.server.allowedReadTools = legacy;
      grant.server.revision++;
    }
    checkCatalog(await client.listTools(), change === 'expired' ? [] : legacy.map(qualified));
    expect((await read()).result?.structuredContent).toBeUndefined();
    expect(calls).toEqual([]);
  },
);

it('withholds the balance on an old attempt, wrong contract or failed audit', async () => {
  const { connect, args, tenantId, record } = await fixture('KWD');
  const { read } = connect();
  for (const patch of [
    { billing_attempt_id: 'attempt-1' },
    { contract_id: '01940000-0000-7000-8000-000000004111' },
  ]) {
    const out = (await read(review, { ...args, ...patch })).result;
    expectDenied(out);
    expect(record).toHaveBeenLastCalledWith(tenantId, expect.objectContaining({ recordCount: 0 }));
  }
  expect(record).toHaveBeenCalledTimes(2);
  record.mockRejectedValueOnce(new Error('Unavailable audit'));
  const out = (await read()).result;
  expect(record).toHaveBeenLastCalledWith(
    tenantId,
    expect.objectContaining({ operation: 'mcp.' + review, recordCount: 1 }),
  );
  expectDenied(out);
});

if (process.env.REVIEW_PG) {
  it('denies another tenant’s real contract and persists separate audit counts', async () => {
    const a = await fixture('JPY');
    const b = await fixture('KWD');
    const foreign = (await a.connect().read(review, b.args)).result;
    expectDenied(foreign);
    expect((await b.connect().read()).result.structuredContent).toMatchObject({
      currency: 'KWD', charge_id: b.chargeId, amount_due_minor: 3383,
    });
    const counts = async (tenant) => runWithTenantScope(pool, tenant, async (client) => {
      const result = await client.query(
        'SELECT tenant_id, record_count FROM subs.pii_access_audit_log WHERE operation = $1',
        ['mcp.' + review],
      );
      return result.rows;
    }, { role: 'sub_app', readOnly: true, isolationLevel: 'repeatable_read' });
    expect(await counts(a.tenantId)).toEqual([{ tenant_id: a.tenantId, record_count: 0 }]);
    expect(await counts(b.tenantId)).toEqual([{ tenant_id: b.tenantId, record_count: 1 }]);
  });
}
