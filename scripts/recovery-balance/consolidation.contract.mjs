import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setupDatabase } from './postgres.mjs';
import { runWithTenantScope } from 'subscriptions-src/packages/store/src/db.ts';
import { consolidationPair, holdCycles } from 'subscriptions-src/tests/fixtures/consolidation.ts';
import { createPgConsolidationStatusProvider } from 'subscriptions-src/apps/api/src/mcp/consolidation-status.ts';
import { createSubscriptionsApp } from 'subscriptions-src/apps/api/src/app.ts';
import { MemoryApiKeyResolver } from 'subscriptions-src/apps/api/src/middleware/auth.ts';
import { MemoryControlPlaneRepo, SubscriptionActionService } from 'subscriptions-src/packages/domain/src/actions/index.ts';
import { createFederatedToolProvider } from 'connect-src/lib/connect/federation/provider.ts';
import { getCanaryPreset } from 'connect-src/lib/connect/federation/presets.ts';
import { matchesSubscriptionsPolicy } from 'connect-src/lib/connect/federation/subscriptions-policy.ts';
import { createEstateExtensionRegistry } from '../../packages/extensions/src/manifests/index.ts';
import { computeToolDigest } from '../../packages/extensions/src/mcp-bridge.ts';
import { matchesJsonSchema } from '../../packages/extensions/src/json-schema.ts';

const unexpected = vi.hoisted(() => {
  const stop = vi.fn((operation) => { throw Error('Unexpected ' + operation); });
  vi.stubGlobal('fetch', () => stop('network request'));
  return stop;
});
afterEach(() => {
  vi.unstubAllEnvs();
  expect(unexpected).not.toHaveBeenCalled();
});
vi.mock('connect-src/lib/connect/base-gate.ts', () => ({
  APPROVAL_ARG: 'connectApprovalRequestId',
  callThroughBase() { unexpected('write'); },
}));

const slug = 'archway-subscriptions';
const tool = 'subscriptions_consolidation_status';
const qualified = slug + '__' + tool;
const defaults = [
  'subscriptions_capabilities', 'get_subscription_journey', 'subscriptions_forecast_inventory',
  'subscriptions_simulate_twin', 'subscriptions_bi_report',
];
const descriptors = createEstateExtensionRegistry().exportConnectToolDescriptors();

