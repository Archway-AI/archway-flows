import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { applyControlPlaneSchema, createPool } from '@archwayai/flows-db';
import { callbackPayloadSha256 } from '../dist/agent-callbacks.js';
import {
  CallbackDeliveryError,
  WorkflowBridgeError,
  createApp,
  createStaticTokenAuthResolver,
  isPublicIpAddress,
  parseAndValidateCallbackUrl,
  sendSignedCallbackHttps,
  signCallbackPayload,
  signInternalRequest,
  verifyWebhookSignature,
  type AgentCallbackDelivery,
  type StartWorkflowRequest,
} from '../dist/index.js';

test('agent callback URL and IP validators reject private, loopback, link-local, CGNAT, ULA, and DNS rebinding targets', async () => {
  for (const badIp of [
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '100.127.255.254',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.254',
    '192.0.0.1',
    '192.0.2.1',
    '192.88.99.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    'fc00::1',
    'fd7a:115c:a1e0::1',
    'fe80::1',
    'ff02::1',
    '64:ff9b::10.0.0.1',
    '2001:db8::1',
    '2001:0::1',
    '2001:2::1',
    '2001:10::1',
    '2001:20::1',
    '2002:7f00:0001::1',
    '3fff::1',
  ]) {
    assert.equal(isPublicIpAddress(badIp), false, badIp);
  }
  for (const goodIp of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '2606:4700:4700::1111']) {
    assert.equal(isPublicIpAddress(goodIp), true, goodIp);
  }

  for (const badUrl of [
    'http://hooks.example.com/cb',
    'https://user:pass@hooks.example.com/cb',
    'https://hooks.example.com:8443/cb',
    'https://hooks.example.com/cb#frag',
    'https://localhost/cb',
    'https://localhost./cb',
    'https://api.localhost/cb',
    'https://service.local/cb',
    'https://metadata.internal/cb',
    'https://printer.home.arpa/cb',
    'https://box.localdomain/cb',
    'https://intranet/cb',
    'https://127.0.0.1/cb',
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.5/cb',
    'https://100.64.10.20/cb',
    'https://[::1]/cb',
    'https://[fd00::1]/cb',
  ]) {
    assert.equal(parseAndValidateCallbackUrl(badUrl).ok, false, badUrl);
  }
  assert.equal(parseAndValidateCallbackUrl('https://hooks.example.com/agent-wakeup').ok, true);
  assert.equal(parseAndValidateCallbackUrl('https://hooks.example.com:443/agent-wakeup').ok, true);

  const rebindDelivery: AgentCallbackDelivery = {
    callbackId: 'cb_rebind',
    url: 'https://rebind.example.com/hook',
    event: 'run.completed',
    deliveryId: 'cbdel_1',
    timestamp: 1_700_000_000,
    signature: signCallbackPayload('{}', `flcb_${'A'.repeat(32)}`, 1_700_000_000),
    headers: { 'content-type': 'application/json' },
    body: '{}',
    payload: {},
  };
  await assert.rejects(
    () => sendSignedCallbackHttps(rebindDelivery, async () => [{ address: '127.0.0.1', family: 4 }]),
    /callback_host_forbidden/,
  );
  await assert.rejects(
    () => sendSignedCallbackHttps(rebindDelivery, async () => [{ address: '169.254.169.254', family: 4 }]),
    /callback_host_forbidden/,
  );
  await assert.rejects(
    () => sendSignedCallbackHttps(rebindDelivery, async () => [{ address: '100.64.0.9', family: 4 }]),
    /callback_host_forbidden/,
  );
  const tTimeoutStart = Date.now();
  await assert.rejects(
    () => sendSignedCallbackHttps(rebindDelivery, () => new Promise(() => {}), { totalTimeoutMs: 40 }),
    /callback_timeout/,
  );
  assert.ok(Date.now() - tTimeoutStart < 1_000, 'total callback timeout must abort hung DNS lookups');
});