function fixture({
  provider = true, reader = true, role = 'admin', serverTools = [tool], grantTools = [tool],
  operationId = randomUUID(), journal,
} = {}) {
  const tenantId = randomUUID();
  const principal = {
    tenantId, actorKind: 'agent', actorId: 'api_key:' + randomUUID(), role,
    baseOrgId: 'org-local', baseWorkspaceId: randomUUID(), canProposeWrites: false,
  };
  const request = {
    tenantId, operationId, purpose: 'inspect_consolidation', role, actorKind: principal.actorKind,
    actorId: principal.actorId, baseOrgId: principal.baseOrgId, baseWorkspaceId: principal.baseWorkspaceId,
  };
  const access = {
    ...request, grantId: randomUUID(), sourcePin: 'b'.repeat(64),
    issuedMs: Date.parse('2026-12-01T12:00:00Z'), expiresMs: Date.parse('2026-12-01T12:05:00Z'), revoked: false,
  };
  const state = { now: access.issuedMs, bound: true, outcome: 'held', dispatch: true, connected: true };
  // Authority and audit are local fixtures. The PostgreSQL cases replace the journal.
  // The actual status reader validates scope, expiry, audit and grant continuity.
  const authority = {
    grant: vi.fn(async (scope) => isDeepStrictEqual(scope, request) ? { ...access } : null),
    audit: vi.fn(async ({ auditId }) => ({ auditId, committed: true })),
    status: vi.fn(async (grant) => isDeepStrictEqual(grant, access) ? state.outcome : null),
  };
  const statusProvider = journal ? createPgConsolidationStatusProvider(journal, authority) : authority;
  const keys = new MemoryApiKeyResolver();
  keys.register('fixture', principal);
  const repo = new MemoryControlPlaneRepo();
  const unavailable = new Proxy({}, { get() { unexpected('engine use'); } });
  const app = createSubscriptionsApp({
    controlPlaneRepo: repo,
    kernel: unavailable,
    twin: unavailable,
    actionService: new SubscriptionActionService({ repo, kernel: unavailable }),
    apiKeyResolver: keys,
    now: () => new Date(state.now),
    consolidationStatus: provider ? statusProvider : undefined,
    consolidationStatusReader: typeof reader === 'function' ? reader :
      reader ? (p) => state.bound && isDeepStrictEqual(p, principal) : undefined,
  });
  const server = {
    ...getCanaryPreset(slug), revision: 1, endpointUrl: 'https://fixture.example.org/mcp',
    allowedReadTools: serverTools,
  };
  const grant = {
    tenantId, botInstanceId: 'local', grantId: 'synthetic', grantRevision: 1,
    grantExpiresAtMs: state.now + 600000, connectionId: 'fixture', connectionRevision: 1,
    server, allowedTools: grantTools, writeAllowedTools: [],
  };
  const calls = [];
  const openAuth = vi.fn(async () => ({ kind: 'bearer', accessToken: 'fixture' }));
  const client = createFederatedToolProvider({
    tenantId, botInstanceId: 'local', client: 'local', now: () => state.now,
    activeGrants: async () => state.connected ? [grant] : [],
    canDispatch: async () => state.dispatch,
    openAuth,
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetch: async (url, init) => {
      if (String(url) !== server.endpointUrl) unexpected('endpoint');
      const body = JSON.parse(init.body);
      if (body.method === 'tools/call') calls.push(body.params);
      return app.request('/mcp', init);
    },
  });
  const read = (args = { operationId }) => client.resolveAndCallTool('read', qualified, args);
  const direct = async (params) => {
    const response = await app.request('/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer fixture', 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: params ? 'tools/call' : 'tools/list', params }),
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  return { client, direct, read, calls, openAuth, grant, request, principal, keys, operationId, state, access, authority };
}

function checkLookup(entry, name) {
  expect(entry?.name).toBe(name);
  expect(descriptors[name]).toMatchObject({
    kind: 'query', sideEffects: 'none', defaultRisk: 'low', schemaHash: computeToolDigest(entry),
  });
}

function expectDenied(response) {
  expect(response).toEqual({
    isError: true,
    content: [{ type: 'text', text: 'Unable to complete the read. Check arguments and store access.' }],
  });
}

it('pins both names, limits opt-in to the aggregate profile and leaves all defaults unchanged', async () => {
  const { client, direct, grant, authority } = fixture();
  const { server } = grant;
  expect(getCanaryPreset(slug).allowedReadTools).toEqual(defaults);
  expect(getCanaryPreset(slug).allowedWriteTools).toEqual([]);
  expect(matchesSubscriptionsPolicy(server)).toBe(true);
  for (const suffix of ['flows', 'reports']) {
    expect(matchesSubscriptionsPolicy({
      ...server, slug: slug + '-' + suffix, endpointUrl: server.endpointUrl + '/' + suffix,
    })).toBe(false);
    expect(descriptors[slug + '-' + suffix + '__' + tool]).toBeUndefined();
  }
  for (const patch of [
    { allowedReadTools: [qualified] }, { allowedReadTools: ['subscriptions_review_consolidation'] },
    { allowedWriteTools: [tool] }, { endpointUrl: server.endpointUrl + '/flows' },
  ]) expect(matchesSubscriptionsPolicy({ ...server, ...patch })).toBe(false);
  const { tools } = (await direct()).result;
  expect(tools.map(t => t.name).sort()).toEqual([...defaults, tool].sort());
  checkLookup(tools.find(t => t.name === tool), tool);
  const found = await client.listTools();
  expect(found).toHaveLength(1);
  checkLookup(found[0], qualified);
  expect(authority.grant).not.toHaveBeenCalled();
});

it.each([
  ['held', 'reserved'], ['dispatching', 'review_required'], ['withdrawn', 'withdrawn'],
  ['no_change', 'unchanged'], ['reconciled', 'contracts_combined'],
])('exposes only the authorized %s outcome, without renewal or retry authority', async (journal, status) => {
  const { operationId, authority, state, access, request, read, calls, openAuth } = fixture();
  state.outcome = journal;
  const { result } = await read();
  const expected = { status, renewals: 'not_assessed', retryAllowed: false };
  expect(result).toEqual({
    isError: false, structuredContent: expected, content: [{ type: 'text', text: JSON.stringify(expected) }],
  });
  expect(matchesJsonSchema(result.structuredContent, descriptors[qualified].outputSchema)).toBe(true);
  expect(calls).toEqual([{ name: tool, arguments: { operationId } }]);
  expect(openAuth.mock.calls.at(-1)[1]).toBe(tool);
  expect(authority.grant.mock.calls).toEqual([[request], [request], [request]]);
  expect(authority.status).toHaveBeenCalledExactlyOnceWith(access);
  expect(authority.audit).toHaveBeenCalledExactlyOnceWith({
    ...request, sourcePin: access.sourcePin, grantId: access.grantId, auditId: expect.any(String),
  });
});

it.each([
  ['missing server opt-in', { serverTools: defaults }],
  ['missing Connect grant', { grantTools: defaults }],
  ['missing provider', { provider: false }],
  ['missing reader binding', { reader: false }],
  ['failed reader binding', { reader: () => { throw Error('private binding'); } }],
  ['unresolved reader binding', { reader: async () => true }],
  ['viewer role', { role: 'viewer' }],
  ['shadow mode', {}],
])('withholds discovery and execution for %s', async (reason, options) => {
  if (reason === 'shadow mode') vi.stubEnv('SUBSCRIPTIONS_SHADOW_MODE', 'true');
  const { direct, client, read, authority, calls, operationId } = fixture(options);
  if (!options.serverTools && !options.grantTools) {
    expect((await direct()).result.tools.map(t => t.name).sort()).toEqual([...defaults].sort());
    expect((await direct({ name: tool, arguments: { operationId } })).error.code).toBe(-32602);
  }
  expect(await client.listTools()).toEqual([]);
  expect((await read()).kind).toBe('unavailable');
  expect(calls).toEqual([]);
  expect(authority.grant).not.toHaveBeenCalled();
  expect(authority.audit).not.toHaveBeenCalled();
  expect(authority.status).not.toHaveBeenCalled();
});

it.each(['server', 'workflow', 'revoked', 'expired', 'binding', 'caller', 'workspace', 'tenant', 'actor'])(
  'rechecks %s access after discovery', async (change) => {
    const { client, read, grant, state, keys, principal, authority, calls } = fixture();
    checkLookup((await client.listTools())[0], qualified);
    if (change === 'server') { grant.server.allowedReadTools = defaults; grant.server.revision++; }
    if (change === 'workflow') { grant.allowedTools = defaults; grant.grantRevision++; }
    if (change === 'revoked') state.connected = false;
    if (change === 'expired') state.now = grant.grantExpiresAtMs;
    if (change === 'binding') state.bound = false;
    if (change === 'caller') state.dispatch = false;
    if (change === 'workspace') keys.register('fixture', { ...principal, baseWorkspaceId: 'other' });
    if (change === 'tenant') keys.register('fixture', { ...principal, tenantId: randomUUID() });
    if (change === 'actor') keys.register('fixture', { ...principal, actorId: 'api_key:' + randomUUID() });
    const denied = await read();
    if (change === 'caller') expect(denied.result.isError).toBe(true);
    else expect(denied.kind).toBe('unavailable');
    expect(calls).toEqual([]);
    expect(authority.grant).not.toHaveBeenCalled();
  },
);