test('Postgres 18 API: agent ops MCP tools, signed wakeup callbacks, state KV, mint-token, emit-event, replay, resume, and ops-status', async (t) => {
  const adminUrl = process.env.FLOWS_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!adminUrl) {
    t.skip('DATABASE_URL not configured');
    return;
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
  const adminPool = createPool(adminUrl, { connectionTimeoutMillis: 1000 });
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

  const orgA = `org_ops_a_${randomUUID().slice(0, 8)}`;
  const orgB = `org_ops_b_${randomUUID().slice(0, 8)}`;
  const tokAdminA = `tok_ops_adm_a_${randomUUID()}`;
  const tokEditorA = `tok_ops_ed_a_${randomUUID()}`;
  const tokViewerA = `tok_ops_vw_a_${randomUUID()}`;
  const tokAdminB = `tok_ops_adm_b_${randomUUID()}`;
  const internalSecret = 'internal_test_secret_agent_ops_123456';

  const wallNowSec = Math.floor(Date.now() / 1000);
  const wallSecOfDay = wallNowSec % 86_400;
  const baseClockSec = wallSecOfDay >= 86_400 - 3_600 ? wallNowSec - wallSecOfDay + 86_400 : wallNowSec;
  let clockSec = baseClockSec;
  const startedWorkflows: StartWorkflowRequest[] = [];
  const sentSignals: Array<{ workflowId: string; orgId: string; eventName: string; eventId?: string; correlationKey?: string; payload: Record<string, unknown> }> = [];
  const deliveries: AgentCallbackDelivery[] = [];
  const deliveryWaiters: Array<() => void> = [];
  const notifyDeliveries = () => {
    for (const fn of deliveryWaiters.splice(0)) fn();
  };
  const waitOutboxAttemptReleased = async (orgId: string, runRecordId: string, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query("SELECT set_config('app.org_id', $1, true)", [orgId]);
        const r = await c.query<{ value_json: { attempts?: number; lease_owner?: string | null } }>(
          "SELECT value_json FROM fl_state_kv WHERE namespace='_agent_cb_outbox' AND value_json->>'run_record_id'=$1",
          [runRecordId],
        );
        await c.query('COMMIT');
        if (r.rows.length > 0 && r.rows.every(row => Number(row.value_json?.attempts ?? 0) >= 1 && row.value_json?.lease_owner == null)) {
          return;
        }
      } finally {
        c.release();
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail(`outbox entry for ${runRecordId} did not finish attempt 1 and release lease within ${timeoutMs}ms`);
  };
  const waitForDeliveries = async (count: number, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    while (deliveries.length < count && Date.now() < deadline) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, Math.min(50, Math.max(1, deadline - Date.now())));
        deliveryWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };

  let syncHandler: ((req: StartWorkflowRequest & { readonly timeoutMs?: number }) => Promise<{ status: number; headers: Record<string, string>; body: unknown; output: unknown; runId: string; runStatus: string }>) | null = null;
  let nextStartWorkflowError: (() => Error) | null = null;
  let nextStartWorkflowAlreadyExists = false;
  let failCallbackAttemptsRemaining = 0;
  let callbackAttemptsSeen = 0;
  let dnsRecords: Array<{ address: string; family: number }> = [{ address: '93.184.216.34', family: 4 }];
  const tokSysSpoof = `tok_sys_spoof_${randomUUID()}`;

  const appShutdown = new AbortController();
  t.after(() => appShutdown.abort());
  const app = createApp({
    pool,
    internalAuthSecret: internalSecret,
    nowSec: () => clockSec,
    ingressResolver: async () => null,
    webhookSecretResolver: ref => (ref === 'env:ARCHWAY_FLOWS_WH_STRIPE' ? 'whsec_test_stripe_secret' : null),
    callbackRetryBaseMs: 1_000,
    callbackSweepIntervalMs: 40,
    callbackAllowedOrgIds: new Set([orgA, orgB]),
    shutdownSignal: appShutdown.signal,
    callbackDnsLookup: async () => dnsRecords,
    callbackSender: async delivery => {
      callbackAttemptsSeen += 1;
      if (failCallbackAttemptsRemaining > 0) {
        failCallbackAttemptsRemaining -= 1;
        throw new CallbackDeliveryError('callback_http_503', 503, true);
      }
      deliveries.push(delivery);
      notifyDeliveries();
    },
    authResolver: createStaticTokenAuthResolver({
      [tokAdminA]: { orgId: orgA, actorId: 'admin-a', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      [tokEditorA]: { orgId: orgA, actorId: 'editor-a', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
      [tokViewerA]: { orgId: orgA, actorId: 'viewer-a', orgRole: 'viewer', scopes: ['flows:read'] },
      [tokAdminB]: { orgId: orgB, actorId: 'admin-b', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      [tokSysSpoof]: { orgId: '_sys_agent_callbacks', actorId: 'spoof', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    workflowStarter: {
      async startWorkflow(req) {
        if (nextStartWorkflowError) {
          const mkErr = nextStartWorkflowError;
          nextStartWorkflowError = null;
          throw mkErr();
        }
        startedWorkflows.push(req);
        if (nextStartWorkflowAlreadyExists) {
          nextStartWorkflowAlreadyExists = false;
          return { workflowId: req.workflowId, runId: `trun_existing_${startedWorkflows.length}`, alreadyExists: true };
        }
        return { workflowId: req.workflowId, runId: `trun_ops_${startedWorkflows.length}` };
      },
      async startSyncWebhook(req) {
        if (syncHandler) return syncHandler(req);
        return { status: 200, headers: {}, body: { totalCents: 100 }, output: { totalCents: 100 }, runId: `trun_sync_${randomUUID()}`, runStatus: 'succeeded' };
      },
      async signalEvent(req) {
        sentSignals.push(req);
      },
    },
  });

  const rpc = async (token: string, name: string, args: Record<string, unknown>) => {
    const res = await app.request('/v1/mcp/agent', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  const postStep = async (runRecordId: string, nodeId: string, status: 'running' | 'waiting_approval' | 'succeeded' | 'failed', attempt = 1) => {
    const path = `/internal/runs/${runRecordId}/steps`;
    const body = JSON.stringify({
      org_id: orgA,
      run_id: runRecordId,
      temporal_run_id: `trun_step_${runRecordId}`,
      node_id: nodeId,
      attempt,
      status,
      run_status: status,
      output_json: { ok: true, nodeId },
    });
    const sig = signInternalRequest('POST', path, Buffer.from(body), internalSecret, clockSec);
    const res = await app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-archway-org-id': orgA, 'x-archway-internal-signature': sig },
      body,
    });
    assert.equal(res.status, 200);
  };

  const saveAndPublish = async (definition: Record<string, unknown>) => {
    const saved = await rpc(tokAdminA, 'archway_flows_save_draft', { definition, createOnly: true });
    assert.equal(saved.body.result.isError, false, JSON.stringify(saved.body));
    const pub = await rpc(tokAdminA, 'archway_flows_publish', {
      slug: String(definition.slug),
      flowVersionId: saved.body.result.structuredContent.flowVersionId,
      confirm: true,
    });
    assert.equal(pub.body.result.isError, false, JSON.stringify(pub.body));
  };

  const forbiddenStatePath = `/internal/state/${orgA}/_agent_callbacks/cb_1`;
  const forbiddenStateSig = signInternalRequest('GET', forbiddenStatePath, Buffer.alloc(0), internalSecret, clockSec);
  const forbiddenStateRes = await app.request(forbiddenStatePath, {
    method: 'GET',
    headers: { 'x-archway-org-id': orgA, 'x-archway-internal-signature': forbiddenStateSig },
  });
  assert.equal(forbiddenStateRes.status, 403);

  const forbiddenOutboxPath = `/internal/state/${orgA}/_agent_cb_outbox/job_1`;
  const forbiddenOutboxSig = signInternalRequest('GET', forbiddenOutboxPath, Buffer.alloc(0), internalSecret, clockSec);
  const forbiddenOutboxRes = await app.request(forbiddenOutboxPath, {
    method: 'GET',
    headers: { 'x-archway-org-id': orgA, 'x-archway-internal-signature': forbiddenOutboxSig },
  });
  assert.equal(forbiddenOutboxRes.status, 403);

  const spoofSysAuth = await app.request('/v1/agent-callbacks', {
    headers: { authorization: `Bearer ${tokSysSpoof}` },
  });
  assert.equal(spoofSysAuth.status, 401);

  const forbiddenSysStatePath = '/internal/state/_sys_agent_callbacks/_sys_callback_orgs/org_x';
  const forbiddenSysStateSig = signInternalRequest('GET', forbiddenSysStatePath, Buffer.alloc(0), internalSecret, clockSec);
  const forbiddenSysStateRes = await app.request(forbiddenSysStatePath, {
    method: 'GET',
    headers: { 'x-archway-org-id': '_sys_agent_callbacks', 'x-archway-internal-signature': forbiddenSysStateSig },
  });
  assert.equal(forbiddenSysStateRes.status, 401);

  const forbiddenDedupePath = `/internal/dedupe/${orgA}/_agent_cb_sent/key_1`;
  const forbiddenDedupeBody = JSON.stringify({ ttlSec: 60 });
  const forbiddenDedupeSig = signInternalRequest('POST', forbiddenDedupePath, Buffer.from(forbiddenDedupeBody), internalSecret, clockSec);
  const forbiddenDedupeRes = await app.request(forbiddenDedupePath, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-archway-org-id': orgA, 'x-archway-internal-signature': forbiddenDedupeSig },
    body: forbiddenDedupeBody,
  });
  assert.equal(forbiddenDedupeRes.status, 403);

  const kvSetViewer = await rpc(tokViewerA, 'archway_flows_state_kv', {
    op: 'set',
    namespace: 'agent:crm',
    key: 'last_deal',
    value: { dealId: 'deal_1' },
  });
  assert.equal(kvSetViewer.body.error.code, -32003);

  const kvSecret = await rpc(tokEditorA, 'archway_flows_state_kv', {
    op: 'set',
    namespace: 'agent:crm',
    key: 'bad',
    value: { apiKey: ['sk', 'live', '123456789012345678901234'].join('_') },
  });
  assert.equal(kvSecret.body.error.code, -32602);

  const kvSet = await rpc(tokEditorA, 'archway_flows_state_kv', {
    op: 'set',
    namespace: 'agent:crm',
    key: 'last_deal',
    value: { dealId: 'deal_1', stage: 'proposal' },
    ttlSeconds: 30,
  });
  assert.equal(kvSet.body.result.isError, false);

  const kvGetViewer = await rpc(tokViewerA, 'archway_flows_state_kv', {
    op: 'get',
    namespace: 'agent:crm',
    key: 'last_deal',
  });
  assert.equal(kvGetViewer.body.result.structuredContent.found, true);
  assert.deepEqual(kvGetViewer.body.result.structuredContent.value, { dealId: 'deal_1', stage: 'proposal' });

  const kvList = await rpc(tokViewerA, 'archway_flows_state_kv', { op: 'list', namespace: 'agent:crm' });
  assert.equal(kvList.body.result.structuredContent.count, 1);

  const kvCrossOrg = await rpc(tokAdminB, 'archway_flows_state_kv', {
    op: 'get',
    namespace: 'agent:crm',
    key: 'last_deal',
  });
  assert.equal(kvCrossOrg.body.result.structuredContent.found, false);

  clockSec += 35;
  const kvExpired = await rpc(tokViewerA, 'archway_flows_state_kv', {
    op: 'get',
    namespace: 'agent:crm',
    key: 'last_deal',
  });
  assert.equal(kvExpired.body.result.structuredContent.found, false);

  await rpc(tokEditorA, 'archway_flows_state_kv', { op: 'set', namespace: 'agent:crm', key: 'keep', value: { v: 2 } });
  const kvDel = await rpc(tokEditorA, 'archway_flows_state_kv', { op: 'delete', namespace: 'agent:crm', key: 'keep' });
  assert.equal(kvDel.body.result.structuredContent.deleted, true);

  for (const key of ['p_1', 'p_2', 'p_3']) {
    await rpc(tokEditorA, 'archway_flows_state_kv', { op: 'set', namespace: 'agent:paged', key, value: { key } });
  }
  const page1 = await rpc(tokViewerA, 'archway_flows_state_kv', { op: 'list', namespace: 'agent:paged', limit: 2 });
  assert.equal(page1.body.result.structuredContent.count, 2);
  assert.equal(page1.body.result.structuredContent.hasMore, true);
  assert.equal(page1.body.result.structuredContent.nextCursor, 'p_2');
  const page2 = await rpc(tokViewerA, 'archway_flows_state_kv', { op: 'list', namespace: 'agent:paged', limit: 2, cursor: 'p_2' });
  assert.equal(page2.body.result.structuredContent.count, 1);
  assert.equal(page2.body.result.structuredContent.hasMore, false);
  assert.equal(page2.body.result.structuredContent.nextCursor, null);
  assert.equal(page2.body.result.structuredContent.keys[0].key, 'p_3');

  const restEditorPost = await app.request('/v1/agent-callbacks', {
    method: 'POST',
    headers: { authorization: `Bearer ${tokEditorA}`, 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://hooks.example.com/a', events: ['run.completed'] }),
  });
  assert.equal(restEditorPost.status, 403);

  const restBadExtra = await app.request('/v1/agent-callbacks', {
    method: 'POST',
    headers: { authorization: `Bearer ${tokAdminA}`, 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://hooks.example.com/a', events: ['run.completed'], extra: 1 }),
  });
  assert.equal(restBadExtra.status, 400);

  const restConflictSlug = await app.request('/v1/agent-callbacks', {
    method: 'POST',
    headers: { authorization: `Bearer ${tokAdminA}`, 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'https://hooks.example.com/a', events: ['run.completed'], flow_slug: 'flow-a', flowSlug: 'flow-b' }),
  });
  assert.equal(restConflictSlug.status, 400);

  dnsRecords = [{ address: '10.0.0.12', family: 4 }];
  const ssrfBlocked = await rpc(tokAdminA, 'archway_flows_manage_callbacks', {
    op: 'register',
    id: 'cb_private',
    url: 'https://internal.example.com/hook',
    events: ['run.completed'],
    confirm: true,
  });
  assert.equal(ssrfBlocked.body.error.code, -32602);
  dnsRecords = [{ address: '93.184.216.34', family: 4 }];

  const cbMainRes = await rpc(tokAdminA, 'archway_flows_manage_callbacks', {
    op: 'register',
    id: 'cb_main',
    url: 'https://hooks.example.com/main',
    events: ['run.completed', 'run.failed', 'run.waiting_approval'],
    confirm: true,
  });
  assert.equal(cbMainRes.body.result.isError, false);
  const cbMainSecret = cbMainRes.body.result.structuredContent.signingSecret as string;
  assert.match(cbMainSecret, /^flcb_[A-Za-z0-9_-]{32}$/);

  const cbScopedRes = await app.request('/v1/agent-callbacks', {
    method: 'POST',
    headers: { authorization: `Bearer ${tokAdminA}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      id: 'cb_other_flow',
      url: 'https://hooks.example.com/scoped',
      events: ['run.completed'],
      flow_slug: 'other-flow',
    }),
  });
  assert.equal(cbScopedRes.status, 201);

  const encryptedRowCheck = await pool.connect();
  try {
    await encryptedRowCheck.query('BEGIN');
    await encryptedRowCheck.query("SELECT set_config('app.org_id', $1, true)", [orgA]);
    const rawKv = await encryptedRowCheck.query<{ value_json: Record<string, unknown> }>(
      "SELECT value_json FROM fl_state_kv WHERE namespace='_agent_callbacks' AND key='cb_main'",
    );
    await encryptedRowCheck.query('COMMIT');
    const serialized = JSON.stringify(rawKv.rows[0]?.value_json);
    assert.ok(!serialized.includes(cbMainSecret), 'callback signing secret must be encrypted at rest');
    assert.equal(typeof rawKv.rows[0]?.value_json?.secret_ct, 'string');
  } finally {
    encryptedRowCheck.release();
  }

  const listViewerCb = await app.request('/v1/agent-callbacks', {
    headers: { authorization: `Bearer ${tokViewerA}` },
  });
  assert.equal(listViewerCb.status, 200);
  const listViewerBody = (await listViewerCb.json()) as any;
  assert.equal(listViewerBody.count, 2);
  assert.ok(!JSON.stringify(listViewerBody).includes(cbMainSecret));

  const listOrgBCb = await rpc(tokAdminB, 'archway_flows_manage_callbacks', { op: 'list' });
  assert.equal(listOrgBCb.body.result.structuredContent.count, 0);

  for (let i = 0; i < 14; i++) {
    const r = await rpc(tokAdminA, 'archway_flows_manage_callbacks', {
      op: 'register',
      id: `cb_fill_${i}`,
      url: `https://hooks.example.com/fill-${i}`,
      events: ['run.completed'],
      flowSlug: 'unused-fill-flow',
      confirm: true,
    });
    assert.equal(r.body.result.isError, false);
  }
  const overLimit = await rpc(tokAdminA, 'archway_flows_manage_callbacks', {
    op: 'register',
    id: 'cb_over_17',
    url: 'https://hooks.example.com/over',
    events: ['run.completed'],
    confirm: true,
  });
  assert.equal(overLimit.body.result.isError, true);
  assert.equal(overLimit.body.result.structuredContent.error, 'callback_limit_exceeded');
  for (let i = 0; i < 14; i++) {
    const del = await app.request(`/v1/agent-callbacks/cb_fill_${i}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${tokAdminA}` },
    });
    assert.equal(del.status, 200);
  }

  await saveAndPublish({
    schema: 'archway.flows.definition.v1',
    slug: 'crm-replay-flow',
    title: 'CRM Replay Flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'prep', type: 'noop' },
      {
        id: 'charge_api',
        type: 'http_request',
        method: 'POST',
        url: 'https://api.example.com/v1/charges',
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: 'trigger.charge_key' },
        body: { ok: true },
      },
      { id: 'finish', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'prep' },
      { from: 'prep', port: 'out', to: 'charge_api' },
      { from: 'charge_api', port: 'out', to: 'finish' },
    ],
  });

  const startedRun = await rpc(tokAdminA, 'archway_flows_trigger_run', {
    slug: 'crm-replay-flow',
    payload: { charge_key: 'chg_1' },
    mode: 'async',
  });
  assert.equal(startedRun.body.result.isError, false);
  const runRecId = startedRun.body.result.structuredContent.runRecordId as string;

  await postStep(runRecId, 'charge_api', 'waiting_approval', 1);
  await waitForDeliveries(1);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0]!.callbackId, 'cb_main');
  assert.equal(deliveries[0]!.event, 'run.waiting_approval');
  assert.equal(
    verifyWebhookSignature(Buffer.from(deliveries[0]!.body, 'utf8'), deliveries[0]!.signature, cbMainSecret, { nowSec: clockSec }),
    true,
  );
  assert.equal(deliveries[0]!.headers['x-archway-event'], 'run.waiting_approval');
  assert.equal(deliveries[0]!.headers['x-archway-delivery-id'], deliveries[0]!.deliveryId);

  const opsBeforeDone = await rpc(tokViewerA, 'archway_flows_ops_status', { flowSlug: 'crm-replay-flow', limit: 10 });
  assert.equal(opsBeforeDone.body.result.isError, false);
  assert.equal(opsBeforeDone.body.result.structuredContent.pendingApprovalCount, 1);
  assert.equal(opsBeforeDone.body.result.structuredContent.registeredCallbackCount, 2);
  assert.ok(opsBeforeDone.body.result.structuredContent.usage.dayRunsStarted >= 1);

  const resumeActive = await rpc(tokAdminA, 'archway_flows_resume_run', {
    runId: runRecId,
    eventName: 'WarehouseAck',
    payload: { reviewerNote: 'ok' },
    correlationKey: 'deal_42',
    eventId: 'ev_resume_1',
  });
  assert.equal(resumeActive.body.result.isError, false);
  assert.equal(resumeActive.body.result.structuredContent.kind, 'event');
  assert.equal(sentSignals.length, 1);
  assert.equal(sentSignals[0]!.eventName, 'WarehouseAck');
  assert.equal(sentSignals[0]!.correlationKey, 'deal_42');

  failCallbackAttemptsRemaining = 2;
  const attemptsBeforeRetry = callbackAttemptsSeen;
  await postStep(runRecId, 'prep', 'succeeded', 1);
  await postStep(runRecId, 'finish', 'succeeded', 1);
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(callbackAttemptsSeen, attemptsBeforeRetry + 1, 'attempt 2 must wait for 1s backoff deadline');
  assert.equal(deliveries.length, 1);
  clockSec += 2;
  const attempt2Deadline = Date.now() + 10_000;
  while (callbackAttemptsSeen < attemptsBeforeRetry + 2 && Date.now() < attempt2Deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(callbackAttemptsSeen, attemptsBeforeRetry + 2, 'attempt 3 must wait for 4s backoff deadline');
  assert.equal(deliveries.length, 1);
  const waitOutboxRetrySchedule = async () => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query("SELECT set_config('app.org_id', $1, true)", [orgA]);
        const r = await c.query<{ leased: number }>(
          "SELECT COUNT(*)::integer AS leased FROM fl_state_kv WHERE namespace='_agent_cb_outbox' AND value_json->>'lease_owner' IS NOT NULL",
        );
        await c.query('COMMIT');
        if ((r.rows[0]?.leased ?? 0) === 0) return;
      } finally {
        c.release();
      }
      await new Promise(resolve => setTimeout(resolve, 15));
    }
  };
  await waitOutboxRetrySchedule();
  clockSec += 2;
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(callbackAttemptsSeen, attemptsBeforeRetry + 2, 'attempt 3 must not fire after only 2s of 4s backoff');
  clockSec += 3;
  await waitForDeliveries(2);
  assert.equal(deliveries.length, 2);
  assert.equal(callbackAttemptsSeen, attemptsBeforeRetry + 3);
  assert.equal(deliveries[1]!.callbackId, 'cb_main');
  assert.equal(deliveries[1]!.event, 'run.completed');
  assert.equal(deliveries[1]!.payload.flow_slug, 'crm-replay-flow');
  assert.equal(deliveries[1]!.payload.status, 'succeeded');

  await postStep(runRecId, 'finish', 'succeeded', 2);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(deliveries.length, 2);

  const resumeTerminal = await rpc(tokAdminA, 'archway_flows_resume_run', {
    runId: runRecId,
    eventName: 'deal_approved_note',
    payload: { reviewerNote: 'too late' },
  });
  assert.equal(resumeTerminal.body.result.isError, true);
  assert.equal(resumeTerminal.body.result.structuredContent.error, 'run_not_active');

  const replaySafe = await rpc(tokAdminA, 'archway_flows_replay_run', {
    runId: runRecId,
    fromNodeId: 'finish',
    confirm: true,
  });
  assert.equal(replaySafe.body.result.isError, false);
  assert.equal(replaySafe.body.result.structuredContent.fromNodeId, 'finish');

  const replayBlocked = await rpc(tokAdminA, 'archway_flows_replay_run', {
    runId: runRecId,
    fromNodeId: 'prep',
    confirm: true,
  });
  assert.equal(replayBlocked.body.result.isError, true);
  assert.equal(replayBlocked.body.result.structuredContent.error, 'REPLAY_NON_IDEMPOTENT_REFUSED');

  const replayOverride = await rpc(tokAdminA, 'archway_flows_replay_run', {
    runId: runRecId,
    fromNodeId: 'prep',
    overridePolicy: true,
    idempotencyKey: 'replay_idemp_1',
    confirm: true,
  });
  assert.equal(replayOverride.body.result.isError, false);
  assert.equal(replayOverride.body.result.structuredContent.fromNodeId, 'prep');
  const startedBeforeDupReplay = startedWorkflows.length;
  const replayDup = await rpc(tokAdminA, 'archway_flows_replay_run', {
    runId: runRecId,
    fromNodeId: 'prep',
    overridePolicy: true,
    idempotencyKey: 'replay_idemp_1',
    confirm: true,
  });
  assert.equal(replayDup.body.result.isError, false);
  assert.equal(replayDup.body.result.structuredContent.deduplicated, true);
  assert.equal(replayDup.body.result.structuredContent.runRecordId, replayOverride.body.result.structuredContent.runRecordId);
  assert.equal(startedWorkflows.length, startedBeforeDupReplay);

  nextStartWorkflowError = () => new WorkflowBridgeError('uncertain timeout', 504, false, false);
  const replayUncertain = await rpc(tokAdminA, 'archway_flows_replay_run', {
    runId: runRecId,
    fromNodeId: 'finish',
    idempotencyKey: 'replay_uncertain_1',
    confirm: true,
  });
  assert.equal(replayUncertain.body.result.isError, true);
  assert.equal(replayUncertain.body.result.structuredContent.error, 'workflow_start_uncertain');
  assert.ok(replayUncertain.body.result.structuredContent.runRecordId);
  assert.ok(replayUncertain.body.result.structuredContent.workflowId);
  const startedBeforeUncertainRetry = startedWorkflows.length;
  const replayUncertainRetry = await rpc(tokAdminA, 'archway_flows_replay_run', {
    runId: runRecId,
    fromNodeId: 'finish',
    idempotencyKey: 'replay_uncertain_1',
    confirm: true,
  });
  assert.equal(replayUncertainRetry.body.result.isError, true);
  assert.equal(replayUncertainRetry.body.result.structuredContent.error, 'workflow_start_uncertain');
  assert.equal(replayUncertainRetry.body.result.structuredContent.runRecordId, replayUncertain.body.result.structuredContent.runRecordId);
  assert.equal(startedWorkflows.length, startedBeforeUncertainRetry);

  clockSec += 70;
  nextStartWorkflowAlreadyExists = true;
  const replayReclaimExisting = await rpc(tokAdminA, 'archway_flows_replay_run', {
    runId: runRecId,
    fromNodeId: 'finish',
    idempotencyKey: 'replay_uncertain_1',
    confirm: true,
  });
  assert.equal(replayReclaimExisting.body.result.isError, false);
  assert.equal(replayReclaimExisting.body.result.structuredContent.deduplicated, true);
  assert.equal(replayReclaimExisting.body.result.structuredContent.runRecordId, replayUncertain.body.result.structuredContent.runRecordId);
  assert.match(replayReclaimExisting.body.result.structuredContent.runId, /^trun_existing_/);

  nextStartWorkflowError = () => new WorkflowBridgeError('uncertain initial', 504, false, false);
  const replayUncertainNoRefund1 = await rpc(tokAdminA, 'archway_flows_replay_run', {
    runId: runRecId,
    fromNodeId: 'finish',
    idempotencyKey: 'replay_uncertain_no_refund',
    confirm: true,
  });
  assert.equal(replayUncertainNoRefund1.body.result.isError, true);
  assert.equal(replayUncertainNoRefund1.body.result.structuredContent.error, 'workflow_start_uncertain');
  const opsBeforeUncertainReclaim = await rpc(tokViewerA, 'archway_flows_ops_status', { limit: 5 });
  const runsBeforeUncertainReclaim = opsBeforeUncertainReclaim.body.result.structuredContent.usage.dayRunsStarted as number;
  clockSec += 70;
  nextStartWorkflowError = () => new WorkflowBridgeError('confirmed not started on reclaim', 422, true, false);
  const replayUncertainNoRefund2 = await rpc(tokAdminA, 'archway_flows_replay_run', {
    runId: runRecId,
    fromNodeId: 'finish',
    idempotencyKey: 'replay_uncertain_no_refund',
    confirm: true,
  });
  assert.equal(replayUncertainNoRefund2.body.result.isError, true);
  assert.equal(replayUncertainNoRefund2.body.result.structuredContent.error, 'workflow_start_uncertain');
  assert.equal(replayUncertainNoRefund2.body.result.structuredContent.runRecordId, replayUncertainNoRefund1.body.result.structuredContent.runRecordId);
  const opsAfterUncertainReclaim = await rpc(tokViewerA, 'archway_flows_ops_status', { limit: 5 });
  assert.equal(opsAfterUncertainReclaim.body.result.structuredContent.usage.dayRunsStarted, runsBeforeUncertainReclaim);

  const startedBeforeSecondLeaseCheck = startedWorkflows.length;
  clockSec += 5;
  const replayStillLeased = await rpc(tokAdminA, 'archway_flows_replay_run', {
    runId: runRecId,
    fromNodeId: 'finish',
    idempotencyKey: 'replay_uncertain_no_refund',
    confirm: true,
  });
  assert.equal(replayStillLeased.body.result.isError, true);
  assert.equal(replayStillLeased.body.result.structuredContent.error, 'workflow_start_uncertain');
  assert.equal(startedWorkflows.length, startedBeforeSecondLeaseCheck, 'second uncertain start must retain 60s lease against immediate retry');

  const deliveriesBeforeStartFailed = deliveries.length;
  nextStartWorkflowError = () => new WorkflowBridgeError('confirmed not started', 422, true, false);
  const replayStartFailFirst = await rpc(tokAdminA, 'archway_flows_replay_run', {
    runId: runRecId,
    fromNodeId: 'finish',
    idempotencyKey: 'replay_sf_then_fail',
    confirm: true,
  });
  assert.equal(replayStartFailFirst.body.result.isError, true);
  await waitForDeliveries(deliveriesBeforeStartFailed + 1);
  assert.equal(deliveries[deliveries.length - 1]!.event, 'run.failed');
  assert.equal(deliveries[deliveries.length - 1]!.payload.status, 'start_failed');

  nextStartWorkflowError = () => new WorkflowBridgeError('confirmed not started same second', 422, true, false);
  const replayStartFailSecondSameSec = await rpc(tokAdminA, 'archway_flows_replay_run', {
    runId: runRecId,
    fromNodeId: 'finish',
    idempotencyKey: 'replay_sf_then_fail',
    confirm: true,
  });
  assert.equal(replayStartFailSecondSameSec.body.result.isError, true);
  await waitForDeliveries(deliveriesBeforeStartFailed + 2);
  assert.equal(deliveries[deliveries.length - 1]!.event, 'run.failed');
  assert.equal(deliveries[deliveries.length - 1]!.payload.status, 'start_failed');

  clockSec += 2;
  const replayRetryOk = await rpc(tokAdminA, 'archway_flows_replay_run', {
    runId: runRecId,
    fromNodeId: 'finish',
    idempotencyKey: 'replay_sf_then_fail',
    confirm: true,
  });
  assert.equal(replayRetryOk.body.result.isError, false);
  const replayedRecId = replayRetryOk.body.result.structuredContent.runRecordId as string;
  const deliveriesBeforeExecFail = deliveries.length;
  await postStep(replayedRecId, 'finish', 'failed', 1);
  await waitForDeliveries(deliveriesBeforeExecFail + 1);
  assert.equal(deliveries[deliveries.length - 1]!.event, 'run.failed');
  assert.equal(deliveries[deliveries.length - 1]!.payload.run_record_id, replayedRecId);
  assert.equal(deliveries[deliveries.length - 1]!.payload.status, 'failed');

  await saveAndPublish({
    schema: 'archway.flows.definition.v1',
    slug: 'strict-output-mcp',
    title: 'Strict Output MCP',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: {
      id: 'start',
      type: 'mcp_tool',
      toolName: 'strict_output_tool',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
      outputSchema: { type: 'object', properties: { totalCents: { type: 'integer' } }, required: ['totalCents'], additionalProperties: false },
    },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  });

  let releaseSyncValidation: () => void = () => {};
  let markWorkerDone: () => void = () => {};
  const workerDonePromise = new Promise<void>(resolve => { markWorkerDone = resolve; });
  const syncReleasePromise = new Promise<void>(resolve => { releaseSyncValidation = resolve; });
  syncHandler = async req => {
    await postStep(req.runRecordId!, 'done', 'succeeded', 1);
    markWorkerDone();
    await syncReleasePromise;
    return {
      status: 200,
      headers: {},
      body: { wrong: 'schema' },
      output: { wrong: 'schema' },
      runId: 'trun_strict_bad',
      runStatus: 'succeeded',
    };
  };
  const strictCallPromise = rpc(tokEditorA, 'archway_flows_trigger_run', {
    slug: 'strict-output-mcp',
    payload: { id: 'o_1' },
    mode: 'sync',
  });
  await workerDonePromise;
  await new Promise(resolve => setTimeout(resolve, 120));
  const countBeforeStrictReject = deliveries.length;
  assert.equal(
    deliveries.some(d => d.payload.flow_slug === 'strict-output-mcp' && d.event === 'run.completed'),
    false,
    'run.completed callback must not fire while sync output validation is pending',
  );
  releaseSyncValidation();
  const strictCallRes = await strictCallPromise;
  assert.equal(strictCallRes.body.result.isError, true);
  await waitForDeliveries(countBeforeStrictReject + 1);
  assert.equal(deliveries[deliveries.length - 1]!.event, 'run.failed');
  assert.equal(deliveries[deliveries.length - 1]!.payload.flow_slug, 'strict-output-mcp');
  assert.equal(deliveries[deliveries.length - 1]!.payload.error_summary, 'output_rejected');
  syncHandler = null;

  let stuckSyncRunId = '';
  let markStuckDone: () => void = () => {};
  const stuckDonePromise = new Promise<void>(resolve => { markStuckDone = resolve; });
  let releaseStuckSync: () => void = () => {};
  const stuckReleasePromise = new Promise<void>(resolve => { releaseStuckSync = resolve; });
  syncHandler = async req => {
    stuckSyncRunId = req.runRecordId!;
    await postStep(stuckSyncRunId, 'done', 'succeeded', 1);
    markStuckDone();
    await stuckReleasePromise;
    return { status: 200, headers: {}, body: { totalCents: 10 }, output: { totalCents: 10 }, runId: 'trun_stuck', runStatus: 'succeeded' };
  };
  const countBeforeExpiry = deliveries.length;
  const stuckPromise = rpc(tokEditorA, 'archway_flows_trigger_run', {
    slug: 'strict-output-mcp',
    payload: { id: 'o_lease_exp' },
    mode: 'sync',
  });
  await stuckDonePromise;
  clockSec += 120;
  await waitForDeliveries(countBeforeExpiry + 1);
  assert.equal(deliveries[deliveries.length - 1]!.event, 'run.failed');
  assert.equal(deliveries[deliveries.length - 1]!.payload.run_record_id, stuckSyncRunId);
  assert.equal(deliveries[deliveries.length - 1]!.payload.error_summary, 'output_validation_incomplete');
  releaseStuckSync();
  const stuckRes = await stuckPromise;
  assert.equal(stuckRes.body.result.isError, true, 'late sync response must not report success after expired lease reconciled to failed');
  assert.equal(stuckRes.body.result.structuredContent.status, 'failed');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(
    deliveries.some(d => d.payload.run_record_id === stuckSyncRunId && d.event === 'run.completed'),
    false,
    'late sync response must not emit run.completed after lease expiry failure',
  );
  syncHandler = null;

  const snapRun = await rpc(tokAdminA, 'archway_flows_trigger_run', {
    slug: 'crm-replay-flow',
    payload: { charge_key: 'chg_snapshot_1' },
    mode: 'async',
  });
  const snapRunId = snapRun.body.result.structuredContent.runRecordId as string;
  failCallbackAttemptsRemaining = 1;
  const deliveriesBeforeSnap = deliveries.length;
  await postStep(snapRunId, 'charge_api', 'waiting_approval', 1);
  await waitOutboxAttemptReleased(orgA, snapRunId);
  await postStep(snapRunId, 'finish', 'succeeded', 1);
  await waitForDeliveries(deliveriesBeforeSnap + 1);
  clockSec += 2;
  await waitForDeliveries(deliveriesBeforeSnap + 2);
  const snapEvents = deliveries.slice(deliveriesBeforeSnap);
  const waitedEvent = snapEvents.find(d => d.event === 'run.waiting_approval');
  const completedEvent = snapEvents.find(d => d.event === 'run.completed');
  assert.ok(waitedEvent && completedEvent);
  assert.equal(waitedEvent.payload.status, 'waiting_approval');
  assert.equal(completedEvent.payload.status, 'succeeded');

  const replaceRun = await rpc(tokAdminA, 'archway_flows_trigger_run', {
    slug: 'crm-replay-flow',
    payload: { charge_key: 'chg_replace_1' },
    mode: 'async',
  });
  const replaceRunId = replaceRun.body.result.structuredContent.runRecordId as string;
  failCallbackAttemptsRemaining = 1;
  await postStep(replaceRunId, 'finish', 'succeeded', 1);
  await waitOutboxAttemptReleased(orgA, replaceRunId);
  const replacedCb = await rpc(tokAdminA, 'archway_flows_manage_callbacks', {
    op: 'register',
    id: 'cb_main',
    url: 'https://hooks.example.com/replaced-target',
    events: ['run.completed'],
    confirm: true,
  });
  assert.equal(replacedCb.body.result.isError, false);
  clockSec += 5;
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(
    deliveries.some(d => d.payload.run_record_id === replaceRunId && d.url === 'https://hooks.example.com/replaced-target'),
    false,
    'replacing a callback must invalidate queued jobs from the previous version',
  );
  await postStep(replaceRunId, 'finish', 'succeeded', 2);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(
    deliveries.some(d => d.payload.run_record_id === replaceRunId && d.url === 'https://hooks.example.com/replaced-target'),
    false,
    'revisiting a historical terminal run must not deliver to a newly replaced callback',
  );

  await saveAndPublish({
    schema: 'archway.flows.definition.v1',
    slug: 'crm-won-handler',
    title: 'CRM Won Handler',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'connections_event', eventName: 'crm_deal_won' },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  });

  const emitConsent = await rpc(tokAdminA, 'archway_flows_emit_event', {
    eventName: 'consent_updated',
    eventId: 'evt_consent_001',
    payload: { consent: { scope: 'denied' } },
    confirm: true,
  });
  assert.equal(emitConsent.body.error.code, -32602);

  const emitFirst = await rpc(tokAdminA, 'archway_flows_emit_event', {
    eventName: 'crm_deal_won',
    eventId: 'evt_deal_won_001',
    payload: { deal_id: 'deal_99' },
    personKey: 'person_99',
    confirm: true,
  });
  assert.equal(emitFirst.body.result.isError, false);
  assert.equal(emitFirst.body.result.structuredContent.status, 'accepted');
  assert.equal(emitFirst.body.result.structuredContent.started.length, 1);

  const emitDup = await rpc(tokAdminA, 'archway_flows_emit_event', {
    eventName: 'crm_deal_won',
    eventId: 'evt_deal_won_001',
    payload: { deal_id: 'deal_99' },
    confirm: true,
  });
  assert.equal(emitDup.body.result.isError, false);
  assert.equal(emitDup.body.result.structuredContent.status, 'duplicate');
  assert.equal(emitDup.body.result.structuredContent.duplicates.length, 1);

  nextStartWorkflowError = () => new WorkflowBridgeError('start failed event', 422, true, false);
  const emitFailedFirst = await rpc(tokAdminA, 'archway_flows_emit_event', {
    eventName: 'crm_deal_won',
    eventId: 'evt_mismatch_001',
    payload: { deal_id: 'deal_mismatch' },
    confirm: true,
  });
  assert.equal(emitFailedFirst.body.result.isError, true);
  assert.equal(emitFailedFirst.body.result.structuredContent.failures.length, 1);
  const startedBeforeMismatch = startedWorkflows.length;
  const emitWrongEventName = await rpc(tokAdminA, 'archway_flows_emit_event', {
    eventName: 'unrelated_event',
    eventId: 'evt_mismatch_001',
    payload: { deal_id: 'other' },
    confirm: true,
  });
  assert.equal(emitWrongEventName.body.result.isError, false);
  assert.equal(emitWrongEventName.body.result.structuredContent.started.length, 0);
  assert.equal(startedWorkflows.length, startedBeforeMismatch, 'reusing eventId with a different eventName must not restart an unrelated failed workflow');

  await saveAndPublish({
    schema: 'archway.flows.definition.v1',
    slug: 'stripe-hook-flow',
    title: 'Stripe Hook Flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'webhook', provider: 'stripe', authMode: 'hmac' },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  });
  const mintMissingSecret = await rpc(tokAdminA, 'archway_flows_mint_trigger_token', {
    slug: 'stripe-hook-flow',
    kind: 'webhook',
    confirm: true,
  });
  assert.equal(mintMissingSecret.body.result.isError, true);
  assert.equal(mintMissingSecret.body.result.structuredContent.error, 'webhook_secret_ref_required');

  const mintUnresolvableSecret = await rpc(tokAdminA, 'archway_flows_mint_trigger_token', {
    slug: 'stripe-hook-flow',
    kind: 'webhook',
    webhookSecretRef: 'env:STRIPE_WEBHOOK_SECRET',
    confirm: true,
  });
  assert.equal(mintUnresolvableSecret.body.result.isError, true);
  assert.equal(mintUnresolvableSecret.body.result.structuredContent.error, 'webhook_secret_ref_unresolvable');

  const mintWebhook = await rpc(tokAdminA, 'archway_flows_mint_trigger_token', {
    slug: 'stripe-hook-flow',
    kind: 'webhook',
    webhookSecretRef: 'env:ARCHWAY_FLOWS_WH_STRIPE',
    confirm: true,
  });
  assert.equal(mintWebhook.body.result.isError, false);
  assert.match(mintWebhook.body.result.structuredContent.token, /^flw_[A-Za-z0-9_-]{32}$/);
  assert.equal(
    mintWebhook.body.result.structuredContent.ingressPath,
    `/v1/ingress/webhooks/${mintWebhook.body.result.structuredContent.token}`,
  );

  await saveAndPublish({
    schema: 'archway.flows.definition.v1',
    slug: 'lead-form-flow',
    title: 'Lead Form Flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: {
      id: 'start',
      type: 'form',
      title: 'Inbound Lead',
      fields: [{ name: 'company', label: 'Company', type: 'string', required: true }],
    },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  });
  const mintForm = await rpc(tokAdminA, 'archway_flows_mint_trigger_token', {
    slug: 'lead-form-flow',
    kind: 'form',
    confirm: true,
  });
  assert.equal(mintForm.body.result.isError, false);
  assert.match(mintForm.body.result.structuredContent.token, /^flf_[A-Za-z0-9_-]{32}$/);
  const formIngressRes = await app.request(mintForm.body.result.structuredContent.ingressPath, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ fields: { company: 'Acme Corp' } }),
  });
  assert.equal(formIngressRes.status, 202);

  await saveAndPublish({
    schema: 'archway.flows.definition.v1',
    slug: 'agent-chat-flow',
    title: 'Agent Chat Flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'chat', title: 'Ops Chat' },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  });
  const mintChat = await rpc(tokAdminA, 'archway_flows_mint_trigger_token', {
    slug: 'agent-chat-flow',
    kind: 'chat',
    confirm: true,
  });
  assert.equal(mintChat.body.result.isError, false);
  assert.match(mintChat.body.result.structuredContent.token, /^flc_[A-Za-z0-9_-]{32}$/);
  const chatIngressRes = await app.request(mintChat.body.result.structuredContent.ingressPath, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'Summarize open Q4 deals' }),
  });
  assert.equal(chatIngressRes.status, 202);

  const delMain = await rpc(tokAdminA, 'archway_flows_manage_callbacks', {
    op: 'delete',
    id: 'cb_main',
    confirm: true,
  });
  assert.equal(delMain.body.result.isError, false);
  assert.equal(delMain.body.result.structuredContent.deleted, true);

  const opsFinal = await rpc(tokViewerA, 'archway_flows_ops_status', { limit: 1 });
  assert.equal(opsFinal.body.result.isError, false);
  assert.equal(opsFinal.body.result.structuredContent.registeredCallbackCount, 1);
  assert.ok(opsFinal.body.result.structuredContent.recentFailureCount >= 2);
  assert.equal(opsFinal.body.result.structuredContent.recentFailures.length, 1);
  assert.equal(opsFinal.body.result.structuredContent.recentFailuresTruncated, true);

  const runningBeforeCbRun = await rpc(tokAdminA, 'archway_flows_trigger_run', {
    slug: 'crm-replay-flow',
    payload: { charge_key: 'chg_late_approval' },
    mode: 'async',
  });
  const lateApprovalRunId = runningBeforeCbRun.body.result.structuredContent.runRecordId as string;
  await postStep(lateApprovalRunId, 'charge_api', 'running', 1);
  await new Promise(resolve => setTimeout(resolve, 25));
  const lateCb = await rpc(tokAdminA, 'archway_flows_manage_callbacks', {
    op: 'register',
    id: 'cb_late_ap',
    url: 'https://hooks.example.com/late-approval',
    events: ['run.waiting_approval'],
    confirm: true,
  });
  assert.equal(lateCb.body.result.isError, false);
  const deliveriesBeforeLateAp = deliveries.length;
  await postStep(lateApprovalRunId, 'charge_api', 'waiting_approval', 1);
  await waitForDeliveries(deliveriesBeforeLateAp + 1);
  assert.ok(
    deliveries.slice(deliveriesBeforeLateAp).some(d => d.callbackId === 'cb_late_ap' && d.payload.run_record_id === lateApprovalRunId),
    'callback registered while step is running must receive waiting_approval when step transitions later',
  );
  await rpc(tokAdminA, 'archway_flows_manage_callbacks', { op: 'delete', id: 'cb_late_ap', confirm: true });

  appShutdown.abort();
  const restartedDeliveries: AgentCallbackDelivery[] = [];
  const orgRestart = `org_ops_r_${randomUUID().slice(0, 8)}`;
  const tokRestartAdmin = `tok_ops_r_${randomUUID()}`;
  const preRestartShutdown = new AbortController();
  t.after(() => preRestartShutdown.abort());
  const preRestartApp = createApp({
    pool,
    internalAuthSecret: internalSecret,
    nowSec: () => clockSec,
    ingressResolver: async () => null,
    callbackRetryBaseMs: 1_000,
    callbackSweepIntervalMs: 0,
    callbackAllowedOrgIds: new Set([orgRestart]),
    shutdownSignal: preRestartShutdown.signal,
    callbackDnsLookup: async () => dnsRecords,
    callbackSender: async () => {
      throw new CallbackDeliveryError('callback_http_503', 503, true);
    },
    authResolver: createStaticTokenAuthResolver({
      [tokRestartAdmin]: { orgId: orgRestart, actorId: 'r-admin', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    workflowStarter: {
      async startWorkflow(req) { return { workflowId: req.workflowId, runId: `trun_pre_${randomUUID()}` }; },
    },
  });
  const preRpc = async (name: string, args: Record<string, unknown>) =>
    (await (await preRestartApp.request('/v1/mcp/agent', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokRestartAdmin}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })).json()) as any;
  const rCb = await preRpc('archway_flows_manage_callbacks', {
    op: 'register',
    id: 'cb_restart',
    url: 'https://hooks.example.com/restart-hook',
    events: ['run.completed'],
    confirm: true,
  });
  assert.equal(rCb.result.isError, false);
  const rFlowDef = {
    schema: 'archway.flows.definition.v1',
    slug: 'restart-recovery-flow',
    title: 'Restart Recovery Flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  };
  const rSaved = await preRpc('archway_flows_save_draft', { definition: rFlowDef, createOnly: true });
  await preRpc('archway_flows_publish', { slug: 'restart-recovery-flow', flowVersionId: rSaved.result.structuredContent.flowVersionId, confirm: true });
  const rTriggered = await preRpc('archway_flows_trigger_run', { slug: 'restart-recovery-flow', mode: 'async' });
  const restartRunId = rTriggered.result.structuredContent.runRecordId as string;
  const rStepPath = `/internal/runs/${restartRunId}/steps`;
  const rStepBody = JSON.stringify({
    org_id: orgRestart,
    run_id: restartRunId,
    temporal_run_id: `trun_r_${restartRunId}`,
    node_id: 'done',
    attempt: 1,
    status: 'succeeded',
    run_status: 'succeeded',
  });
  const rStepSig = signInternalRequest('POST', rStepPath, Buffer.from(rStepBody), internalSecret, clockSec);
  assert.equal(
    (await preRestartApp.request(rStepPath, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-archway-org-id': orgRestart, 'x-archway-internal-signature': rStepSig },
      body: rStepBody,
    })).status,
    200,
  );
  await waitOutboxAttemptReleased(orgRestart, restartRunId);
  preRestartShutdown.abort();
  const restartedShutdown = new AbortController();
  t.after(() => restartedShutdown.abort());
  const restartedApp = createApp({
    pool,
    internalAuthSecret: internalSecret,
    nowSec: () => clockSec,
    ingressResolver: async () => null,
    callbackRetryBaseMs: 1_000,
    callbackSweepIntervalMs: 30,
    callbackAllowedOrgIds: new Set([orgRestart]),
    shutdownSignal: restartedShutdown.signal,
    callbackDnsLookup: async () => dnsRecords,
    callbackSender: async delivery => {
      if (delivery.payload.org_id === orgRestart) {
        restartedDeliveries.push(delivery);
      }
    },
    authResolver: createStaticTokenAuthResolver({}),
    workflowStarter: {
      async startWorkflow(req) { return { workflowId: req.workflowId, runId: `trun_r_${randomUUID()}` }; },
    },
  });
  assert.ok(restartedApp);
  clockSec += 2;
  const restartDeadline = Date.now() + 10_000;
  while (!restartedDeliveries.some(d => d.payload.run_record_id === restartRunId) && Date.now() < restartDeadline) {
    clockSec += 1;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.ok(
    restartedDeliveries.some(d => d.payload.run_record_id === restartRunId && d.event === 'run.completed'),
    'restarted instance must discover and deliver persisted pending outbox callbacks',
  );

  const exhaustedOutboxKey = `exhausted_${randomUUID().slice(0, 8)}`;
  const exhaustedRunId = randomUUID();
  const exhaustedDedupeKey = `cb_restart:exhausted:${exhaustedRunId}:run.completed`;
  const exhaustedClient = await pool.connect();
  try {
    await exhaustedClient.query('BEGIN');
    await exhaustedClient.query("SELECT set_config('app.org_id', $1, true)", [orgRestart]);
    const cbMetaRow = await exhaustedClient.query<{ version: string }>(
      "SELECT value_json->>'version' AS version FROM fl_state_kv WHERE namespace='_agent_callbacks' AND key='cb_restart'",
    );
    const cbRestartVersion = cbMetaRow.rows[0]?.version ?? '';
    assert.ok(cbRestartVersion.length > 0);
    await exhaustedClient.query(
      `INSERT INTO fl_state_kv (org_id, namespace, key, value_json, updated_at)
       VALUES ($1, '_agent_cb_outbox', $2, $3::jsonb, now())`,
      [
        orgRestart,
        exhaustedOutboxKey,
        JSON.stringify({
          callback_id: 'cb_restart',
          callback_version: cbRestartVersion,
          run_record_id: exhaustedRunId,
          event: 'run.completed',
          dedupe_key: exhaustedDedupeKey,
          delivery_id: `dlv_${exhaustedOutboxKey}`,
          attempts: 5,
          next_attempt_at: clockSec - 10,
          lease_until: clockSec - 5,
          lease_owner: 'crashed-worker-id',
          created_at_sec: clockSec - 60,
          payload_snapshot: {
            run_record_id: exhaustedRunId,
            run_id: `trun_ex_${exhaustedRunId}`,
            workflow_id: `wf_ex_${exhaustedRunId}`,
            flow_slug: 'restart-recovery-flow',
            status: 'succeeded',
            error_summary: null,
            started_at: new Date((clockSec - 60) * 1000).toISOString(),
            finished_at: new Date((clockSec - 50) * 1000).toISOString(),
          },
        }),
      ],
    );
    await exhaustedClient.query('COMMIT');
  } finally {
    exhaustedClient.release();
  }
  const exhaustDeadline = Date.now() + 10_000;
  let exhaustedRemoved = false;
  let exhaustedDeadLetterMeta: Record<string, unknown> | null = null;
  while (Date.now() < exhaustDeadline) {
    const checkClient = await pool.connect();
    try {
      await checkClient.query('BEGIN');
      await checkClient.query("SELECT set_config('app.org_id', $1, true)", [orgRestart]);
      const row = await checkClient.query(
        "SELECT 1 FROM fl_state_kv WHERE namespace='_agent_cb_outbox' AND key=$1",
        [exhaustedOutboxKey],
      );
      const dedupeRow = await checkClient.query<{ metadata_json: Record<string, unknown> }>(
        "SELECT metadata_json FROM fl_dedupe_keys WHERE scope='_agent_cb_sent' AND dedupe_key=$1",
        [exhaustedDedupeKey],
      );
      await checkClient.query('COMMIT');
      if (row.rows.length === 0 && dedupeRow.rows[0]) {
        exhaustedRemoved = true;
        exhaustedDeadLetterMeta = dedupeRow.rows[0].metadata_json;
        break;
      }
    } finally {
      checkClient.release();
    }
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert.equal(exhaustedRemoved, true, 'crashed outbox item at MAX_CALLBACK_ATTEMPTS must be dead-lettered');
  assert.equal(exhaustedDeadLetterMeta?.failed, true);
  assert.equal(exhaustedDeadLetterMeta?.attempts, 5);
  assert.equal(exhaustedDeadLetterMeta?.delivery_id, `dlv_${exhaustedOutboxKey}`);
  assert.equal(exhaustedDeadLetterMeta?.payload_sha256, undefined);
  assert.equal(
    restartedDeliveries.some(d => d.payload.run_record_id === exhaustedRunId),
    false,
    'crashed outbox item at MAX_CALLBACK_ATTEMPTS must not trigger a 6th delivery attempt',
  );

  restartedShutdown.abort();
  const orgRotate = `org_ops_rot_${randomUUID().slice(0, 8)}`;
  const tokRotateAdmin = `tok_ops_rot_${randomUUID()}`;
  const secretV1 = 'internal-secret-rotation-v1-test';
  const secretV2 = 'internal-secret-rotation-v2-test';
  const v1Shutdown = new AbortController();
  t.after(() => v1Shutdown.abort());
  const v1App = createApp({
    pool,
    internalAuthSecret: secretV1,
    nowSec: () => clockSec,
    ingressResolver: async () => null,
    callbackRetryBaseMs: 1_000,
    callbackSweepIntervalMs: 0,
    callbackAllowedOrgIds: new Set([orgRotate]),
    shutdownSignal: v1Shutdown.signal,
    callbackDnsLookup: async () => dnsRecords,
    callbackSender: async () => {
      throw new CallbackDeliveryError('callback_http_503', 503, true);
    },
    authResolver: createStaticTokenAuthResolver({
      [tokRotateAdmin]: { orgId: orgRotate, actorId: 'rot-admin', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    workflowStarter: {
      async startWorkflow(req) { return { workflowId: req.workflowId, runId: `trun_rot_${randomUUID()}` }; },
    },
  });
  const rotRpc = async (name: string, args: Record<string, unknown>) =>
    (await (await v1App.request('/v1/mcp/agent', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokRotateAdmin}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })).json()) as any;
  const rotCb = await rotRpc('archway_flows_manage_callbacks', {
    op: 'register',
    id: 'cb_rot',
    url: 'https://hooks.example.com/rot-hook',
    events: ['run.completed', 'run.failed', 'run.waiting_approval'],
    confirm: true,
  });
  assert.equal(rotCb.result.isError, false);
  const rotSecret = rotCb.result.structuredContent.signingSecret as string;
  const rotFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'rotate-flow',
    title: 'Rotate Flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  };
  const rotSaved = await rotRpc('archway_flows_save_draft', { definition: rotFlow, createOnly: true });
  await rotRpc('archway_flows_publish', { slug: 'rotate-flow', flowVersionId: rotSaved.result.structuredContent.flowVersionId, confirm: true });
  const rotTrig = await rotRpc('archway_flows_trigger_run', { slug: 'rotate-flow', mode: 'async' });
  const rotRunId = rotTrig.result.structuredContent.runRecordId as string;
  const rotStepPath = `/internal/runs/${rotRunId}/steps`;
  const rotStepBody = JSON.stringify({
    org_id: orgRotate,
    run_id: rotRunId,
    temporal_run_id: `trun_rot_${rotRunId}`,
    node_id: 'done',
    attempt: 1,
    status: 'succeeded',
    run_status: 'succeeded',
  });
  const rotStepSig = signInternalRequest('POST', rotStepPath, Buffer.from(rotStepBody), secretV1, clockSec);
  assert.equal(
    (await v1App.request(rotStepPath, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-archway-org-id': orgRotate, 'x-archway-internal-signature': rotStepSig },
      body: rotStepBody,
    })).status,
    200,
  );
  await waitOutboxAttemptReleased(orgRotate, rotRunId);
  v1Shutdown.abort();

  const decryptErrors: string[] = [];
  const missingKeyShutdown = new AbortController();
  t.after(() => missingKeyShutdown.abort());
  const missingKeyApp = createApp({
    pool,
    internalAuthSecret: secretV2,
    nowSec: () => clockSec,
    ingressResolver: async () => null,
    callbackRetryBaseMs: 1_000,
    callbackSweepIntervalMs: 30,
    callbackAllowedOrgIds: new Set([orgRotate]),
    shutdownSignal: missingKeyShutdown.signal,
    callbackDnsLookup: async () => dnsRecords,
    onCallbackError: (_err, ctx) => { decryptErrors.push(ctx); },
    callbackSender: async () => {},
    authResolver: createStaticTokenAuthResolver({}),
    workflowStarter: {
      async startWorkflow(req) { return { workflowId: req.workflowId, runId: `trun_rot_${randomUUID()}` }; },
    },
  });
  assert.ok(missingKeyApp);
  clockSec += 2;
  const decryptDeadline = Date.now() + 10_000;
  while (!decryptErrors.includes('decrypt') && Date.now() < decryptDeadline) {
    clockSec += 1;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.ok(decryptErrors.includes('decrypt'), 'missing rotation key must surface decrypt error');
  missingKeyShutdown.abort();

  const rotatedDeliveries: AgentCallbackDelivery[] = [];
  const rotatedShutdown = new AbortController();
  t.after(() => rotatedShutdown.abort());
  const rotatedApp = createApp({
    pool,
    internalAuthSecret: secretV1,
    callbackEncryptionKeyring: { primaryKeyId: 'k_explicit', keys: { k_explicit: secretV2 } },
    nowSec: () => clockSec,
    ingressResolver: async () => null,
    callbackRetryBaseMs: 1_000,
    callbackSweepIntervalMs: 30,
    callbackAllowedOrgIds: new Set([orgRotate]),
    shutdownSignal: rotatedShutdown.signal,
    callbackDnsLookup: async () => dnsRecords,
    callbackSender: async delivery => {
      if (delivery.payload.org_id === orgRotate) rotatedDeliveries.push(delivery);
    },
    authResolver: createStaticTokenAuthResolver({}),
    workflowStarter: {
      async startWorkflow(req) { return { workflowId: req.workflowId, runId: `trun_rot_${randomUUID()}` }; },
    },
  });
  assert.ok(rotatedApp);
  clockSec += 35;
  const rotDeadline = Date.now() + 10_000;
  while (!rotatedDeliveries.some(d => d.payload.run_record_id === rotRunId) && Date.now() < rotDeadline) {
    clockSec += 1;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  const deliveredRot = rotatedDeliveries.find(d => d.payload.run_record_id === rotRunId);
  assert.ok(deliveredRot, 'outbox item must be retained during missing key and delivered once previous key is configured');
  assert.equal(
    verifyWebhookSignature(Buffer.from(deliveredRot.body, 'utf8'), deliveredRot.signature, rotSecret, { nowSec: clockSec }),
    true,
  );
  const deliveredDedupeDeadline = Date.now() + 10_000;
  let deliveredDedupe: Record<string, unknown> | undefined;
  while (deliveredDedupe === undefined && Date.now() < deliveredDedupeDeadline) {
    const dedupeClient = await pool.connect();
    try {
      await dedupeClient.query('BEGIN');
      await dedupeClient.query("SELECT set_config('app.org_id', $1, true)", [orgRotate]);
      const found = await dedupeClient.query<{ metadata_json: Record<string, unknown> }>(
        "SELECT metadata_json FROM fl_dedupe_keys WHERE scope='_agent_cb_sent' AND dedupe_key LIKE $1",
        [`cb_rot:%:${rotRunId}:%`],
      );
      await dedupeClient.query('COMMIT');
      deliveredDedupe = found.rows[0]?.metadata_json;
    } finally {
      dedupeClient.release();
    }
    if (deliveredDedupe === undefined) await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert.equal(deliveredDedupe?.delivery_id, deliveredRot.deliveryId);
  assert.equal(deliveredDedupe?.payload_sha256, callbackPayloadSha256(JSON.parse(deliveredRot.body)));
  assert.equal(deliveredDedupe?.payload_sha256, callbackPayloadSha256(deliveredRot.payload));
  const auditClient = await pool.connect();
  try {
    await auditClient.query('BEGIN');
    await auditClient.query("SELECT set_config('app.org_id', $1, true)", [orgRotate]);
    const audited = await auditClient.query<{ resource_type: string; resource_id: string; metadata_json: Record<string, unknown> }>(
      "SELECT resource_type,resource_id,metadata_json FROM fl_audit_log WHERE action='agent_callback.delivered' AND resource_id=$1",
      [rotRunId],
    );
    await auditClient.query('COMMIT');
    assert.equal(audited.rows.length, 1);
    assert.equal(audited.rows[0]!.resource_type, 'run');
    assert.equal(audited.rows[0]!.metadata_json.delivery_id, deliveredRot.deliveryId);
    assert.equal(audited.rows[0]!.metadata_json.callback_id, 'cb_rot');
    assert.equal(audited.rows[0]!.metadata_json.event, JSON.parse(deliveredRot.body).event);
    assert.equal(audited.rows[0]!.metadata_json.payload_sha256, callbackPayloadSha256(deliveredRot.payload));
    assert.equal(typeof audited.rows[0]!.metadata_json.delivered_at, 'string');
  } finally {
    auditClient.release();
  }

  const longRunId = randomUUID();
  const longRunClient = await pool.connect();
  try {
    await longRunClient.query('BEGIN');
    await longRunClient.query("SELECT set_config('app.org_id', $1, true)", [orgRotate]);
    const flowMeta = await longRunClient.query<{ id: string; active_version_id: string; cb_ver: string }>(
      `SELECT f.id, f.active_version_id,
         (SELECT value_json->>'version' FROM fl_state_kv WHERE namespace='_agent_callbacks' AND key='cb_rot') AS cb_ver
       FROM fl_flows f WHERE f.slug='rotate-flow'`,
    );
    const fm = flowMeta.rows[0]!;
    const step1Id = randomUUID();
    const step2Id = randomUUID();
    const step3EarlierId = randomUUID();
    await longRunClient.query(
      `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,started_at)
       VALUES ($1,$2,$3,$4,$5,$6,'waiting_approval',$7,'{}'::jsonb,now() - interval '72 hours')`,
      [longRunId, orgRotate, fm.id, fm.active_version_id, `wf_long_${longRunId}`, `trun_long_${longRunId}`, `evt_long_${longRunId}`],
    );
    await longRunClient.query(
      `INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,started_at)
       VALUES ($1,$2,$3,'approve_1',1,'waiting_approval',now() - interval '25 hours'),
              ($4,$2,$3,'approve_2',1,'waiting_approval',now() + interval '10 milliseconds'),
              ($5,$2,$3,'approve_3_earlier',1,'waiting_approval',now())`,
      [step1Id, orgRotate, longRunId, step2Id, step3EarlierId],
    );
    await longRunClient.query(
      `INSERT INTO fl_dedupe_keys (org_id,scope,dedupe_key,metadata_json,created_at,expires_at)
       VALUES ($1,'_agent_cb_sent',$2,'{"callback_id":"cb_rot"}'::jsonb,now(),now() + interval '1 day')`,
      [orgRotate, `cb_rot:${fm.cb_ver}:${longRunId}:run.waiting_approval:s:${step1Id}`],
    );
    await longRunClient.query('COMMIT');
  } finally {
    longRunClient.release();
  }
  const approvalRecoverDeadline = Date.now() + 10_000;
  while (
    rotatedDeliveries.filter(d => d.payload.run_record_id === longRunId && d.event === 'run.waiting_approval').length < 2 &&
    Date.now() < approvalRecoverDeadline
  ) {
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.equal(
    rotatedDeliveries.filter(d => d.payload.run_record_id === longRunId && d.event === 'run.waiting_approval').length,
    2,
    'multi-day run with two concurrent waiting_approval branches must recover both regardless of timestamp order',
  );

  const expiredOutboxKey = `expired_outbox_${randomUUID().slice(0, 8)}`;
  const expiredRunId = randomUUID();
  const expiredDedupeKey = `cb_rot:exp:${expiredRunId}:run.completed`;
  const expiredClient = await pool.connect();
  try {
    await expiredClient.query('BEGIN');
    await expiredClient.query("SELECT set_config('app.org_id', $1, true)", [orgRotate]);
    const cbVerRes = await expiredClient.query<{ ver: string }>(
      "SELECT value_json->>'version' AS ver FROM fl_state_kv WHERE namespace='_agent_callbacks' AND key='cb_rot'",
    );
    await expiredClient.query(
      `INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at)
       VALUES ($1,'_agent_cb_outbox',$2,$3::jsonb,clock_timestamp() - interval '60 seconds')`,
      [
        orgRotate,
        expiredOutboxKey,
        JSON.stringify({
          callback_id: 'cb_rot',
          callback_version: cbVerRes.rows[0]!.ver,
          run_record_id: expiredRunId,
          event: 'run.completed',
          dedupe_key: expiredDedupeKey,
          delivery_id: `dlv_${expiredOutboxKey}`,
          attempts: 0,
          next_attempt_at: clockSec - 10,
          lease_until: 0,
          lease_owner: null,
          created_at_sec: clockSec - 90_000,
          payload_snapshot: {
            run_record_id: expiredRunId,
            run_id: `trun_exp_${expiredRunId}`,
            workflow_id: `wf_exp_${expiredRunId}`,
            flow_slug: 'rotate-flow',
            status: 'succeeded',
            error_summary: null,
            started_at: new Date((clockSec - 90_000) * 1000).toISOString(),
            finished_at: new Date((clockSec - 89_990) * 1000).toISOString(),
          },
        }),
      ],
    );
    await expiredClient.query('COMMIT');
  } finally {
    expiredClient.release();
  }
  const expDeadline = Date.now() + 10_000;
  let expiredPurged = false;
  while (Date.now() < expDeadline) {
    const checkExp = await pool.connect();
    try {
      await checkExp.query('BEGIN');
      await checkExp.query("SELECT set_config('app.org_id', $1, true)", [orgRotate]);
      const still = await checkExp.query("SELECT 1 FROM fl_state_kv WHERE namespace='_agent_cb_outbox' AND key=$1", [expiredOutboxKey]);
      const ded = await checkExp.query<{ metadata_json: Record<string, unknown> }>(
        "SELECT metadata_json FROM fl_dedupe_keys WHERE scope='_agent_cb_sent' AND dedupe_key=$1",
        [expiredDedupeKey],
      );
      await checkExp.query('COMMIT');
      if (still.rows.length === 0 && ded.rows[0]?.metadata_json?.expired === true) {
        expiredPurged = true;
        break;
      }
    } finally {
      checkExp.release();
    }
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert.equal(expiredPurged, true, 'expired outbox entries must be purged instead of delivered');
  assert.equal(
    rotatedDeliveries.some(d => d.payload.run_record_id === expiredRunId),
    false,
    'expired outbox entry must never be delivered',
  );

  const unicodeExpanded = `https://hooks.example.com/${'é'.repeat(90)}`;
  assert.ok(unicodeExpanded.length <= 512 && new URL(unicodeExpanded).toString().length > 512);
  assert.equal(parseAndValidateCallbackUrl(unicodeExpanded).ok, false);

  const blockedRunId = randomUUID();
  const blockedClient = await pool.connect();
  try {
    await blockedClient.query('BEGIN');
    await blockedClient.query("SELECT set_config('app.org_id', $1, true)", [orgRotate]);
    const flowMeta = await blockedClient.query<{ id: string; active_version_id: string }>(
      "SELECT id, active_version_id FROM fl_flows WHERE slug='rotate-flow'",
    );
    const blockedSecret = ['sk', 'live', '0123456789abcdef0123456789abcdef'].join('_');
    await blockedClient.query(
      `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,started_at,finished_at,error_summary)
       VALUES ($1,$2,$3,$4,$5,$6,'failed',$7,'{}'::jsonb,now() - interval '2 seconds',now(),$8)`,
      [
        blockedRunId,
        orgRotate,
        flowMeta.rows[0]!.id,
        flowMeta.rows[0]!.active_version_id,
        `wf_blocked_${blockedRunId}`,
        `trun_blocked_${blockedRunId}`,
        `evt_blocked_${blockedRunId}`,
        blockedSecret,
      ],
    );
    await blockedClient.query('COMMIT');
  } finally {
    blockedClient.release();
  }
  const blockedDeadline = Date.now() + 10_000;
  let blockedMarked = false;
  while (Date.now() < blockedDeadline) {
    const chk = await pool.connect();
    try {
      await chk.query('BEGIN');
      await chk.query("SELECT set_config('app.org_id', $1, true)", [orgRotate]);
      const ded = await chk.query<{ metadata_json: Record<string, unknown> }>(
        "SELECT metadata_json FROM fl_dedupe_keys WHERE scope='_agent_cb_sent' AND dedupe_key LIKE $1",
        [`cb_rot:%:${blockedRunId}:run.failed:%`],
      );
      await chk.query('COMMIT');
      if (ded.rows[0]?.metadata_json?.dropped === true && ded.rows[0]?.metadata_json?.reason === 'snapshot_blocked') {
        blockedMarked = true;
        break;
      }
    } finally {
      chk.release();
    }
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert.equal(blockedMarked, true, 'rejected callback snapshot must record dropped dedupe marker so sweeps do not starve');

  const noCbOrg = `org_ops_nocb_${randomUUID().slice(0, 8)}`;
  const noCbTok = `tok_ops_nocb_${randomUUID()}`;
  const noCbShutdown = new AbortController();
  t.after(() => noCbShutdown.abort());
  let formStartAttempts = 0;
  const formStartedWorkflowIds: string[] = [];
  const formStartedRunRecordIds: string[] = [];
  let formStartShouldFail = true;
  const noCbApp = createApp({
    pool,
    internalAuthSecret: internalSecret,
    nowSec: () => clockSec,
    ingressResolver: async () => null,
    callbackRetryBaseMs: 1_000,
    callbackSweepIntervalMs: 0,
    callbackAllowedOrgIds: new Set([noCbOrg]),
    shutdownSignal: noCbShutdown.signal,
    callbackDnsLookup: async () => dnsRecords,
    callbackSender: async () => {},
    authResolver: createStaticTokenAuthResolver({
      [noCbTok]: { orgId: noCbOrg, actorId: 'nocb-admin', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    workflowStarter: {
      async startWorkflow(req) {
        if (req.flowSlug === 'uncertain-form-flow') {
          formStartAttempts += 1;
          formStartedWorkflowIds.push(req.workflowId);
          if (req.runRecordId) formStartedRunRecordIds.push(req.runRecordId);
          if (formStartShouldFail) throw new Error('ambiguous_network_timeout');
        }
        return { workflowId: req.workflowId, runId: `trun_nocb_${randomUUID()}` };
      },
    },
  });
  const noCbRpc = async (name: string, args: Record<string, unknown>) =>
    (await (await noCbApp.request('/v1/mcp/agent', {
      method: 'POST',
      headers: { authorization: `Bearer ${noCbTok}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })).json()) as any;
  const noCbSaved = await noCbRpc('archway_flows_save_draft', {
    createOnly: true,
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'nocb-approval-flow',
      title: 'No Callback Approval Flow',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'done' }],
    },
  });
  await noCbRpc('archway_flows_publish', {
    slug: 'nocb-approval-flow',
    flowVersionId: noCbSaved.result.structuredContent.flowVersionId,
    confirm: true,
  });
  const noCbRun = await noCbRpc('archway_flows_trigger_run', { slug: 'nocb-approval-flow', mode: 'async' });
  const noCbRunId = noCbRun.result.structuredContent.runRecordId as string;
  const noCbStepPath = `/internal/runs/${noCbRunId}/steps`;
  const noCbStepBody = JSON.stringify({
    org_id: noCbOrg,
    run_id: noCbRunId,
    temporal_run_id: `trun_nc_${noCbRunId}`,
    node_id: 'done',
    attempt: 1,
    status: 'waiting_approval',
    run_status: 'waiting_approval',
  });
  const noCbStepSig = signInternalRequest('POST', noCbStepPath, Buffer.from(noCbStepBody), internalSecret, clockSec);
  assert.equal(
    (await noCbApp.request(noCbStepPath, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-archway-org-id': noCbOrg, 'x-archway-internal-signature': noCbStepSig },
      body: noCbStepBody,
    })).status,
    200,
  );
  const noCbCheck = await pool.connect();
  try {
    await noCbCheck.query('BEGIN');
    await noCbCheck.query("SELECT set_config('app.org_id', $1, true)", [noCbOrg]);
    const tsRows = await noCbCheck.query("SELECT COUNT(*)::integer AS cnt FROM fl_state_kv WHERE namespace='_agent_cb_approval_ts'");
    await noCbCheck.query('COMMIT');
    assert.equal(tsRows.rows[0]?.cnt, 0, 'orgs without registered callbacks must not accumulate approval timestamp rows');
  } finally {
    noCbCheck.release();
  }

  const formDef = await noCbRpc('archway_flows_save_draft', {
    createOnly: true,
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'uncertain-form-flow',
      title: 'Uncertain Form Flow',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: {
        id: 'start',
        type: 'form',
        title: 'Uncertain Form',
        fields: [{ name: 'email', label: 'Email', type: 'string', required: true }],
      },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'done' }],
    },
  });
  assert.equal(formDef.result.isError, false);
  await noCbRpc('archway_flows_publish', {
    slug: 'uncertain-form-flow',
    flowVersionId: formDef.result.structuredContent.flowVersionId,
    confirm: true,
  });
  const formTokRes = await noCbApp.request('/v1/flows/uncertain-form-flow/form-token', {
    method: 'POST',
    headers: { authorization: `Bearer ${noCbTok}`, 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(formTokRes.status, 201);
  const formToken = ((await formTokRes.json()) as { token: string }).token;
  const submitForm = (idempKey?: string, email = 'a@example.com') =>
    noCbApp.request(`/v1/ingress/forms/${formToken}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(idempKey ? { 'x-idempotency-key': idempKey } : {}),
      },
      body: JSON.stringify({ fields: { email } }),
    });
  assert.equal((await submitForm('idem_uncertain_reclaim_1')).status, 504);
  assert.equal((await submitForm('idem_uncertain_reclaim_1')).status, 504);
  assert.equal(formStartAttempts, 2);
  const duringLease = await submitForm('idem_uncertain_reclaim_1');
  assert.equal(duringLease.status, 503, 'retry during active uncertain_reclaim lease must return retryable 503 instead of 409');
  assert.equal(((await duringLease.json()) as { error: string }).error, 'delivery_in_progress');
  formStartShouldFail = false;
  clockSec += 65;
  const afterLease = await submitForm('idem_uncertain_reclaim_1');
  assert.equal(afterLease.status, 202, 'rolled-back replay guard must allow reclaim immediately once lease expires');
  assert.equal(formStartAttempts, 3);
  assert.equal(new Set(formStartedWorkflowIds.slice(0, 3)).size, 1, 'all x-idempotency-key retries must preserve workflowId');
  assert.equal(new Set(formStartedRunRecordIds.slice(0, 3)).size, 1, 'all x-idempotency-key retries must preserve runRecordId');

  formStartShouldFail = true;
  assert.equal((await submitForm(undefined, 'content-dedupe@example.com')).status, 504);
  assert.equal((await submitForm(undefined, 'content-dedupe@example.com')).status, 504);
  assert.equal((await submitForm(undefined, 'content-dedupe@example.com')).status, 503);
  formStartShouldFail = false;
  clockSec += 65;
  assert.equal((await submitForm(undefined, 'content-dedupe@example.com')).status, 202);
  assert.equal(formStartAttempts, 6);
  assert.equal(new Set(formStartedWorkflowIds.slice(3, 6)).size, 1, 'temporary content dedupe uncertain reclaim must preserve workflowId beyond 60s lease');
  assert.equal(new Set(formStartedRunRecordIds.slice(3, 6)).size, 1, 'temporary content dedupe uncertain reclaim must preserve runRecordId beyond 60s lease');

  const parallelBranchStepBody = JSON.stringify({
    org_id: noCbOrg,
    run_id: noCbRunId,
    temporal_run_id: `trun_nc_${noCbRunId}`,
    node_id: 'parallel_other',
    attempt: 1,
    status: 'running',
    run_status: 'running',
  });
  const parallelBranchSig = signInternalRequest('POST', noCbStepPath, Buffer.from(parallelBranchStepBody), internalSecret, clockSec);
  assert.equal(
    (await noCbApp.request(noCbStepPath, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-archway-org-id': noCbOrg, 'x-archway-internal-signature': parallelBranchSig },
      body: parallelBranchStepBody,
    })).status,
    200,
  );
  const opsParallel = await noCbRpc('archway_flows_ops_status', { flowSlug: 'nocb-approval-flow' });
  assert.equal(opsParallel.result.isError, false);
  assert.equal(
    opsParallel.result.structuredContent.pendingApprovalCount,
    1,
    'ops_status must still count pending approvals when a parallel branch reports running',
  );

  const lateReg = await noCbRpc('archway_flows_manage_callbacks', {
    op: 'register',
    id: 'cb_nocb_late',
    url: 'https://hooks.example.com/nocb-late?channel=ops',
    events: ['run.waiting_approval'],
    confirm: true,
  });
  assert.equal(lateReg.result.isError, false, 'late callback registration must succeed with deterministic DNS');
  const listedLate = await noCbRpc('archway_flows_manage_callbacks', { op: 'list' });
  assert.equal(listedLate.result.isError, false);
  assert.equal(
    listedLate.result.structuredContent.callbacks.find((c: { id: string }) => c.id === 'cb_nocb_late')?.url,
    'https://hooks.example.com/nocb-late',
    'callback listing must strip query string components',
  );
  const badQueryReg = await noCbRpc('archway_flows_manage_callbacks', {
    op: 'register',
    id: 'cb_nocb_secret',
    url: 'https://hooks.example.com/hook?api_key=abc123456',
    events: ['run.completed'],
    confirm: true,
  });
  assert.equal(badQueryReg.error?.code, -32602);
  assert.equal(badQueryReg.error?.message, 'callback_credentials_forbidden');
  const mintedCbSecret = lateReg.result.structuredContent.signingSecret as string;
  const kvStoreMinted = await noCbRpc('archway_flows_state_kv', {
    op: 'set',
    namespace: 'agent:secrets-check',
    key: 'leaked',
    value: { note: mintedCbSecret },
  });
  assert.equal(kvStoreMinted.error?.code, -32602, 'agent KV must reject minted flcb_ credentials');
  const kvStoreFormTok = await noCbRpc('archway_flows_state_kv', {
    op: 'set',
    namespace: 'agent:secrets-check',
    key: 'leaked_form',
    value: formToken,
  });
  assert.equal(kvStoreFormTok.error?.code, -32602, 'agent KV must reject minted flf_ trigger tokens');
  const pathSecretToken = ['sk', 'live', '0123456789abcdef0123456789abcdef'].join('_');
  assert.equal(parseAndValidateCallbackUrl(`https://hooks.example.com/hook/${pathSecretToken}`).ok, false);

  const retrySig = signInternalRequest('POST', noCbStepPath, Buffer.from(noCbStepBody), internalSecret, clockSec);
  assert.equal(
    (await noCbApp.request(noCbStepPath, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-archway-org-id': noCbOrg, 'x-archway-internal-signature': retrySig },
      body: noCbStepBody,
    })).status,
    200,
  );
  const retryCheck = await pool.connect();
  try {
    await retryCheck.query('BEGIN');
    await retryCheck.query("SELECT set_config('app.org_id', $1, true)", [noCbOrg]);
    const tsAfterRetry = await retryCheck.query("SELECT COUNT(*)::integer AS cnt FROM fl_state_kv WHERE namespace='_agent_cb_approval_ts'");
    await retryCheck.query('COMMIT');
    assert.equal(tsAfterRetry.rows[0]?.cnt, 0, 'retrying an already waiting_approval step must not create a fresh approval timestamp');
  } finally {
    retryCheck.release();
  }

  const evtFlow = await noCbRpc('archway_flows_save_draft', {
    createOnly: true,
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'evt-collision-flow',
      title: 'Event Collision Flow',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'connections_event', eventName: 'deal_won' },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'done' }],
    },
  });
  await noCbRpc('archway_flows_publish', {
    slug: 'evt-collision-flow',
    flowVersionId: evtFlow.result.structuredContent.flowVersionId,
    confirm: true,
  });
  const manualCollisionDef = await noCbRpc('archway_flows_save_draft', {
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'evt-collision-flow',
      title: 'Event Collision Manual',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'done' }],
    },
  });
  assert.equal(manualCollisionDef.result.isError, false);
  const collideKey = `agent_collide_${randomUUID().slice(0, 8)}`;
  const seedManual = await pool.connect();
  try {
    await seedManual.query('BEGIN');
    await seedManual.query("SELECT set_config('app.org_id', $1, true)", [noCbOrg]);
    const fl = await seedManual.query<{ id: string }>("SELECT id FROM fl_flows WHERE slug='evt-collision-flow'");
    await seedManual.query(
      `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,started_at)
       VALUES ($1,$2,$3,$4,$5,$6,'start_failed',$7,'{"manual":true}'::jsonb,now())`,
      [
        randomUUID(),
        noCbOrg,
        fl.rows[0]!.id,
        manualCollisionDef.result.structuredContent.flowVersionId,
        `${noCbOrg}:evt-collision-flow:${collideKey}`,
        `pending:${randomUUID()}`,
        collideKey,
      ],
    );
    await seedManual.query('COMMIT');
  } finally {
    seedManual.release();
  }
  const emitCollide = await noCbRpc('archway_flows_emit_event', {
    eventName: 'deal_won',
    eventId: collideKey,
    payload: { amount: 500 },
    confirm: true,
  });
  assert.equal(emitCollide.result.isError, true);
  assert.equal(emitCollide.result.structuredContent.error, 'conflicting_event_identity');

  let replayFailUncertain = true;
  const replayGuardOrg = `org_ops_rep_${randomUUID().slice(0, 8)}`;
  const replayGuardTok = `tok_ops_rep_${randomUUID()}`;
  const replayGuardShutdown = new AbortController();
  t.after(() => replayGuardShutdown.abort());
  const replayGuardApp = createApp({
    pool,
    internalAuthSecret: internalSecret,
    nowSec: () => clockSec,
    ingressResolver: async () => null,
    callbackRetryBaseMs: 1_000,
    callbackSweepIntervalMs: 0,
    callbackAllowedOrgIds: new Set([replayGuardOrg]),
    shutdownSignal: replayGuardShutdown.signal,
    authResolver: createStaticTokenAuthResolver({
      [replayGuardTok]: { orgId: replayGuardOrg, actorId: 'rep-admin', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    workflowStarter: {
      async startWorkflow(req) {
        if (req.replay && replayFailUncertain) {
          throw new Error('ambiguous_replay_timeout');
        }
        return { workflowId: req.workflowId, runId: `trun_rep_${randomUUID()}` };
      },
    },
  });
  const repRpc = async (name: string, args: Record<string, unknown>) =>
    (await (await replayGuardApp.request('/v1/mcp/agent', {
      method: 'POST',
      headers: { authorization: `Bearer ${replayGuardTok}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })).json()) as any;
  const repSaved = await repRpc('archway_flows_save_draft', {
    createOnly: true,
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'replay-uncertain-flow',
      title: 'Replay Uncertain Flow',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'done' }],
    },
  });
  await repRpc('archway_flows_publish', {
    slug: 'replay-uncertain-flow',
    flowVersionId: repSaved.result.structuredContent.flowVersionId,
    confirm: true,
  });
  const repBaseRun = await repRpc('archway_flows_trigger_run', { slug: 'replay-uncertain-flow', mode: 'async' });
  const repBaseRunId = repBaseRun.result.structuredContent.runRecordId as string;
  const rep1 = await repRpc('archway_flows_replay_run', {
    runId: repBaseRunId,
    fromNodeId: 'done',
    idempotencyKey: 'rep_uncertain_k1',
    confirm: true,
  });
  assert.equal(rep1.result.isError, true);
  assert.equal(rep1.result.structuredContent.error, 'workflow_start_uncertain');
  const rep2 = await repRpc('archway_flows_replay_run', {
    runId: repBaseRunId,
    fromNodeId: 'done',
    idempotencyKey: 'rep_uncertain_k1',
    confirm: true,
  });
  assert.equal(rep2.result.isError, true);
  assert.equal(rep2.result.structuredContent.error, 'workflow_start_uncertain');
  const repDuringLease = await repRpc('archway_flows_replay_run', {
    runId: repBaseRunId,
    fromNodeId: 'done',
    idempotencyKey: 'rep_uncertain_k1',
    confirm: true,
  });
  assert.equal(repDuringLease.result.isError, true, 'retry during active uncertain_reclaim lease must NOT return deduplicated success');
  assert.equal(repDuringLease.result.structuredContent.error, 'workflow_start_uncertain');
  replayFailUncertain = false;
  clockSec += 65;
  const repAfterLease = await repRpc('archway_flows_replay_run', {
    runId: repBaseRunId,
    fromNodeId: 'done',
    idempotencyKey: 'rep_uncertain_k1',
    confirm: true,
  });
  assert.equal(repAfterLease.result.isError, false);
  const repDedup = await repRpc('archway_flows_replay_run', {
    runId: repBaseRunId,
    fromNodeId: 'done',
    idempotencyKey: 'rep_uncertain_k1',
    confirm: true,
  });
  assert.equal(repDedup.result.isError, false);
  assert.equal(repDedup.result.structuredContent.deduplicated, true);
  replayGuardShutdown.abort();

  const r20Org = `org_ops_r20_${randomUUID().slice(0, 8)}`;
  const r20Tok = `tok_ops_r20_${randomUUID()}`;
  const r20Shutdown = new AbortController();
  t.after(() => r20Shutdown.abort());
  const r20Deliveries: Array<{ event: string; payload: any }> = [];
  const r20CapturedStarts: StartWorkflowRequest[] = [];
  let r20TriggerUncertain = false;
  let r20ClockSec = baseClockSec;
  const r20App = createApp({
    pool,
    internalAuthSecret: internalSecret,
    nowSec: () => r20ClockSec,
    ingressResolver: async () => null,
    callbackRetryBaseMs: 25,
    callbackSweepIntervalMs: 0,
    callbackAllowedOrgIds: new Set([r20Org]),
    callbackDnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    callbackSender: async delivery => {
      r20Deliveries.push({ event: delivery.event, payload: delivery.payload });
    },
    shutdownSignal: r20Shutdown.signal,
    authResolver: createStaticTokenAuthResolver({
      [r20Tok]: { orgId: r20Org, actorId: 'r20-admin', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    workflowStarter: {
      async startWorkflow(req) {
        r20CapturedStarts.push(req);
        if (r20TriggerUncertain) {
          throw new Error('ambiguous_trigger_timeout');
        }
        return { workflowId: req.workflowId, runId: `trun_r20_${randomUUID()}` };
      },
    },
  });
  const r20Rpc = async (name: string, args: Record<string, unknown>) =>
    (await (await r20App.request('/v1/mcp/agent', {
      method: 'POST',
      headers: { authorization: `Bearer ${r20Tok}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })).json()) as any;
  const r20Internal = async (path: string, body: unknown) => {
    const raw = JSON.stringify(body);
    const sig = signInternalRequest('POST', path, Buffer.from(raw), internalSecret, r20ClockSec);
    return r20App.request(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-archway-internal-signature': sig,
        'x-archway-org-id': r20Org,
      },
      body: raw,
    });
  };
  const r20Saved = await r20Rpc('archway_flows_save_draft', {
    createOnly: true,
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'r20-chain-flow',
      title: 'R20 Chain Flow',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        { id: 's1', type: 'noop' },
        { id: 's2', type: 'noop' },
        { id: 's3', type: 'noop' },
      ],
      edges: [
        { from: 'start', port: 'out', to: 's1' },
        { from: 's1', port: 'out', to: 's2' },
        { from: 's2', port: 'out', to: 's3' },
      ],
    },
  });
  const r20VerId = r20Saved.result.structuredContent.flowVersionId as string;
  await r20Rpc('archway_flows_publish', { slug: 'r20-chain-flow', flowVersionId: r20VerId, confirm: true });
  const r20PollSaved = await r20Rpc('archway_flows_save_draft', {
    createOnly: true,
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'r20-poll-flow',
      title: 'R20 Poll Flow',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'done' }],
    },
  });
  assert.equal(r20PollSaved.result?.isError, false, JSON.stringify(r20PollSaved));
  const r20PollPub = await r20Rpc('archway_flows_publish', {
    slug: 'r20-poll-flow',
    flowVersionId: r20PollSaved.result.structuredContent.flowVersionId,
    confirm: true,
  });
  assert.equal(r20PollPub.result?.isError, false, JSON.stringify(r20PollPub));

  const r20Cb1 = await r20Rpc('archway_flows_manage_callbacks', {
    op: 'register',
    id: 'cb_r20_failed',
    url: 'https://r20.example.com/failed',
    events: ['run.failed'],
    confirm: true,
  });
  assert.equal(r20Cb1.result?.isError, false, JSON.stringify(r20Cb1));
  const r20QuotaRes = await r20App.request('/v1/quotas', {
    method: 'PUT',
    headers: { authorization: `Bearer ${r20Tok}`, 'content-type': 'application/json' },
    body: JSON.stringify({ max_concurrent_runs: 1 }),
  });
  assert.equal(r20QuotaRes.status, 200);

  const staleSingleId = randomUUID();
  const staleBatchId = randomUUID();
  const r20Client = await pool.connect();
  let r20ChainFlowId = '';
  try {
    await r20Client.query('BEGIN');
    await r20Client.query("SELECT set_config('app.org_id', $1, true)", [r20Org]);
    const flRow = await r20Client.query<{ id: string }>("SELECT id FROM fl_flows WHERE slug='r20-chain-flow'");
    r20ChainFlowId = flRow.rows[0]!.id;
    await r20Client.query(
      `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,started_at,lease_expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,'{}'::jsonb,to_timestamp($8::double precision),to_timestamp($9::double precision))`,
      [staleSingleId, r20Org, r20ChainFlowId, r20VerId, `${r20Org}:r20-chain-flow:stale-single`, `pending:${staleSingleId}`, 'stale-single', r20ClockSec - 600, r20ClockSec - 300],
    );
    await r20Client.query('COMMIT');
  } finally {
    r20Client.release();
  }
  const r20TriggerAfterStale = await r20Rpc('archway_flows_trigger_run', { slug: 'r20-chain-flow', mode: 'async' });
  assert.equal(r20TriggerAfterStale.result.isError, false);
  const r20SingleStartMs = Date.now();
  while (
    !r20Deliveries.some(d => d.event === 'run.failed' && d.payload.run_record_id === staleSingleId) &&
    Date.now() - r20SingleStartMs < 15_000
  ) {
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(
    r20Deliveries.some(d => d.event === 'run.failed' && d.payload.run_record_id === staleSingleId),
    true,
    'fl_consume_run_quota reaping stale pending run must enqueue and deliver run.failed callback',
  );

  const r20ActiveRunId = r20TriggerAfterStale.result.structuredContent.runRecordId as string;
  const r20Client2 = await pool.connect();
  try {
    await r20Client2.query('BEGIN');
    await r20Client2.query("SELECT set_config('app.org_id', $1, true)", [r20Org]);
    await r20Client2.query("UPDATE fl_runs SET status='succeeded', finished_at=now() WHERE id=$1", [r20ActiveRunId]);
    await r20Client2.query(
      `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,started_at,lease_expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,'{}'::jsonb,to_timestamp($8::double precision),to_timestamp($9::double precision))`,
      [staleBatchId, r20Org, r20ChainFlowId, r20VerId, `${r20Org}:r20-chain-flow:stale-batch`, `pending:${staleBatchId}`, 'stale-batch', r20ClockSec - 600, r20ClockSec - 300],
    );
    await r20Client2.query('COMMIT');
  } finally {
    r20Client2.release();
  }
  const pollDispatchRes = await r20App.request('/v1/triggers/poll/r20-poll-flow', {
    method: 'POST',
    headers: { authorization: `Bearer ${r20Tok}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      items: [{ key: 'ord_r20_1', payload: { id: 'ord_r20_1' } }],
      nextCursor: 'cursor_r20_1',
    }),
  });
  assert.equal(pollDispatchRes.status, 202);
  const r20BatchStartMs = Date.now();
  while (
    !r20Deliveries.some(d => d.event === 'run.failed' && d.payload.run_record_id === staleBatchId) &&
    Date.now() - r20BatchStartMs < 15_000
  ) {
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(
    r20Deliveries.some(d => d.event === 'run.failed' && d.payload.run_record_id === staleBatchId),
    true,
    'consumeRunQuotaBatch reaping stale pending run must enqueue and deliver run.failed callback',
  );

  const r20QuotaRaise = await r20App.request('/v1/quotas', {
    method: 'PUT',
    headers: { authorization: `Bearer ${r20Tok}`, 'content-type': 'application/json' },
    body: JSON.stringify({ max_concurrent_runs: 20 }),
  });
  assert.equal(r20QuotaRaise.status, 200);

  const histAncId = randomUUID();
  const histChildId = randomUUID();
  const r20Client3 = await pool.connect();
  try {
    await r20Client3.query('BEGIN');
    await r20Client3.query("SELECT set_config('app.org_id', $1, true)", [r20Org]);
    await r20Client3.query(
      `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,started_at,finished_at)
       VALUES ($1,$2,$3,$4,$5,$6,'succeeded','hist-1','{"order":"A1"}'::jsonb,now() - interval '2 minutes',now() - interval '1 minute')`,
      [histAncId, r20Org, r20ChainFlowId, r20VerId, `${r20Org}:r20-chain-flow:hist-1`, `trun_hist_1`],
    );
    await r20Client3.query(
      `INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,output_json,started_at,finished_at)
       VALUES ($1,$2,$3,'s1',1,'succeeded','{"v":"from_ancestor"}'::jsonb,now() - interval '90 seconds',now() - interval '85 seconds'),
              ($4,$2,$3,'s2',1,'succeeded','{"v":"old_s2"}'::jsonb,now() - interval '84 seconds',now() - interval '80 seconds')`,
      [randomUUID(), r20Org, histAncId, randomUUID()],
    );
    await r20Client3.query(
      `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,started_at,finished_at)
       VALUES ($1,$2,$3,$4,$5,$6,'failed','hist-1',$7::jsonb,now() - interval '1 minute',now())`,
      [
        histChildId,
        r20Org,
        r20ChainFlowId,
        r20VerId,
        `${r20Org}:r20-chain-flow:hist-2`,
        'trun_hist_2',
        JSON.stringify({ order: 'A1', _replayAudit: { sourceRunId: histAncId, fromNodeId: 's2' } }),
      ],
    );
    await r20Client3.query(
      `INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,output_json,started_at,finished_at)
       VALUES ($1,$2,$3,'s2',1,'succeeded','{"v":"from_child"}'::jsonb,now(),now())`,
      [randomUUID(), r20Org, histChildId],
    );
    await r20Client3.query(
      `INSERT INTO fl_audit_log (id,org_id,actor_id,actor_role,action,resource_type,resource_id,summary,metadata_json)
       VALUES ($1,$2,'r20-admin','admin','run.replayed','run',$3,'Historical replay',$4::jsonb)`,
      [randomUUID(), r20Org, histChildId, JSON.stringify({ source_run_id: histAncId, from_node_id: 's2' })],
    );
    await r20Client3.query('COMMIT');
  } finally {
    r20Client3.release();
  }
  const histReplay = await r20Rpc('archway_flows_replay_run', {
    runId: histChildId,
    fromNodeId: 's3',
    confirm: true,
  });
  assert.equal(histReplay.result.isError, false);
  const histStart = r20CapturedStarts.find(s => s.runRecordId === histReplay.result.structuredContent.runRecordId);
  assert.ok(histStart?.replay);
  assert.deepEqual(histStart.replay.seededSteps, {
    s1: { output: { v: 'from_ancestor' } },
    s2: { output: { v: 'from_child' } },
  });

  const spoofedRun = await r20Rpc('archway_flows_trigger_run', {
    slug: 'r20-chain-flow',
    mode: 'async',
    payload: { _replayAudit: { sourceRunId: histAncId, fromNodeId: 's2' } },
  });
  assert.equal(spoofedRun.result.isError, false);
  const spoofedReplay = await r20Rpc('archway_flows_replay_run', {
    runId: spoofedRun.result.structuredContent.runRecordId,
    fromNodeId: 's3',
    confirm: true,
  });
  assert.equal(spoofedReplay.result.isError, false);
  const spoofedStart = r20CapturedStarts.find(s => s.runRecordId === spoofedReplay.result.structuredContent.runRecordId);
  assert.deepEqual(spoofedStart?.replay?.seededSteps, {}, 'spoofed _replayAudit in manual trigger payload must not inherit ancestor outputs');

  const runLevelApprovalRun = await r20Rpc('archway_flows_trigger_run', { slug: 'r20-chain-flow', mode: 'async' });
  const runLevelApprovalRunId = runLevelApprovalRun.result.structuredContent.runRecordId as string;
  await new Promise(r => setTimeout(r, 30));
  const r20Cb2 = await r20Rpc('archway_flows_manage_callbacks', {
    op: 'register',
    id: 'cb_r20_approval',
    url: 'https://r20.example.com/approval',
    events: ['run.waiting_approval'],
    confirm: true,
  });
  assert.equal(r20Cb2.result?.isError, false, JSON.stringify(r20Cb2));
  const stepRunLevelRes = await r20Internal(`/internal/runs/${runLevelApprovalRunId}/steps`, {
    org_id: r20Org,
    run_id: runLevelApprovalRunId,
    temporal_run_id: `trun_step_${runLevelApprovalRunId}`,
    node_id: 's1',
    attempt: 1,
    status: 'running',
    run_status: 'waiting_approval',
  });
  assert.equal(stepRunLevelRes.status, 200);
  const r20ApprovalStartMs = Date.now();
  while (
    !r20Deliveries.some(d => d.event === 'run.waiting_approval' && d.payload.run_record_id === runLevelApprovalRunId) &&
    Date.now() - r20ApprovalStartMs < 15_000
  ) {
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(
    r20Deliveries.some(d => d.event === 'run.waiting_approval' && d.payload.run_record_id === runLevelApprovalRunId),
    true,
    'run-level waiting_approval transition must stamp approval timestamp so callbacks registered after run start receive it',
  );
  const stepResumeRes = await r20Internal(`/internal/runs/${runLevelApprovalRunId}/steps`, {
    org_id: r20Org,
    run_id: runLevelApprovalRunId,
    temporal_run_id: `trun_step_${runLevelApprovalRunId}`,
    node_id: 's1',
    attempt: 1,
    status: 'running',
    run_status: 'running',
  });
  assert.equal(stepResumeRes.status, 200);
  const stepRunLevelSecondRes = await r20Internal(`/internal/runs/${runLevelApprovalRunId}/steps`, {
    org_id: r20Org,
    run_id: runLevelApprovalRunId,
    temporal_run_id: `trun_step_${runLevelApprovalRunId}`,
    node_id: 's2',
    attempt: 1,
    status: 'running',
    run_status: 'waiting_approval',
  });
  assert.equal(stepRunLevelSecondRes.status, 200);
  const r20Approval2StartMs = Date.now();
  while (
    r20Deliveries.filter(d => d.event === 'run.waiting_approval' && d.payload.run_record_id === runLevelApprovalRunId).length < 2 &&
    Date.now() - r20Approval2StartMs < 15_000
  ) {
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(
    r20Deliveries.filter(d => d.event === 'run.waiting_approval' && d.payload.run_record_id === runLevelApprovalRunId).length,
    2,
    'second run-level waiting_approval after resuming must emit a distinct callback delivery',
  );

  const stepReentryRun = await r20Rpc('archway_flows_trigger_run', { slug: 'r20-chain-flow', mode: 'async' });
  const stepReentryRunId = stepReentryRun.result.structuredContent.runRecordId as string;
  assert.equal((await r20Internal(`/internal/runs/${stepReentryRunId}/steps`, {
    org_id: r20Org, run_id: stepReentryRunId, temporal_run_id: `trun_re_${stepReentryRunId}`,
    node_id: 's1', attempt: 1, status: 'waiting_approval', run_status: 'waiting_approval',
  })).status, 200);
  const r20Step1WaitStart = Date.now();
  while (
    r20Deliveries.filter(d => d.event === 'run.waiting_approval' && d.payload.run_record_id === stepReentryRunId).length < 1 &&
    Date.now() - r20Step1WaitStart < 15_000
  ) {
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal((await r20Internal(`/internal/runs/${stepReentryRunId}/steps`, {
    org_id: r20Org, run_id: stepReentryRunId, temporal_run_id: `trun_re_${stepReentryRunId}`,
    node_id: 's1', attempt: 1, status: 'running', run_status: 'running',
  })).status, 200);
  assert.equal((await r20Internal(`/internal/runs/${stepReentryRunId}/steps`, {
    org_id: r20Org, run_id: stepReentryRunId, temporal_run_id: `trun_re_${stepReentryRunId}`,
    node_id: 's1', attempt: 1, status: 'waiting_approval', run_status: 'waiting_approval',
  })).status, 200);
  const r20Step2WaitStart = Date.now();
  while (
    r20Deliveries.filter(d => d.event === 'run.waiting_approval' && d.payload.run_record_id === stepReentryRunId).length < 2 &&
    Date.now() - r20Step2WaitStart < 15_000
  ) {
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(
    r20Deliveries.filter(d => d.event === 'run.waiting_approval' && d.payload.run_record_id === stepReentryRunId).length,
    2,
    'step waiting_approval -> running -> waiting_approval re-entry must emit a second callback delivery',
  );

  const parallelSaved = await r20Rpc('archway_flows_save_draft', {
    createOnly: true,
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'r20-parallel-flow',
      title: 'R20 Parallel Flow',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        { id: 'prep', type: 'noop' },
        { id: 'fan', type: 'parallel', branches: ['a', 'b'] },
        { id: 'a', type: 'noop' },
        { id: 'b', type: 'noop' },
        { id: 'join', type: 'merge', mode: 'wait_all_reachable' },
        { id: 'final', type: 'noop' },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'prep' },
        { from: 'prep', port: 'out', to: 'fan' },
        { from: 'fan', port: 'a', to: 'a' },
        { from: 'fan', port: 'b', to: 'b' },
        { from: 'a', port: 'out', to: 'join' },
        { from: 'b', port: 'out', to: 'join' },
        { from: 'join', port: 'out', to: 'final' },
      ],
    },
  });
  assert.equal(parallelSaved.result?.isError, false, JSON.stringify(parallelSaved));
  const parallelVerId = parallelSaved.result.structuredContent.flowVersionId as string;
  assert.equal((await r20Rpc('archway_flows_publish', { slug: 'r20-parallel-flow', flowVersionId: parallelVerId, confirm: true })).result?.isError, false);
  const parAncId = randomUUID();
  const parChildId = randomUUID();
  const r20Client4 = await pool.connect();
  try {
    await r20Client4.query('BEGIN');
    await r20Client4.query("SELECT set_config('app.org_id', $1, true)", [r20Org]);
    const pfRow = await r20Client4.query<{ id: string }>("SELECT id FROM fl_flows WHERE slug='r20-parallel-flow'");
    const parFlowId = pfRow.rows[0]!.id;
    await r20Client4.query(
      `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,started_at,finished_at)
       VALUES ($1,$2,$3,$4,$5,'trun_par_1','succeeded','par-1','{}'::jsonb,now() - interval '2 minutes',now() - interval '1 minute')`,
      [parAncId, r20Org, parFlowId, parallelVerId, `${r20Org}:r20-parallel-flow:par-1`],
    );
    await r20Client4.query(
      `INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,output_json,started_at,finished_at)
       VALUES ($1,$2,$3,'prep',1,'succeeded','{"v":"prep_anc"}'::jsonb,now() - interval '90 seconds',now() - interval '85 seconds'),
              ($4,$2,$3,'b',1,'succeeded','{"v":"stale_sibling_b"}'::jsonb,now() - interval '84 seconds',now() - interval '80 seconds')`,
      [randomUUID(), r20Org, parAncId, randomUUID()],
    );
    await r20Client4.query(
      `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,started_at,finished_at)
       VALUES ($1,$2,$3,$4,$5,'trun_par_2','failed','par-1','{}'::jsonb,now() - interval '1 minute',now())`,
      [parChildId, r20Org, parFlowId, parallelVerId, `${r20Org}:r20-parallel-flow:par-2`],
    );
    await r20Client4.query(
      `INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,output_json,started_at,finished_at)
       VALUES ($1,$2,$3,'a',1,'succeeded','{"v":"child_a"}'::jsonb,now(),now()),
              ($4,$2,$3,'join',1,'succeeded','{"v":"child_join"}'::jsonb,now(),now())`,
      [randomUUID(), r20Org, parChildId, randomUUID()],
    );
    await r20Client4.query(
      `INSERT INTO fl_audit_log (id,org_id,actor_id,actor_role,action,resource_type,resource_id,summary,metadata_json)
       VALUES ($1,$2,'r20-admin','admin','run.replayed','run',$3,'Historical parallel replay',$4::jsonb)`,
      [randomUUID(), r20Org, parChildId, JSON.stringify({ source_run_id: parAncId, from_node_id: 'a' })],
    );
    await r20Client4.query('COMMIT');
  } finally {
    r20Client4.release();
  }
  const parReplay = await r20Rpc('archway_flows_replay_run', { runId: parChildId, fromNodeId: 'final', confirm: true });
  assert.equal(parReplay.result.isError, false);
  const parStart = r20CapturedStarts.find(s => s.runRecordId === parReplay.result.structuredContent.runRecordId);
  assert.deepEqual(
    parStart?.replay?.seededSteps,
    {
      prep: { output: { v: 'prep_anc' } },
      a: { output: { v: 'child_a' } },
      join: { output: { v: 'child_join' } },
    },
    'historical replay must not inherit stale sibling branch outputs not upstream of the earlier replay point',
  );

  r20TriggerUncertain = true;
  const trigUncertain1 = await r20Rpc('archway_flows_trigger_run', {
    slug: 'r20-chain-flow',
    mode: 'async',
    payload: { orderId: 'orig_pinned_1' },
    idempotencyKey: 'r20_pending_dup_1',
  });
  assert.equal(trigUncertain1.result.isError, true);
  assert.equal(trigUncertain1.result.structuredContent.error, 'workflow_start_uncertain');
  const trigUncertain2 = await r20Rpc('archway_flows_trigger_run', {
    slug: 'r20-chain-flow',
    mode: 'async',
    payload: { orderId: 'tampered_retry' },
    idempotencyKey: 'r20_pending_dup_1',
  });
  assert.equal(trigUncertain2.result.isError, true);
  assert.equal(trigUncertain2.result.structuredContent.error, 'workflow_start_uncertain');
  r20TriggerUncertain = false;
  r20ClockSec += 65;
  const trigReclaimed = await r20Rpc('archway_flows_trigger_run', {
    slug: 'r20-chain-flow',
    mode: 'async',
    payload: { orderId: 'tampered_after_lease' },
    idempotencyKey: 'r20_pending_dup_1',
  });
  assert.equal(trigReclaimed.result.isError, false, 'expired uncertain trigger_run must reclaim and recover');
  const reclaimedStart = r20CapturedStarts.at(-1);
  assert.equal((reclaimedStart?.event as Record<string, unknown> | undefined)?.orderId, 'orig_pinned_1', 'reclaimed trigger_run must preserve original pinned payload');

  const cutoffReplay1 = await r20Rpc('archway_flows_replay_run', {
    runId: histAncId,
    fromNodeId: 's2',
    confirm: true,
  });
  assert.equal(cutoffReplay1.result.isError, false);
  const cutoffChildId = cutoffReplay1.result.structuredContent.runRecordId as string;
  const r29CutoffClient = await pool.connect();
  try {
    await r29CutoffClient.query('BEGIN');
    await r29CutoffClient.query("SELECT set_config('app.org_id', $1, true)", [r20Org]);
    const auditCutoffRes = await r29CutoffClient.query<{ cutoff_iso: string | null }>(
      "SELECT metadata_json->>'snapshot_cutoff_iso' AS cutoff_iso FROM fl_audit_log WHERE action='run.replayed' AND resource_id=$1",
      [cutoffChildId],
    );
    const cutoffIso = auditCutoffRes.rows[0]?.cutoff_iso;
    assert.ok(typeof cutoffIso === 'string' && cutoffIso.includes('.'), 'run.replayed audit must capture microsecond snapshot_cutoff_iso');
    await r29CutoffClient.query(
      `INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,output_json,started_at,finished_at)
       VALUES ($1,$2,$3,'s1',2,'succeeded','{"v":"late_same_second_mutation"}'::jsonb,$4::timestamptz + interval '10 milliseconds',$4::timestamptz + interval '15 milliseconds')`,
      [randomUUID(), r20Org, histAncId, cutoffIso],
    );
    await r29CutoffClient.query(
      `INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,output_json,started_at,finished_at)
       VALUES ($1,$2,$3,'s2',1,'succeeded','{"v":"cutoff_child_s2"}'::jsonb,now(),now())`,
      [randomUUID(), r20Org, cutoffChildId],
    );
    await r29CutoffClient.query(
      "DELETE FROM fl_state_kv WHERE namespace='_replay_seeds' AND key=$1",
      [cutoffChildId],
    );
    await r29CutoffClient.query('COMMIT');
  } finally {
    r29CutoffClient.release();
  }
  const cutoffReplay2 = await r20Rpc('archway_flows_replay_run', {
    runId: cutoffChildId,
    fromNodeId: 's3',
    confirm: true,
  });
  assert.equal(cutoffReplay2.result.isError, false);
  const cutoffStart = r20CapturedStarts.find(s => s.runRecordId === cutoffReplay2.result.structuredContent.runRecordId);
  assert.deepEqual(
    cutoffStart?.replay?.seededSteps,
    {
      s1: { output: { v: 'from_ancestor' } },
      s2: { output: { v: 'cutoff_child_s2' } },
    },
    'microsecond snapshot_cutoff_iso must exclude same-second post-replay ancestor mutations',
  );

  let failOutboxInsertOnce = false;
  const r29FaultPool = new Proxy(pool, {
    get(target, prop, receiver) {
      if (prop === 'connect') {
        return async () => {
          const rawClient = await target.connect();
          return new Proxy(rawClient, {
            get(cTarget, cProp, cReceiver) {
              if (cProp === 'query') {
                return (...args: unknown[]) => {
                  const sql = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string } | undefined)?.text ?? '';
                  const params = Array.isArray(args[1]) ? args[1] : undefined;
                  if (failOutboxInsertOnce && sql.includes('INSERT INTO fl_state_kv') && params?.[1] === '_agent_cb_outbox') {
                    failOutboxInsertOnce = false;
                    return (cTarget.query as (...a: unknown[]) => unknown)('SELECT 1/0');
                  }
                  return (cTarget.query as (...a: unknown[]) => unknown)(...args);
                };
              }
              const val = Reflect.get(cTarget, cProp, cReceiver);
              return typeof val === 'function' ? val.bind(cTarget) : val;
            },
          });
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  const r29FbOrg = `org_ops_r29fb_${randomUUID().slice(0, 8)}`;
  const r29FbTok = `tok_ops_r29fb_${randomUUID()}`;
  const r29FbShutdown = new AbortController();
  t.after(() => r29FbShutdown.abort());
  const r29FbDeliveries: Array<{ event: string; payload: any }> = [];
  const r29FbApp = createApp({
    pool: r29FaultPool,
    internalAuthSecret: internalSecret,
    ingressResolver: async () => null,
    callbackRetryBaseMs: 25,
    callbackSweepIntervalMs: 50,
    callbackAllowedOrgIds: new Set([r29FbOrg]),
    callbackDnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    callbackSender: async delivery => {
      r29FbDeliveries.push({ event: delivery.event, payload: delivery.payload });
    },
    shutdownSignal: r29FbShutdown.signal,
    authResolver: createStaticTokenAuthResolver({
      [r29FbTok]: { orgId: r29FbOrg, actorId: 'r29-admin', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    workflowStarter: {
      async startWorkflow(req) {
        return { workflowId: req.workflowId, runId: `trun_r29_${randomUUID()}` };
      },
      async startSyncWebhook() {
        return { status: 200, headers: {}, body: { ok: true }, output: { ok: true }, runId: `trun_r31_sync_${randomUUID()}`, runStatus: 'waiting_approval' };
      },
    },
  });
  const r29FbRpc = async (name: string, args: Record<string, unknown>) =>
    (await (await r29FbApp.request('/v1/mcp/agent', {
      method: 'POST',
      headers: { authorization: `Bearer ${r29FbTok}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })).json()) as any;
  const r29FbSaved = await r29FbRpc('archway_flows_save_draft', {
    createOnly: true,
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'r29-fb-flow',
      title: 'R29 Fallback Flow',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [{ id: 's1', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 's1' }],
    },
  });
  await r29FbRpc('archway_flows_publish', {
    slug: 'r29-fb-flow',
    flowVersionId: r29FbSaved.result.structuredContent.flowVersionId,
    confirm: true,
  });
  await r29FbRpc('archway_flows_manage_callbacks', {
    op: 'register',
    id: 'cb_r29_fb',
    url: 'https://r29.example.com/fb',
    events: ['run.waiting_approval'],
    confirm: true,
  });
  const r29FbRun = await r29FbRpc('archway_flows_trigger_run', { slug: 'r29-fb-flow', mode: 'async' });
  const r29FbRunId = r29FbRun.result.structuredContent.runRecordId as string;
  const r29FbInternal = async (path: string, body: unknown) => {
    const raw = JSON.stringify(body);
    const sig = signInternalRequest('POST', path, Buffer.from(raw), internalSecret, Math.floor(Date.now() / 1000));
    return r29FbApp.request(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-archway-internal-signature': sig,
        'x-archway-org-id': r29FbOrg,
      },
      body: raw,
    });
  };
  failOutboxInsertOnce = true;
  const r29StepWait = await r29FbInternal(`/internal/runs/${r29FbRunId}/steps`, {
    org_id: r29FbOrg,
    run_id: r29FbRunId,
    temporal_run_id: `trun_fb_${r29FbRunId}`,
    node_id: 's1',
    attempt: 1,
    status: 'waiting_approval',
    run_status: 'waiting_approval',
  });
  assert.equal(r29StepWait.status, 200, 'callback outbox SQL failure must not roll back step persistence');
  assert.equal(failOutboxInsertOnce, false, 'simulated outbox failure must have triggered');
  const r29StepResume = await r29FbInternal(`/internal/runs/${r29FbRunId}/steps`, {
    org_id: r29FbOrg,
    run_id: r29FbRunId,
    temporal_run_id: `trun_fb_${r29FbRunId}`,
    node_id: 's1',
    attempt: 1,
    status: 'running',
    run_status: 'running',
  });
  assert.equal(r29StepResume.status, 200);
  const r29FbStartMs = Date.now();
  while (
    !r29FbDeliveries.some(d => d.event === 'run.waiting_approval' && d.payload.run_record_id === r29FbRunId) &&
    Date.now() - r29FbStartMs < 15_000
  ) {
    await new Promise(r => setTimeout(r, 25));
  }
  const r29ApprovalMatches = r29FbDeliveries.filter(
    d => d.event === 'run.waiting_approval' && d.payload.run_record_id === r29FbRunId,
  );
  assert.equal(r29ApprovalMatches.length, 1, 'ephemeral waiting_approval saved via fallback must deliver exactly once');
  assert.ok(typeof r29ApprovalMatches[0]?.payload?.step_id === 'string', 'fallback approval delivery must preserve step_id');

  const r30BatchRun = await r29FbRpc('archway_flows_trigger_run', { slug: 'r29-fb-flow', mode: 'async' });
  const r30BatchRunId = r30BatchRun.result.structuredContent.runRecordId as string;
  const r30BatchRes = await r29FbInternal(`/internal/runs/${r30BatchRunId}/steps/batch`, {
    org_id: r29FbOrg,
    run_id: r30BatchRunId,
    steps: [
      {
        org_id: r29FbOrg,
        run_id: r30BatchRunId,
        temporal_run_id: `trun_b_${r30BatchRunId}`,
        node_id: 's1',
        attempt: 1,
        status: 'waiting_approval',
        run_status: 'waiting_approval',
      },
      {
        org_id: r29FbOrg,
        run_id: r30BatchRunId,
        temporal_run_id: `trun_b_${r30BatchRunId}`,
        node_id: 's1',
        attempt: 1,
        status: 'running',
        run_status: 'running',
      },
    ],
  });
  assert.equal(r30BatchRes.status, 200);
  const r30BatchWaitStart = Date.now();
  while (
    !r29FbDeliveries.some(d => d.event === 'run.waiting_approval' && d.payload.run_record_id === r30BatchRunId) &&
    Date.now() - r30BatchWaitStart < 15_000
  ) {
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(
    r29FbDeliveries.filter(d => d.event === 'run.waiting_approval' && d.payload.run_record_id === r30BatchRunId).length,
    1,
    'single batch transitioning waiting_approval -> running must still emit waiting_approval callback',
  );

  const r31BulkRun = await r29FbRpc('archway_flows_trigger_run', { slug: 'r29-fb-flow', mode: 'async' });
  const r31BulkRunId = r31BulkRun.result.structuredContent.runRecordId as string;
  const r31BulkRes = await r29FbInternal(`/internal/runs/${r31BulkRunId}/steps/batch`, {
    org_id: r29FbOrg,
    run_id: r31BulkRunId,
    steps: [
      {
        org_id: r29FbOrg,
        run_id: r31BulkRunId,
        temporal_run_id: `trun_bk_${r31BulkRunId}`,
        node_id: 's1',
        attempt: 1,
        status: 'waiting_approval',
        run_status: 'waiting_approval',
      },
      {
        org_id: r29FbOrg,
        run_id: r31BulkRunId,
        temporal_run_id: `trun_bk_${r31BulkRunId}`,
        node_id: 's2',
        attempt: 1,
        status: 'waiting_approval',
        run_status: 'waiting_approval',
      },
    ],
  });
  assert.equal(r31BulkRes.status, 200);
  const r31BulkWaitStart = Date.now();
  while (
    r29FbDeliveries.filter(d => d.event === 'run.waiting_approval' && d.payload.run_record_id === r31BulkRunId).length < 2 &&
    Date.now() - r31BulkWaitStart < 15_000
  ) {
    await new Promise(r => setTimeout(r, 25));
  }
  await new Promise(r => setTimeout(r, 150));
  assert.equal(
    r29FbDeliveries.filter(d => d.event === 'run.waiting_approval' && d.payload.run_record_id === r31BulkRunId).length,
    2,
    'bulk batch with two distinct waiting_approval steps must deliver exactly two callbacks without duplicates',
  );

  const r31SyncRun = await r29FbRpc('archway_flows_trigger_run', { slug: 'r29-fb-flow', mode: 'sync' });
  assert.equal(r31SyncRun.result.isError, false);
  const r31SyncRunId = r31SyncRun.result.structuredContent.runRecordId as string;
  const r31SyncWaitStart = Date.now();
  while (
    !r29FbDeliveries.some(d => d.event === 'run.waiting_approval' && d.payload.run_record_id === r31SyncRunId) &&
    Date.now() - r31SyncWaitStart < 15_000
  ) {
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(
    r29FbDeliveries.filter(d => d.event === 'run.waiting_approval' && d.payload.run_record_id === r31SyncRunId).length,
    1,
    'sync run returning waiting_approval without a persisted approval step must stamp run marker and deliver callback',
  );

  r20TriggerUncertain = true;
  const r30Reclaim1 = await r20Rpc('archway_flows_replay_run', {
    runId: histAncId,
    fromNodeId: 's2',
    idempotencyKey: 'r30_reclaim_preserve_cutoff',
    confirm: true,
  });
  assert.equal(r30Reclaim1.result.isError, true);
  assert.equal(r30Reclaim1.result.structuredContent.error, 'workflow_start_uncertain');
  const r30ReclaimRunId = r30Reclaim1.result.structuredContent.runRecordId as string;
  const r30Client = await pool.connect();
  try {
    await r30Client.query('BEGIN');
    await r30Client.query("SELECT set_config('app.org_id', $1, true)", [r20Org]);
    await r30Client.query(
      `INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,output_json,started_at,finished_at)
       VALUES ($1,$2,$3,'s1',3,'succeeded','{"v":"late_null_finished_at"}'::jsonb,now() - interval '5 minutes',NULL)`,
      [randomUUID(), r20Org, histAncId],
    );
    await r30Client.query('COMMIT');
  } finally {
    r30Client.release();
  }
  r20TriggerUncertain = false;
  r20ClockSec += 65;
  const r30Reclaim2 = await r20Rpc('archway_flows_replay_run', {
    runId: histAncId,
    fromNodeId: 's2',
    idempotencyKey: 'r30_reclaim_preserve_cutoff',
    confirm: true,
  });
  assert.equal(r30Reclaim2.result.isError, false);
  assert.equal(r30Reclaim2.result.structuredContent.runRecordId, r30ReclaimRunId);
  const r30Client2 = await pool.connect();
  try {
    await r30Client2.query('BEGIN');
    await r30Client2.query("SELECT set_config('app.org_id', $1, true)", [r20Org]);
    await r30Client2.query(
      `INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,output_json,started_at,finished_at)
       VALUES ($1,$2,$3,'s2',1,'succeeded','{"v":"reclaim_child_s2"}'::jsonb,now(),now())`,
      [randomUUID(), r20Org, r30ReclaimRunId],
    );
    await r30Client2.query(
      "DELETE FROM fl_state_kv WHERE namespace='_replay_seeds' AND key=$1",
      [r30ReclaimRunId],
    );
    await r30Client2.query('COMMIT');
  } finally {
    r30Client2.release();
  }
  const r30ReclaimChild = await r20Rpc('archway_flows_replay_run', {
    runId: r30ReclaimRunId,
    fromNodeId: 's3',
    confirm: true,
  });
  assert.equal(r30ReclaimChild.result.isError, false);
  const r30ReclaimStart = r20CapturedStarts.find(
    s => s.runRecordId === r30ReclaimChild.result.structuredContent.runRecordId,
  );
  assert.deepEqual(
    r30ReclaimStart?.replay?.seededSteps,
    {
      s1: { output: { v: 'late_same_second_mutation' } },
      s2: { output: { v: 'reclaim_child_s2' } },
    },
    'reclaimed replay must preserve original captured_steps and ignore post-snapshot NULL finished_at mutations',
  );

  const r31SfClient = await pool.connect();
  try {
    await r31SfClient.query('BEGIN');
    await r31SfClient.query("SELECT set_config('app.org_id', $1, true)", [r20Org]);
    await r31SfClient.query(
      "UPDATE fl_runs SET status='start_failed', finished_at=now() WHERE id=$1",
      [r30ReclaimRunId],
    );
    await r31SfClient.query(
      "DELETE FROM fl_state_kv WHERE namespace='_replay_seeds' AND key=$1",
      [r30ReclaimRunId],
    );
    await r31SfClient.query(
      `INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,output_json,started_at,finished_at)
       VALUES ($1,$2,$3,'s1',4,'succeeded','{"v":"newer_attempt_after_start_failed"}'::jsonb,now(),now())`,
      [randomUUID(), r20Org, histAncId],
    );
    await r31SfClient.query('COMMIT');
  } finally {
    r31SfClient.release();
  }
  const r31SfRetry = await r20Rpc('archway_flows_replay_run', {
    runId: histAncId,
    fromNodeId: 's2',
    idempotencyKey: 'r30_reclaim_preserve_cutoff',
    confirm: true,
  });
  assert.equal(r31SfRetry.result.isError, false);
  const r31SfStart = r20CapturedStarts.at(-1);
  assert.deepEqual(
    r31SfStart?.replay?.seededSteps,
    { s1: { output: { v: 'late_same_second_mutation' } } },
    'start_failed replay retry after seed expiry must reconstruct original captured_steps instead of latest attempt',
  );

  const legAncId = randomUUID();
  const legChildId = randomUUID();
  const r32LegClient = await pool.connect();
  try {
    await r32LegClient.query('BEGIN');
    await r32LegClient.query("SELECT set_config('app.org_id', $1, true)", [r20Org]);
    await r32LegClient.query(
      `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,started_at,finished_at)
       VALUES ($1,$2,$3,$4,$5,'trun_leg_1','succeeded','leg-1','{}'::jsonb,now() - interval '2 minutes',now() - interval '1 minute')`,
      [legAncId, r20Org, r20ChainFlowId, r20VerId, `${r20Org}:r20-chain-flow:leg-1`],
    );
    await r32LegClient.query(
      `INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,output_json,started_at,finished_at)
       VALUES ($1,$2,$3,'s1',1,'succeeded','{"v":"ambiguous_null_finish"}'::jsonb,now() - interval '90 seconds',NULL)`,
      [randomUUID(), r20Org, legAncId],
    );
    await r32LegClient.query(
      `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,started_at,finished_at)
       VALUES ($1,$2,$3,$4,$5,'trun_leg_2','failed','leg-1','{}'::jsonb,now() - interval '1 minute',now())`,
      [legChildId, r20Org, r20ChainFlowId, r20VerId, `${r20Org}:r20-chain-flow:leg-2`],
    );
    await r32LegClient.query(
      `INSERT INTO fl_audit_log (id,org_id,actor_id,actor_role,action,resource_type,resource_id,summary,metadata_json)
       VALUES ($1,$2,'r20-admin','admin','run.replayed','run',$3,'Legacy replay without captured_steps',$4::jsonb)`,
      [randomUUID(), r20Org, legChildId, JSON.stringify({ source_run_id: legAncId, from_node_id: 's2' })],
    );
    await r32LegClient.query('COMMIT');
  } finally {
    r32LegClient.release();
  }
  const legAmbigReplay = await r20Rpc('archway_flows_replay_run', {
    runId: legChildId,
    fromNodeId: 's3',
    confirm: true,
  });
  assert.equal(legAmbigReplay.result.isError, true, 'legacy replay reconstruction with NULL finished_at must fail closed');

  r29FbShutdown.abort();
  r20Shutdown.abort();

  noCbShutdown.abort();
  rotatedShutdown.abort();

  const midStopOrg = `org_ops_midstop_${randomUUID().slice(0, 8)}`;
  const midStopTok = `tok_ops_midstop_${randomUUID()}`;
  const midStopSeedShutdown = new AbortController();
  midStopSeedShutdown.abort();
  const midStopSeedApp = createApp({
    pool,
    internalAuthSecret: internalSecret,
    nowSec: () => clockSec,
    ingressResolver: async () => null,
    callbackRetryBaseMs: 1_000,
    callbackSweepIntervalMs: 0,
    callbackAllowedOrgIds: new Set([midStopOrg]),
    shutdownSignal: midStopSeedShutdown.signal,
    callbackDnsLookup: async () => dnsRecords,
    authResolver: createStaticTokenAuthResolver({
      [midStopTok]: { orgId: midStopOrg, actorId: 'ms-admin', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    workflowStarter: {
      async startWorkflow(req) { return { workflowId: req.workflowId, runId: `trun_ms_${randomUUID()}` }; },
    },
  });
  const midStopRpc = async (name: string, args: Record<string, unknown>) =>
    (await (await midStopSeedApp.request('/v1/mcp/agent', {
      method: 'POST',
      headers: { authorization: `Bearer ${midStopTok}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })).json()) as any;
  const msCb = await midStopRpc('archway_flows_manage_callbacks', {
    op: 'register',
    id: 'cb_midstop',
    url: 'https://hooks.example.com/midstop-hook',
    events: ['run.completed'],
    confirm: true,
  });
  assert.equal(msCb.result.isError, false);
  const msFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'midstop-flow',
    title: 'Midstop Flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'trig', type: 'manual' },
    nodes: [{ id: 'n1', type: 'noop' }],
    edges: [{ from: 'trig', port: 'out', to: 'n1' }],
  };
  const msSaved = await midStopRpc('archway_flows_save_draft', { definition: msFlow, createOnly: true });
  assert.equal(msSaved.result.isError, false);
  const msPub = await midStopRpc('archway_flows_publish', {
    slug: msFlow.slug,
    flowVersionId: msSaved.result.structuredContent.flowVersionId,
    confirm: true,
  });
  assert.equal(msPub.result.isError, false);
  const msTriggered = await midStopRpc('archway_flows_trigger_run', { slug: msFlow.slug, mode: 'async' });
  assert.equal(msTriggered.result.isError, false);
  const msRunId = msTriggered.result.structuredContent.runRecordId as string;
  const msStepPath = `/internal/runs/${msRunId}/steps`;
  const msStepBody = JSON.stringify({
    org_id: midStopOrg,
    run_id: msRunId,
    temporal_run_id: `trun_ms_${msRunId}`,
    node_id: 'n1',
    attempt: 1,
    status: 'succeeded',
    run_status: 'succeeded',
  });
  const msSig = signInternalRequest('POST', msStepPath, Buffer.from(msStepBody), internalSecret, clockSec);
  const msCompleteRes = await midStopSeedApp.request(msStepPath, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-archway-org-id': midStopOrg, 'x-archway-internal-signature': msSig },
    body: msStepBody,
  });
  assert.equal(msCompleteRes.status, 200);

  const midStopController = new AbortController();
  t.after(() => midStopController.abort());
  let midStopNowCalls = 0;
  let midStopSent = 0;
  createApp({
    pool,
    internalAuthSecret: internalSecret,
    nowSec: () => {
      midStopNowCalls += 1;
      if (midStopNowCalls >= 2) midStopController.abort();
      return clockSec;
    },
    ingressResolver: async () => null,
    callbackRetryBaseMs: 1_000,
    callbackSweepIntervalMs: 15,
    callbackAllowedOrgIds: new Set([midStopOrg]),
    shutdownSignal: midStopController.signal,
    callbackDnsLookup: async () => dnsRecords,
    callbackSender: async () => {
      midStopSent += 1;
    },
    authResolver: createStaticTokenAuthResolver({}),
    workflowStarter: {
      async startWorkflow(req) { return { workflowId: req.workflowId, runId: `trun_ms2_${randomUUID()}` }; },
    },
  });
  const midStopDeadline = Date.now() + 5_000;
  while (midStopNowCalls < 2 && Date.now() < midStopDeadline) {
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(midStopNowCalls >= 2, 'dispatcher must reach the claim transaction clock read before mid-claim abort');
  assert.equal(midStopSent, 0, 'aborted shutdownSignal inside claim must not send any callback');
  const msClient = await pool.connect();
  try {
    await msClient.query('BEGIN');
    await msClient.query("SELECT set_config('app.org_id', $1, true)", [midStopOrg]);
    const outboxRes = await msClient.query<{ value_json: { attempts?: number; lease_until?: number } }>(
      "SELECT value_json FROM fl_state_kv WHERE org_id=$1 AND namespace='_agent_cb_outbox'",
      [midStopOrg],
    );
    await msClient.query('COMMIT');
    assert.equal(outboxRes.rows.length, 1);
    assert.equal(outboxRes.rows[0]?.value_json?.attempts ?? 0, 0);
    assert.equal(outboxRes.rows[0]?.value_json?.lease_until ?? 0, 0);
  } finally {
    msClient.release();
  }
});