it('rejects malformed, unknown or foreign identifiers and all attempted actions', async () => {
  const { client, direct, read, operationId, authority } = fixture();
  for (const args of [
    {}, { operationId: 'invalid' }, { operationId: '00000000-0000-0000-0000-000000000000' },
    { operationId, tenantId: randomUUID() }, { operationId, grantId: randomUUID() },
    { operationId, retryAllowed: true }, { operationId, approval: {} },
  ]) {
    expect(matchesJsonSchema(args, descriptors[qualified].inputSchema)).toBe(false);
    const response = await direct({ name: tool, arguments: args });
    if (response.error) expect(response.error.code).toBe(-32602);
    else expectDenied(response.result);
  }
  expect(authority.grant).not.toHaveBeenCalled();
  for (const name of ['subscriptions_review_consolidation', 'subscriptions_mutate_atomic', 'subscriptions_charge_now']) {
    expect((await direct({ name, arguments: { operationId } })).error.code).toBe(-32602);
    expect((await client.resolveAndCallTool('write', slug + '__' + name, { operationId })).kind).toBe('unavailable');
  }
  expectDenied((await read({ operationId: randomUUID() })).result);
  expect(authority.audit).not.toHaveBeenCalled();
  expect(authority.status).not.toHaveBeenCalled();
});

it.each(['tenantId', 'baseOrgId', 'baseWorkspaceId', 'operationId', 'actorId', 'role', 'purpose'])(
  'rejects a grant for a different %s before logging or reading', async (field) => {
    const { access, authority, read } = fixture();
    access[field] = field === 'role' ? 'owner' : randomUUID();
    expectDenied((await read()).result);
    expect(authority.audit).not.toHaveBeenCalled();
    expect(authority.status).not.toHaveBeenCalled();
  },
);

it.each(['expired', 'revoked', 'audit failed', 'wrong receipt', 'reassigned', 'expired after audit', 'revoked after read', 'unknown state'])(
  'withholds output when %s', async (failure) => {
    const { state, read, authority, access } = fixture();
    if (failure === 'expired') state.now = access.expiresMs;
    if (failure === 'revoked') access.revoked = true;
    if (failure === 'audit failed') authority.audit.mockRejectedValueOnce(Error('private receipt'));
    if (failure === 'wrong receipt') authority.audit.mockResolvedValueOnce({ committed: true, auditId: randomUUID() });
    if (failure === 'reassigned' || failure === 'expired after audit') {
      authority.audit.mockImplementationOnce(async ({ auditId }) => {
        if (failure === 'reassigned') access.sourcePin = 'e'.repeat(64);
        else state.now = access.expiresMs;
        return { committed: true, auditId };
      });
    }
    if (failure === 'revoked after read') {
      authority.status.mockImplementationOnce(async () => { access.revoked = true; return 'reconciled'; });
    }
    if (failure === 'unknown state') state.outcome = 'delivered';
    expectDenied((await read()).result);
    if (['expired', 'revoked'].includes(failure)) expect(authority.audit).not.toHaveBeenCalled();
    expect(authority.status).toHaveBeenCalledTimes(['revoked after read', 'unknown state'].includes(failure) ? 1 : 0);
  },
);

it('allows a bound owner to read the same receipt directly while keeping approval fields out', async () => {
  const { direct, operationId, authority } = fixture({ role: 'owner' });
  const call = { name: tool, arguments: { operationId } };
  expect((await direct({ ...call, approval: { confirmed: true } })).error.code).toBe(-32602);
  expect(authority.grant).not.toHaveBeenCalled();
  expect((await direct(call)).result.structuredContent).toEqual({
    status: 'reserved', renewals: 'not_assessed', retryAllowed: false,
  });
  expect(authority.status).toHaveBeenCalledOnce();
});

it('cannot use the discovery principal when permission changes during dispatch', async () => {
  const { read, openAuth, state, authority } = fixture();
  openAuth.mockImplementation(async (_grant, name) => {
    if (name === tool) state.bound = false;
    return { kind: 'bearer', accessToken: 'fixture' };
  });
  const response = await read();
  expect(openAuth.mock.calls.at(-1)[1]).toBe(tool);
  expect(response.result.isError).toBe(true);
  expect(response.result.structuredContent).toBeUndefined();
  expect(authority.grant).not.toHaveBeenCalled();
});

it('does not reuse a successful result or its audit after the operation grant is revoked', async () => {
  const { read, authority, access } = fixture();
  expect((await read()).result.structuredContent.status).toBe('reserved');
  access.revoked = true;
  expectDenied((await read()).result);
  expect(authority.grant).toHaveBeenCalledTimes(4);
  expect(authority.status).toHaveBeenCalledOnce();
  expect(authority.audit).toHaveBeenCalledOnce();
});

if (process.env.REVIEW_PG) {
  let pool;
  beforeAll(async () => {
    pool = await setupDatabase(process.env.REVIEW_PG, process.env.SUBSCRIPTIONS_SOURCE);
    await pool.query('SELECT subs.ensure_monthly_partitions(current_date, 1)');
  }, 60000);
  afterAll(async () => pool?.end());

  async function reserve(operationId = randomUUID()) {
    const f = fixture({ operationId, journal: pool });
    const { tenantId, baseOrgId, baseWorkspaceId } = f.principal;
    f.access.sourcePin = 'd'.repeat(64); // The execution pin in holdCycles.
    await pool.query(
      `INSERT INTO subs.tenants(id,host_kind,tenant_key,shop_domain,deployment,currency,install_state,base_org_id,base_workspace_id)
       VALUES ($1,'shopify',$2,$3,'shopify','USD','active',$4,$5)`,
      [tenantId, 'fixture-' + tenantId, tenantId + '.myshopify.com', baseOrgId, baseWorkspaceId],
    );
    const tx = (fn) => runWithTenantScope(pool, tenantId, fn, { role: 'sub_app' });
    const pair = await tx(client => consolidationPair(client, tenantId));
    await tx(client => holdCycles(client, tenantId, pair, operationId));
    const advance = (state) => tx(client => client.query(
      `UPDATE subs.contract_consolidations SET state=$2,
         resolution_digest=CASE WHEN $2='no_change' THEN repeat('f',64) END
       WHERE operation_id=$1`,
      [operationId, state],
    ));
    return { ...f, advance, tx };
  }

  const outcome = (status) => ({ status, renewals: 'not_assessed', retryAllowed: false });

  it('observes a committed hold and withdrawal without releasing either renewal on read', async () => {
    const { read, direct, operationId, advance, tx, authority } = await reserve();
    const holds = () => tx(async client => (await client.query(
      "SELECT consolidation_pending FROM subs.cycle_dispatch_queue WHERE state='ready'",
    )).rows.map(row => row.consolidation_pending));
    expect(await holds()).toEqual([true, true]);
    expect((await read()).result.structuredContent).toEqual(outcome('reserved'));
    expect(await holds()).toEqual([true, true]);
    await advance('withdrawn');
    expect((await read()).result.structuredContent).toEqual(outcome('withdrawn'));
    expect((await direct({ name: tool, arguments: { operationId } })).result.structuredContent).toEqual(outcome('withdrawn'));
    expect(await holds()).toEqual([false, false]);
    expect(authority.audit).toHaveBeenCalledTimes(3);
    expect(new Set(authority.audit.mock.calls.map(([event]) => event.auditId)).size).toBe(3);
  });

  it('distinguishes pending dispatch from a subsequent no-change resolution', async () => {
    const { read, advance } = await reserve();
    await advance('dispatching');
    expect((await read()).result.structuredContent).toEqual(outcome('review_required'));
    await advance('no_change');
    expect((await read()).result.structuredContent).toEqual(outcome('unchanged'));
  });

  it('isolates two stores with the same operation ID and source pin', async () => {
    const first = await reserve();
    const second = await reserve(first.operationId);
    await second.advance('withdrawn');
    expect((await first.read()).result.structuredContent).toEqual(outcome('reserved'));
    expect((await second.read()).result.structuredContent).toEqual(outcome('withdrawn'));
  });

  it('requires a matching execution pin and a current installation on every read', async () => {
    const { read, access, principal } = await reserve();
    const pin = access.sourcePin;
    access.sourcePin = 'e'.repeat(64);
    expectDenied((await read()).result);
    access.sourcePin = pin;
    expect((await read()).result.structuredContent).toEqual(outcome('reserved'));
    await pool.query("UPDATE subs.tenants SET install_state='uninstalled' WHERE id=$1", [principal.tenantId]);
    expectDenied((await read()).result);
  });
}
