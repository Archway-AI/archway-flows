import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign, type JsonWebKey, type KeyObject } from 'node:crypto';
import { applyControlPlaneSchema, createPool, withOrgTx } from '@archwayai/flows-db';
import { buildFlowsConfigEnvelope, simulateFlowDryRun } from '@archwayai/flows-config';
import { createEstateExtensionRegistry, getFlowTemplate } from '@archwayai/flows-extensions';
import {
  createApp,
  createConsoleJwtAuthResolver,
  createStaticTokenAuthResolver,
  signInternalRequest,
  signWebhookBody,
  type ConsentWithdrawalSignalRequest,
  type StartWorkflowRequest,
  type SyncScheduleRequest,
} from '../dist/index.js';

const now = 1_800_000_000;
const issuer = 'https://console.archwayai.com';
const resource = 'https://api.flows.archwayai.com/v1';
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicJwk: JsonWebKey = { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };

function makeConsoleJwt(claims: Record<string, unknown>, key: KeyObject = rsa.privateKey): string {
  const header = { alg: 'RS256', kid: 'k1', typ: 'at+jwt' };
  const encoded = [header, claims].map(part => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.');
  const sig = sign('sha256', Buffer.from(encoded), key).toString('base64url');
  return `${encoded}.${sig}`;
}

async function openTestPools(t: TestContext) {
  const url = process.env.FLOWS_TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://flows_admin:flows_dev_password@127.0.0.1:15439/archway_flows_dev';
  const password = process.env.FLOWS_TEST_APP_PASSWORD ?? 'flows_test_app_password_2026';
  const admin = createPool(url, { connectionTimeoutMillis: 1500 });
  try { await admin.query('SELECT 1'); } catch (error) {
    await admin.end();
    if (process.env.FLOWS_REQUIRE_PG === '1' || process.env.FLOWS_TEST_DATABASE_URL) throw error;
    t.skip('Postgres unavailable');
    return null;
  }
  try {
    const existingRole = await admin.query("SELECT 1 FROM pg_roles WHERE rolname='flows_app'");
    if (!existingRole.rows.length || process.env.FLOWS_TEST_BOOTSTRAP === '1') {
      await applyControlPlaneSchema(admin, { appPassword: password });
    }
  } catch (error) {
    await admin.end();
    throw error;
  }
  const appUrl = new URL(url);
  appUrl.username = 'flows_app';
  appUrl.password = password;
  return { admin, pool: createPool(appUrl.toString()) };
}

test('Wave 1.3 full control plane integration on Postgres 18 with FORCE RLS', async (t) => {
  const pools = await openTestPools(t);
  if (!pools) return;
  const { admin, pool } = pools;

  try {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
    const orgA = `w13_a_${suffix}`;
    const orgB = `w13_b_${suffix}`;
    const secretA = 'connections-secret-a';
    const secretB = 'connections-secret-b';
    const internalSecret = 'internal-wave13-secret';
    const webhookSecret = 'generic-webhook-secret';
    let clock = now;

    const starts: StartWorkflowRequest[] = [];
    const syncCalls: StartWorkflowRequest[] = [];
    const syncedSchedules: SyncScheduleRequest[] = [];
    const deletedSchedules: Array<{ orgId: string; scheduleId: string }> = [];
    const consentSignals: ConsentWithdrawalSignalRequest[] = [];
    const pollCursorsSeen: Array<string | null> = [];

    const jwtResolver = createConsoleJwtAuthResolver(
      { issuerUrl: issuer, resourceUri: resource, jwks: { keys: [publicJwk] } },
      { now: () => clock * 1000 },
    );
    const staticResolver = createStaticTokenAuthResolver({
      'plain-static': { orgId: orgA, actorId: 'static-no-role' },
    });

    const app = createApp({
      pool,
      authResolver: async (token) => {
        if (token === 'plain-static') return staticResolver(token);
        return jwtResolver(token);
      },
      ingressResolver: (slug) => {
        if (slug === `org-a-${suffix}`) return { orgId: orgA, webhookSecret: secretA };
        if (slug === `org-b-${suffix}`) return { orgId: orgB, webhookSecret: secretB };
        return null;
      },
      webhookSecretResolver: (ref, orgId) => (ref === 'env:inbound-wh' && orgId === orgA ? webhookSecret : null),
      internalAuthSecret: internalSecret,
      nowSec: () => clock,
      pollSource: async ({ cursor }) => {
        pollCursorsSeen.push(cursor);
        return {
          items: [{ key: 'src-item-1', payload: { fromAdapter: true, seenCursor: cursor } }],
          nextCursor: 'cursor-2',
        };
      },
      workflowStarter: {
        async startWorkflow(req) {
          starts.push(req);
          return { workflowId: req.workflowId, runId: `run-${starts.length}` };
        },
        async listConnectTools() {
          return {
            liveAvailable: true,
            tools: [
              {
                name: 'commerce_get_order',
                schemaHash: `sha256:${'a'.repeat(64)}`,
                inputSchema: { type: 'object' },
                annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
              },
              {
                name: 'commerce_hold_fulfillment',
                schemaHash: `sha256:${'b'.repeat(64)}`,
                inputSchema: { type: 'object' },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
              },
              {
                name: 'mutate_op',
                schemaHash: `sha256:${'c'.repeat(64)}`,
                inputSchema: { type: 'object' },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
              },
            ],
            skippedCount: 0,
            truncated: false,
          };
        },
        async syncSchedule(req) {
          syncedSchedules.push(req);
        },
        async deleteSchedule(orgId, scheduleId) {
          deletedSchedules.push({ orgId, scheduleId });
        },
        async signalConsentWithdrawal(req) {
          consentSignals.push(req);
        },
        async startSyncWebhook(req) {
          syncCalls.push(req);
          if (req.flowSlug === 'mcp-echo') {
            return {
              status: 200,
              headers: { 'content-type': 'application/json' } as Record<string, string>,
              body: { echoed: (req.event.arguments as Record<string, unknown>)?.text ?? null },
              runId: `sync-run-${syncCalls.length}`,
              runStatus: 'succeeded',
            };
          }
          return {
            status: 201,
            headers: { 'x-custom-flow': 'wave13' } as Record<string, string>,
            body: { webhookAck: true, received: req.event },
            runId: `sync-run-${syncCalls.length}`,
          };
        },
      },
    });

    const tokenFor = (orgId: string, orgRole: string, scope = 'flows:read flows:write', extra: Record<string, unknown> = {}) =>
      makeConsoleJwt({ iss: issuer, aud: resource, sub: `usr_${orgRole}`, org_id: orgId, org_role: orgRole, actor_kind: 'person', iat: now - 30, exp: now + 600, scope, ...extra });
    const adminA = tokenFor(orgA, 'admin');
    const editorA = tokenFor(orgA, 'editor', 'flows:read');
    const memberA = tokenFor(orgA, 'member', 'flows:read');
    const adminB = tokenFor(orgB, 'admin');
    const authHeaders = (tok: string) => ({ authorization: `Bearer ${tok}`, 'content-type': 'application/json' });

    const badActorTok = tokenFor(orgA, 'admin', 'flows:read flows:write', { actor_kind: 'agent' });
    const forbiddenRes = await app.request('/v1/extensions', { headers: { authorization: `Bearer ${badActorTok}` } });
    assert.equal(forbiddenRes.status, 403);
    const forbiddenBody = await forbiddenRes.json() as Record<string, unknown>;
    assert.deepEqual(forbiddenBody, { ok: false, error: 'forbidden' });
    assert.equal('reason' in forbiddenBody, false);

    const app503 = createApp({
      pool,
      authResolver: createConsoleJwtAuthResolver(
        { issuerUrl: issuer, resourceUri: resource, jwksUri: `${issuer}/jwks-429` },
        { now: () => clock * 1000, fetch: async () => new Response('too many requests', { status: 429 }) },
      ),
      ingressResolver: () => null,
      internalAuthSecret: internalSecret,
      workflowStarter: { async startWorkflow() { throw new Error('unused'); } },
    });
    const res503 = await app503.request('/v1/extensions', { headers: { authorization: `Bearer ${adminA}` } });
    assert.equal(res503.status, 503);
    assert.deepEqual(await res503.json(), { ok: false, error: 'temporarily_unavailable' });

    const extRes = await app.request('/v1/extensions', { headers: { authorization: `Bearer ${adminA}` } });
    assert.equal(extRes.status, 200);
    const extBody = await extRes.json() as { ok: boolean; extensions: Array<{ appSlug: string }> };
    assert.equal(extBody.ok, true);
    assert.deepEqual(extBody.extensions.map(e => e.appSlug).sort(), ['campaigns', 'commerce', 'convert', 'crm', 'helpdesk', 'reviews', 'subscriptions']);

    const errorHandlerFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'ops-error-handler',
      title: 'Ops Error Handler',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'on_error', type: 'manual' },
      nodes: [{ id: 'record_alert', type: 'noop' }],
      edges: [{ from: 'on_error', port: 'out', to: 'record_alert' }],
    };
    const consentFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'consent-tracked-flow',
      title: 'Consent Tracked Flow',
      errorFlowSlug: 'ops-error-handler',
      tenant: { connectProfileSlug: 'store-primary', consentPolicy: { cancelOnWithdrawal: true } },
      trigger: { id: 'on_order', type: 'connections_event', eventName: 'order_created' },
      nodes: [
        { id: 'fetch_step', type: 'query', tool: 'commerce_get_order', schemaHash: `sha256:${'a'.repeat(64)}`, args: {} },
        { id: 'pure_step', type: 'transform', output: { ok: true } },
        { id: 'approve_step', type: 'approval', ledgerAction: 'commerce.order.hold', target: { $expr: 'trigger.event_id' }, governedTool: 'commerce_hold_fulfillment', governedSchemaHash: `sha256:${'b'.repeat(64)}`, governedArgs: {} },
        { id: 'write_step', type: 'connect_tool', tool: 'commerce_hold_fulfillment', schemaHash: `sha256:${'b'.repeat(64)}`, sideEffects: 'non_idempotent', idempotencyKey: { $expr: 'trigger.event_id' }, warrantRef: { $expr: 'steps.approve_step.output.warrant' }, args: {} },
      ],
      edges: [
        { from: 'on_order', port: 'out', to: 'fetch_step' },
        { from: 'fetch_step', port: 'out', to: 'pure_step' },
        { from: 'pure_step', port: 'out', to: 'approve_step' },
        { from: 'approve_step', port: 'approved', to: 'write_step' },
      ],
    };
    const nonWithdrawalFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'non-withdrawal-flow',
      title: 'Non Withdrawal Flow',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'on_order', type: 'connections_event', eventName: 'order_created' },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'on_order', port: 'out', to: 'done' }],
    };
    const mcpReadFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'mcp-echo',
      title: 'MCP Echo Tool',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: {
        id: 'on_mcp',
        type: 'mcp_tool',
        toolName: 'mcp_echo',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'on_mcp', port: 'out', to: 'done' }],
    };
    const mcpWriteFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'mcp-mutate',
      title: 'MCP Mutate Tool',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: {
        id: 'on_mcp',
        type: 'mcp_tool',
        toolName: 'mcp_mutate',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
      },
      nodes: [{ id: 'act', type: 'connect_tool', tool: 'mutate_op', schemaHash: `sha256:${'c'.repeat(64)}`, sideEffects: 'non_idempotent', idempotencyKey: { $expr: 'trigger.id' }, args: {} }],
      edges: [{ from: 'on_mcp', port: 'out', to: 'act' }],
    };
    const webhookSyncFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'wh-sync-flow',
      title: 'Webhook Sync Flow',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'on_wh', type: 'webhook' },
      nodes: [{ id: 'reply', type: 'respond_to_webhook', status: 201, body: { ok: true } }],
      edges: [{ from: 'on_wh', port: 'out', to: 'reply' }],
    };
    const webhookAsyncFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'wh-async-flow',
      title: 'Webhook Async Flow',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'on_wh', type: 'webhook' },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'on_wh', port: 'out', to: 'done' }],
    };
    const pollFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'poll-sync-flow',
      title: 'Poll Sync Flow',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'on_poll', type: 'manual' },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'on_poll', port: 'out', to: 'done' }],
    };

    const scheduleSpec = { slug: 'nightly-poll', flowSlug: 'poll-sync-flow', cron: '0 2 * * *', timezone: 'UTC', overlapPolicy: 'skip' as const };
    const initialPack = buildFlowsConfigEnvelope({
      flows: [consentFlow, nonWithdrawalFlow, errorHandlerFlow, mcpReadFlow, mcpWriteFlow, webhookSyncFlow, webhookAsyncFlow, pollFlow],
      schedules: [scheduleSpec],
    });
    const planRes = await app.request('/v1/config/plan', { method: 'POST', headers: authHeaders(adminA), body: JSON.stringify({ config: initialPack }) });
    const planBody = await planRes.json() as { before_revision: string; plan_hash: string };
    const applyRes = await app.request('/v1/config/apply', {
      method: 'POST',
      headers: authHeaders(adminA),
      body: JSON.stringify({ config: initialPack, dry_run: false, expected_revision: planBody.before_revision, plan_hash: planBody.plan_hash }),
    });
    assert.equal(applyRes.status, 200, await applyRes.clone().text());

    assert.equal(syncedSchedules.length, 1);
    assert.equal(syncedSchedules[0]?.orgId, orgA);
    assert.equal(syncedSchedules[0]?.scheduleId, 'nightly-poll');
    assert.equal(syncedSchedules[0]?.cron, '0 2 * * *');

    const pollFlowV2 = { ...pollFlow, title: 'Poll Sync Flow v2' };
    const v2Res = await app.request(`/v1/flows/${pollFlow.slug}/versions`, { method: 'POST', headers: authHeaders(adminA), body: JSON.stringify(pollFlowV2) });
    assert.equal(v2Res.status, 201);
    const v2Body = await v2Res.json() as { id: string };
    const pubRes = await app.request(`/v1/flows/${pollFlow.slug}/publish`, { method: 'POST', headers: authHeaders(adminA), body: JSON.stringify({ flow_version_id: v2Body.id }) });
    assert.equal(pubRes.status, 200);
    assert.equal(syncedSchedules.length, 2);
    assert.equal(syncedSchedules[1]?.flowVersionId, v2Body.id);

    const disabledSchedulePack = buildFlowsConfigEnvelope({
      flows: [consentFlow, nonWithdrawalFlow, errorHandlerFlow, mcpReadFlow, mcpWriteFlow, webhookSyncFlow, webhookAsyncFlow, pollFlowV2],
      schedules: [{ ...scheduleSpec, enabled: false }],
    });
    const disablePlan = await (await app.request('/v1/config/plan', { method: 'POST', headers: authHeaders(adminA), body: JSON.stringify({ config: disabledSchedulePack }) })).json() as { before_revision: string; plan_hash: string };
    const disableApply = await app.request('/v1/config/apply', {
      method: 'POST',
      headers: authHeaders(adminA),
      body: JSON.stringify({ config: disabledSchedulePack, dry_run: false, expected_revision: disablePlan.before_revision, plan_hash: disablePlan.plan_hash }),
    });
    assert.equal(disableApply.status, 200);
    assert.deepEqual(deletedSchedules, [{ orgId: orgA, scheduleId: 'nightly-poll' }]);

    const mcpStatic = await app.request('/v1/mcp', {
      method: 'POST',
      headers: authHeaders('plain-static'),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(mcpStatic.status, 200);

    const mcpNotif = await app.request('/v1/mcp', {
      method: 'POST',
      headers: authHeaders(adminA),
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(mcpNotif.status, 202);
    assert.equal(await mcpNotif.text(), '');

    const mcpListA = await (await app.request('/v1/mcp', {
      method: 'POST',
      headers: authHeaders(adminA),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })).json() as { result: { tools: Array<{ name: string }> } };
    assert.deepEqual(mcpListA.result.tools.map(tool => tool.name), ['mcp_echo', 'mcp_mutate']);

    const mcpListB = await (await app.request('/v1/mcp', {
      method: 'POST',
      headers: authHeaders(adminB),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })).json() as { result: { tools: Array<{ name: string }> } };
    assert.deepEqual(mcpListB.result.tools, []);

    const mcpEditorRead = await (await app.request('/v1/mcp', {
      method: 'POST',
      headers: authHeaders(editorA),
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'mcp_echo', arguments: { text: 'hello' } } }),
    })).json() as { result: { isError: boolean; structuredContent: { output: { echoed: string } } } };
    assert.equal(mcpEditorRead.result.isError, false);
    assert.equal(mcpEditorRead.result.structuredContent.output.echoed, 'hello');

    const mcpEditorWrite = await (await app.request('/v1/mcp', {
      method: 'POST',
      headers: authHeaders(editorA),
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mcp_mutate', arguments: { id: 'x1' } } }),
    })).json() as { error: { code: number } };
    assert.equal(mcpEditorWrite.error.code, -32003);

    const mcpMemberBlocked = await (await app.request('/v1/mcp', {
      method: 'POST',
      headers: authHeaders(memberA),
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'mcp_echo', arguments: { text: 'hello' } } }),
    })).json() as { error: { code: number } };
    assert.equal(mcpMemberBlocked.error.code, -32003);

    assert.equal((await app.request(`/v1/flows/${webhookSyncFlow.slug}/webhook-token`, { method: 'POST', headers: authHeaders(memberA), body: '{}' })).status, 403);
    const mintSync = await app.request(`/v1/flows/${webhookSyncFlow.slug}/webhook-token`, {
      method: 'POST',
      headers: authHeaders(adminA),
      body: JSON.stringify({ webhook_secret_ref: 'env:inbound-wh' }),
    });
    assert.equal(mintSync.status, 201);
    const { token: syncTok } = await mintSync.json() as { token: string };
    const whBody = JSON.stringify({ order: 'ord_99' });
    assert.equal((await app.request(`/v1/ingress/webhooks/${syncTok}`, { method: 'POST', body: whBody })).status, 401);
    const syncWhRes = await app.request(`/v1/ingress/webhooks/${syncTok}`, {
      method: 'POST',
      headers: { 'x-archway-signature': signWebhookBody(whBody, webhookSecret, clock) },
      body: whBody,
    });
    assert.equal(syncWhRes.status, 201);
    assert.equal(syncWhRes.headers.get('x-custom-flow'), 'wave13');
    assert.deepEqual(await syncWhRes.json(), { webhookAck: true, received: { order: 'ord_99' } });

    const mintAsync = await (await app.request(`/v1/flows/${webhookAsyncFlow.slug}/webhook-token`, { method: 'POST', headers: authHeaders(adminA), body: '{}' })).json() as { token: string };
    const asyncWhRes = await app.request(`/v1/ingress/webhooks/${mintAsync.token}`, { method: 'POST', body: JSON.stringify({ ping: true }) });
    assert.equal(asyncWhRes.status, 202);
    assert.equal((await asyncWhRes.json() as { ok: boolean }).ok, true);

    const packB = buildFlowsConfigEnvelope({ flows: [consentFlow, errorHandlerFlow] });
    const planB = await (await app.request('/v1/config/plan', { method: 'POST', headers: authHeaders(adminB), body: JSON.stringify({ config: packB }) })).json() as { before_revision: string; plan_hash: string };
    assert.equal((await app.request('/v1/config/apply', { method: 'POST', headers: authHeaders(adminB), body: JSON.stringify({ config: packB, dry_run: false, expected_revision: planB.before_revision, plan_hash: planB.plan_hash }) })).status, 200);

    const sendConn = (slug: string, secret: string, evt: Record<string, unknown>, pathSuffix = '') => {
      const raw = JSON.stringify(evt);
      return app.request(`/v1/ingress/connections/${slug}${pathSuffix}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-archway-signature': signWebhookBody(raw, secret, clock) },
        body: raw,
      });
    };
    const orderEvtA = { event_id: 'evt_order_person1', event_name: 'order_created', user_id: 'person_42', properties: { total_cents: 9000 } };
    const orderEvtB = { event_id: 'evt_order_personB', event_name: 'order_created', user_id: 'person_42', properties: { total_cents: 9000 } };
    assert.equal((await sendConn(`org-a-${suffix}`, secretA, orderEvtA)).status, 202);
    assert.equal((await sendConn(`org-b-${suffix}`, secretB, orderEvtB)).status, 202);

    const wdRes = await sendConn(`org-a-${suffix}`, secretA, { event_id: 'evt_wd_0001', person_key: 'person_42', reason: 'user_request' }, '/consent-withdrawal');
    assert.equal(wdRes.status, 200);
    const wdBody = await wdRes.json() as { ok: boolean; signalled: string[] };
    assert.equal(wdBody.ok, true);
    assert.deepEqual(wdBody.signalled, [`${orgA}:consent-tracked-flow:evt_order_person1`]);
    assert.equal(consentSignals.length, 1);
    assert.equal(consentSignals[0]?.orgId, orgA);
    assert.equal(consentSignals[0]?.reason, 'user_request');

    const deniedEvt = { event_id: 'evt_consent_denied_1', event_name: 'consent_updated', person_key: 'person_42', consent: { scope: 'denied' } };
    const deniedRes = await sendConn(`org-a-${suffix}`, secretA, deniedEvt);
    assert.equal(deniedRes.status, 202);
    const deniedBody = await deniedRes.json() as { ok: boolean; signalled: string[] };
    assert.equal(deniedBody.ok, true);
    assert.deepEqual(deniedBody.signalled, [`${orgA}:consent-tracked-flow:evt_order_person1`]);

    const gpcEvt = { event_id: 'evt_consent_gpc_1', event_name: 'consent_updated', identity: { userId: 'person_42' }, consent: { gpc: true } };
    const gpcRes = await sendConn(`org-a-${suffix}`, secretA, gpcEvt);
    assert.equal(gpcRes.status, 202);
    assert.deepEqual((await gpcRes.json() as { signalled: string[] }).signalled, [`${orgA}:consent-tracked-flow:evt_order_person1`]);
    assert.equal(consentSignals.length, 3);

    const poll1 = await app.request(`/v1/triggers/poll/${pollFlow.slug}`, {
      method: 'POST',
      headers: authHeaders(adminA),
      body: JSON.stringify({
        items: [{ key: 'item-1', payload: { seq: 1, user_id: 'poll-person' } }, { key: 'item-2', payload: { seq: 2 } }],
        nextCursor: 'cursor-1',
      }),
    });
    assert.equal(poll1.status, 202);
    const poll1Body = await poll1.json() as { ok: boolean; cursor: string; started: Array<{ workflow_id: string }>; duplicates: unknown[] };
    assert.equal(poll1Body.ok, true);
    assert.equal(poll1Body.cursor, 'cursor-1');
    assert.deepEqual(poll1Body.started.map(s => s.workflow_id), [`${orgA}:poll-sync-flow:poll:item-1`, `${orgA}:poll-sync-flow:poll:item-2`]);
    assert.equal(poll1Body.duplicates.length, 0);
    const pollRun = await withOrgTx(pool, orgA, c => c.query<{person_key:string; cancel_on_withdrawal:boolean}>('SELECT person_key,cancel_on_withdrawal FROM fl_runs WHERE workflow_id=$1', [`${orgA}:poll-sync-flow:poll:item-1`]));
    assert.equal(pollRun.rows[0]?.person_key, 'poll-person');
    assert.equal(pollRun.rows[0]?.cancel_on_withdrawal, false);

    const pollDup = await (await app.request(`/v1/triggers/poll/${pollFlow.slug}`, {
      method: 'POST',
      headers: authHeaders(adminA),
      body: JSON.stringify({ items: [{ key: 'item-1', payload: { seq: 1 } }] }),
    })).json() as { started: unknown[]; duplicates: Array<{ key: string }> };
    assert.equal(pollDup.started.length, 0);
    assert.equal(pollDup.duplicates[0]?.key, 'item-1');

    const pollAdapterRes = await app.request(`/v1/triggers/poll/${pollFlow.slug}`, { method: 'POST', headers: authHeaders(adminA), body: '{}' });
    assert.equal(pollAdapterRes.status, 202);
    const pollAdapterBody = await pollAdapterRes.json() as { cursor: string; started: Array<{ workflow_id: string }> };
    assert.deepEqual(pollCursorsSeen, ['cursor-1']);
    assert.equal(pollAdapterBody.cursor, 'cursor-2');
    assert.deepEqual(pollAdapterBody.started.map(s => s.workflow_id), [`${orgA}:poll-sync-flow:poll:src-item-1`]);

    const badErrFlow = { ...pollFlow, slug: 'bad-err-ref', errorFlowSlug: 'does-not-exist' };
    assert.equal((await app.request('/v1/flows', { method: 'POST', headers: authHeaders(adminA), body: JSON.stringify({ slug: badErrFlow.slug, title: badErrFlow.title }) })).status, 201);
    assert.equal((await app.request(`/v1/flows/${badErrFlow.slug}/versions`, { method: 'POST', headers: authHeaders(adminA), body: JSON.stringify(badErrFlow) })).status, 201);
    assert.equal((await app.request(`/v1/flows/${badErrFlow.slug}/publish`, { method: 'POST', headers: authHeaders(adminA), body: '{}' })).status, 422);

    const failedRunRow = await withOrgTx(pool, orgA, c => c.query<{ id: string; run_id: string }>('SELECT id,run_id FROM fl_runs WHERE workflow_id=$1', [`${orgA}:consent-tracked-flow:evt_order_person1`]));
    const runRecordId = failedRunRow.rows[0]!.id;
    const temporalRunId = failedRunRow.rows[0]!.run_id;
    const sendStep = (runId: string, body: Record<string, unknown>) => {
      const path = `/internal/runs/${runId}/steps`;
      const raw = JSON.stringify(body);
      return app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-archway-org-id': orgA, 'x-archway-internal-signature': signInternalRequest('POST', path, raw, internalSecret, clock) },
        body: raw,
      });
    };
    assert.equal((await sendStep(temporalRunId, { org_id: orgA, run_id: temporalRunId, node_id: 'fetch_step', status: 'succeeded', output_json: { order_id: 'ord_42', total: 9000 } })).status, 200);
    const startsBeforeFail = starts.length;
    assert.equal((await sendStep(temporalRunId, {
      org_id: orgA, run_id: temporalRunId, node_id: 'pure_step', status: 'failed',
      error_summary: 'downstream boom', run_status: 'failed', run_error_summary: 'downstream boom',
    })).status, 200);
    assert.equal(starts.length, startsBeforeFail + 1);
    const errorStart = starts.at(-1)!;
    assert.equal(errorStart.flowSlug, 'ops-error-handler');
    assert.equal(errorStart.workflowId, `${orgA}:ops-error-handler:error:${runRecordId}`);
    assert.equal(errorStart.personKey, 'person_42');
    assert.equal(errorStart.cancelOnWithdrawal, false);
    assert.deepEqual(errorStart.event, {
      failedRunId: temporalRunId,
      failedWorkflowId: `${orgA}:consent-tracked-flow:evt_order_person1`,
      failedFlowSlug: 'consent-tracked-flow',
      failedNodeId: 'pure_step',
      errorSummary: 'downstream boom',
    });

    await withOrgTx(pool, orgA, c => c.query("UPDATE fl_flows SET error_flow_id=(SELECT id FROM fl_flows WHERE slug='poll-sync-flow') WHERE slug='ops-error-handler'"));
    const errorRunDb = await withOrgTx(pool, orgA, c => c.query<{ run_id: string; is_error_handler: boolean; person_key: string; cancel_on_withdrawal: boolean }>('SELECT run_id,is_error_handler,person_key,cancel_on_withdrawal FROM fl_runs WHERE workflow_id=$1', [errorStart.workflowId]));
    assert.equal(errorRunDb.rows[0]?.is_error_handler, true);
    assert.equal(errorRunDb.rows[0]?.person_key, 'person_42');
    assert.equal(errorRunDb.rows[0]?.cancel_on_withdrawal, false);
    const startsBeforeErrorFail = starts.length;
    assert.equal((await sendStep(errorRunDb.rows[0]!.run_id, {
      org_id: orgA, run_id: errorRunDb.rows[0]!.run_id, node_id: 'record_alert', status: 'failed',
      error_summary: 'error handler failed too', run_status: 'failed',
    })).status, 200);
    assert.equal(starts.length, startsBeforeErrorFail, 'error handler failure must NEVER recursively trigger another error flow');

    await t.test('signed batches validate every step, enforce RLS, and commit ordered telemetry with one error flow', async () => {
      const id = randomUUID();
      const workflowId = `batch-${id}`;
      await withOrgTx(pool, orgA, client => client.query(
        `INSERT INTO fl_runs (id, org_id, flow_id, flow_version_id, workflow_id, run_id, status, person_key)
         SELECT $1, org_id, flow_id, flow_version_id, $2, $3, 'running', person_key FROM fl_runs WHERE id=$4`,
        [id, workflowId, `temporal-${id}`, runRecordId],
      ));
      const path = `/internal/runs/${id}/steps/batch`;
      const postBatch = (steps: unknown[], org = orgA, orgHeader = org, signedPath = path) => {
        const body = JSON.stringify({ org_id: org, run_id: id, steps });
        return app.request(path, {
          method: 'POST', body,
          headers: {
            'content-type': 'application/json', 'x-archway-org-id': orgHeader,
            'x-archway-internal-signature': signInternalRequest('POST', signedPath, body, internalSecret, clock),
          },
        });
      };
      const fetch = { node_id: 'fetch', status: 'succeeded', run_status: 'running', output_json: { count: 7 } };
      const wait = { node_id: 'approval', status: 'waiting_approval', run_status: 'waiting_approval', ledger_action_id: 'act_one' };
      assert.equal((await postBatch([fetch], orgA, orgA, `/internal/runs/${id}/steps`)).status, 401);
      assert.equal((await postBatch([fetch], orgA, orgB)).status, 401);
      assert.equal((await postBatch([fetch], orgB)).status, 404);
      assert.equal((await postBatch([fetch, { ...wait, org_id: orgB }])).status, 401);
      assert.equal((await postBatch([fetch, { ...wait, run_id: runRecordId }])).status, 401);
      for (const bad of [
        [], Array(65).fill(fetch), [fetch, null], [fetch, { ...wait, attempt: 0 }],
        [fetch, { ...wait, status: 'complete' }], [fetch, { ...wait, run_status: 'complete' }],
        [fetch, { ...wait, output_json: { nested: { api_key: 'raw-key-value' } } }],
      ]) assert.equal((await postBatch(bad)).status, 400);
      const steps = () => withOrgTx(pool, orgA, client => client.query(
        `SELECT s.node_id, s.status, s.output_json, s.ledger_action_id, s.ledger_receipt_id, r.status AS run_status,
                r.xmin = s.xmin AS same_tx
         FROM fl_run_steps s JOIN fl_runs r ON r.org_id=s.org_id AND r.id=s.run_record_id
         WHERE r.id=$1 ORDER BY s.node_id`, [id],
      ));
      assert.equal((await steps()).rowCount, 0);
      assert.equal((await postBatch([fetch, wait])).status, 200);
      const initial = await app.request(`/v1/runs/${id}/steps`, { headers: authHeaders(adminA) });
      assert.deepEqual((await initial.json() as { steps: { node_id: string }[] }).steps.map(s => s.node_id), ['fetch', 'approval']);
      assert.deepEqual((await steps()).rows, [
        { node_id: 'approval', status: 'waiting_approval', output_json: null, ledger_action_id: 'act_one', ledger_receipt_id: null, run_status: 'waiting_approval', same_tx: true },
        { node_id: 'fetch', status: 'succeeded', output_json: { count: 7 }, ledger_action_id: null, ledger_receipt_id: null, run_status: 'waiting_approval', same_tx: true },
      ]);

      const before = starts.length;
      const finish = [
        { ...fetch, output_json: { count: 0 }, run_status: 'succeeded' },
        { node_id: 'approval', status: 'succeeded', ledger_action_id: 'overwrite', ledger_receipt_id: 'receipt_one', run_status: 'running' },
        { node_id: 'write', status: 'failed', run_status: 'failed', error_summary: 'downstream failed' },
        { node_id: 'last', status: 'cancelled', run_status: 'cancelled' },
      ];
      const replays = await Promise.all([postBatch(finish), postBatch(finish)]);
      assert.deepEqual(replays.map(response => response.status), [200, 200]);
      const saved = (await steps()).rows;
      assert.deepEqual(saved.map(s => [s.node_id, s.status, s.run_status]), [
        ['approval', 'succeeded', 'failed'], ['fetch', 'succeeded', 'failed'], ['last', 'cancelled', 'failed'], ['write', 'failed', 'failed'],
      ]);
      assert.equal(saved[0]?.ledger_action_id, 'act_one');
      assert.equal(saved[0]?.ledger_receipt_id, 'receipt_one');
      assert.deepEqual(saved[1]?.output_json, { count: 7 });
      assert.equal(starts.length, before + 1);
      assert.equal(starts.at(-1)?.workflowId, `${orgA}:ops-error-handler:error:${id}`);
      assert.deepEqual(starts.at(-1)?.event, {
        failedRunId: `temporal-${id}`, failedWorkflowId: workflowId, failedFlowSlug: 'consent-tracked-flow',
        failedNodeId: 'write', errorSummary: 'downstream failed',
      });
    });

    const sendSigned = (method: string, path: string, orgHeader: string, payload?: unknown) => {
      const raw = payload === undefined ? '' : JSON.stringify(payload);
      return app.request(path, {
        method,
        headers: { 'content-type': 'application/json', 'x-archway-org-id': orgHeader, 'x-archway-internal-signature': signInternalRequest(method, path, raw, internalSecret, clock) },
        ...(raw ? { body: raw } : {}),
      });
    };
    const kvA = `/internal/state/${orgA}/cache/item1`;
    const kvB = `/internal/state/${orgB}/cache/item1`;
    assert.equal((await sendSigned('PUT', kvA, orgA, { value: { n: 7 }, ttlSec: 10 })).status, 200);
    assert.deepEqual((await (await sendSigned('GET', kvA, orgA)).json() as { value: { n: number } }).value, { n: 7 });
    assert.equal((await sendSigned('GET', kvB, orgB)).status, 404);
    clock += 11;
    assert.equal((await sendSigned('GET', kvA, orgA)).status, 404);
    assert.equal((await sendSigned('DELETE', kvA, orgA)).status, 200);

    const ddA = `/internal/dedupe/${orgA}/orders/o1`;
    const ddB = `/internal/dedupe/${orgB}/orders/o1`;
    assert.equal((await (await sendSigned('POST', ddA, orgA, { ttlSec: 10, metadata: { src: 'worker' } })).json() as { duplicate: boolean }).duplicate, false);
    assert.equal((await (await sendSigned('POST', ddA, orgA, { ttlSec: 10 })).json() as { duplicate: boolean }).duplicate, true);
    assert.equal((await (await sendSigned('POST', ddB, orgB, { ttlSec: 10 })).json() as { duplicate: boolean }).duplicate, false);
    clock += 11;
    assert.equal((await (await sendSigned('POST', ddA, orgA, { ttlSec: 10 })).json() as { duplicate: boolean }).duplicate, false);

    const refused = await app.request(`/v1/runs/${runRecordId}/replay`, {
      method: 'POST',
      headers: authHeaders(adminA),
      body: JSON.stringify({ fromNodeId: 'pure_step' }),
    });
    assert.equal(refused.status, 409);
    const refusedBody = await refused.json() as { ok: boolean; code: string; blockedNodes: string[] };
    assert.equal(refusedBody.code, 'REPLAY_NON_IDEMPOTENT_REFUSED');
    assert.deepEqual(refusedBody.blockedNodes, ['approve_step', 'write_step']);

    const overridden = await app.request(`/v1/runs/${runRecordId}/replay`, {
      method: 'POST',
      headers: authHeaders(adminA),
      body: JSON.stringify({ fromNodeId: 'pure_step', overridePolicy: true }),
    });
    assert.equal(overridden.status, 201);
    const replayStart = starts.at(-1)!;
    assert.equal(replayStart.replay?.startFromNodeId, 'pure_step');
    assert.equal(replayStart.replay?.overrideNonIdempotent, true);
    assert.deepEqual(replayStart.replay?.seededSteps, { fetch_step: { output: { order_id: 'ord_42', total: 9000 } } });

    const pureRunDb = await withOrgTx(pool, orgA, c => c.query<{ id: string }>('SELECT id FROM fl_runs WHERE workflow_id=$1', [`${orgA}:non-withdrawal-flow:evt_order_person1`]));
    const pureReplay = await app.request(`/v1/runs/${pureRunDb.rows[0]!.id}/replay`, {
      method: 'POST',
      headers: authHeaders(adminA),
      body: JSON.stringify({ fromNodeId: 'done' }),
    });
    assert.equal(pureReplay.status, 201);

    assert.equal((await app.request(`/v1/flows/${consentFlow.slug}/pin-data/fetch_step`, {
      method: 'PUT',
      headers: authHeaders(adminA),
      body: JSON.stringify({ api_key: 'sk_live_1234567890abcdef' }),
    })).status, 422);
    assert.equal((await app.request(`/v1/flows/${consentFlow.slug}/pin-data/fetch_step`, {
      method: 'PUT',
      headers: authHeaders(adminA),
      body: JSON.stringify({ order_id: 'ord_pinned' }),
    })).status, 200);
    const simRes = await app.request(`/v1/flows/${consentFlow.slug}/simulate`, {
      method: 'POST',
      headers: authHeaders(adminA),
      body: JSON.stringify({ triggerPayload: { event_id: 'evt_sim_1' } }),
    });
    assert.equal(simRes.status, 200);
    const simBody = await simRes.json() as { ok: boolean; dryRun: boolean; executedExternalWrites: number; steps: Array<{ nodeId: string; usedPinData: boolean; skippedWrite?: boolean; output?: unknown }> };
    assert.equal(simBody.ok, true);
    assert.equal(simBody.dryRun, true);
    assert.equal(simBody.executedExternalWrites, 0);
    assert.equal(simBody.steps.find(s => s.nodeId === 'fetch_step')?.usedPinData, true);
    assert.deepEqual(simBody.steps.find(s => s.nodeId === 'fetch_step')?.output, { order_id: 'ord_pinned' });
    assert.equal(simBody.steps.find(s => s.nodeId === 'write_step')?.skippedWrite, true);
  } finally {
    await pool.end();
    await admin.end();
  }
});

test('the high-intent handoff waits only for an event whose consent person key is its customer, and withdrawal signals that run', async (t) => {
  const pools = await openTestPools(t);
  if (!pools) return;
  const { admin, pool } = pools;
  try {
    const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
    const orgId = `w13_c_${suffix}`;
    const orgSlug = `org-c-${suffix}`;
    const secret = 'connections-secret-c';
    const starts: StartWorkflowRequest[] = [];
    const consentSignals: ConsentWithdrawalSignalRequest[] = [];
    const template = getFlowTemplate('estate-convert-high-intent-crm-handoff');
    assert.ok(template);
    const definition = template.definition;
    assert.equal(definition.tenant.consentPolicy?.cancelOnWithdrawal, true);
    const sample = definition.pinData?.[definition.trigger.id] as { properties: Record<string, unknown> };
    const descriptors = createEstateExtensionRegistry().exportConnectToolDescriptors();
    const app = createApp({
      pool,
      authResolver: createConsoleJwtAuthResolver(
        { issuerUrl: issuer, resourceUri: resource, jwks: { keys: [publicJwk] } },
        { now: () => now * 1000 },
      ),
      ingressResolver: (slug) => (slug === orgSlug ? { orgId, webhookSecret: secret } : null),
      internalAuthSecret: 'internal-wave13-secret',
      nowSec: () => now,
      workflowStarter: {
        async startWorkflow(req) {
          starts.push(req);
          return { workflowId: req.workflowId, runId: `run-${starts.length}` };
        },
        async listConnectTools() {
          return {
            liveAvailable: true,
            tools: Object.values(descriptors).map(({ name, schemaHash, inputSchema, annotations }) => ({ name, schemaHash, inputSchema, annotations })),
            skippedCount: 0,
            truncated: false,
          };
        },
        async signalConsentWithdrawal(req) {
          consentSignals.push(req);
        },
      },
    });
    const adminToken = makeConsoleJwt({ iss: issuer, aud: resource, sub: 'usr_admin', org_id: orgId, org_role: 'admin', actor_kind: 'person', iat: now - 30, exp: now + 600, scope: 'flows:read flows:write' });
    const headers = { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' };
    const config = buildFlowsConfigEnvelope({ flows: [definition] });
    const plan = await (await app.request('/v1/config/plan', { method: 'POST', headers, body: JSON.stringify({ config }) })).json() as { before_revision: string; plan_hash: string };
    const applied = await app.request('/v1/config/apply', {
      method: 'POST', headers, body: JSON.stringify({ config, dry_run: false, expected_revision: plan.before_revision, plan_hash: plan.plan_hash }),
    });
    assert.equal(applied.status, 200, await applied.clone().text());

    const send = async (event: Record<string, unknown>) => {
      const raw = JSON.stringify(event);
      const res = await app.request(`/v1/ingress/connections/${orgSlug}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-archway-signature': signWebhookBody(raw, secret, now) },
        body: raw,
      });
      return { status: res.status, body: await res.json() as { status?: string; started?: Array<{ flow_slug: string; workflow_id: string }>; signalled?: string[] } };
    };
    const runsFor = (eventId: string) => withOrgTx(pool, orgId, c => c.query<{ workflow_id: string; person_key: string | null; cancel_on_withdrawal: boolean }>(
      'SELECT workflow_id,person_key,cancel_on_withdrawal FROM fl_runs WHERE trigger_event_id=$1', [eventId],
    ));
    const abandoned = { event_name: 'high_intent_abandoned', properties: { ...sample.properties, customer_id: 'cust_42' } };
    const guard = definition.nodes.find(node => node.id === 'validate_identity');
    assert.ok(guard && typeof guard.code === 'string');
    const guardCode = guard.code;
    const pinnedFunnel = definition.pinData?.refresh_funnel as Record<string, unknown>;
    const pinnedProfile = definition.pinData?.refresh_marketing_profile as Record<string, unknown>;
    const { validate_identity: _pinnedIdentity, ...basePins } = definition.pinData ?? {};
    const stepsFor = async (event: Record<string, unknown>) => {
      const probe = await simulateFlowDryRun({ ...definition, pinData: basePins }, { pinData: { [definition.trigger.id]: event } });
      assert.ok(probe.ok, probe.error);
      const stub = probe.steps.find(step => step.nodeId === 'validate_identity')?.output as { args?: unknown } | undefined;
      assert.ok(stub && stub.args);
      const output = new Function('input', guardCode)(stub.args) as { valid: boolean; customer_id: string };
      const run = await simulateFlowDryRun(definition, {
        pinData: {
          [definition.trigger.id]: event,
          validate_identity: output,
          refresh_funnel: { ...pinnedFunnel, customer_id: output.customer_id },
          refresh_marketing_profile: { ...pinnedProfile, linked_customer_id: output.customer_id },
        },
      });
      assert.ok(run.ok, run.error);
      assert.equal(run.executedExternalWrites, 0);
      return { valid: output.valid, ids: run.steps.map(step => step.nodeId) };
    };

    const eventId = 'evt_intent_cust_0042';
    const workflowId = `${orgId}:${definition.slug}:${eventId}`;
    const identified = await send({ event_id: eventId, ...abandoned, user_id: 'cust_42' });
    assert.equal(identified.status, 202);
    assert.equal(identified.body.status, 'accepted');
    assert.deepEqual(identified.body.started?.map(run => [run.flow_slug, run.workflow_id]), [[definition.slug, workflowId]]);
    assert.equal(starts.length, 1);
    assert.equal(starts[0]?.workflowId, workflowId);
    assert.equal(starts[0]?.personKey, 'cust_42');
    assert.equal(starts[0]?.cancelOnWithdrawal, true);
    assert.deepEqual((await runsFor(eventId)).rows, [{ workflow_id: workflowId, person_key: 'cust_42', cancel_on_withdrawal: true }]);
    const waiting = await stepsFor(starts[0]!.event);
    assert.equal(waiting.valid, true);
    assert.deepEqual(waiting.ids.slice(0, 3), ['validate_identity', 'identity_is_valid', 'wait_for_return']);
    for (const id of ['upsert_deal', 'enroll_followup']) assert.ok(waiting.ids.includes(id), id);

    const unmatched: Array<[string, Record<string, unknown>, string | null]> = [
      ['evt_intent_shadow_0001', { anonymous_id: 'anon_1', identity: { user_id: 'cust_42' } }, 'anon_1'],
      ['evt_intent_blank_0001', { user_id: '   ' }, null],
    ];
    for (const [event_id, identity, resolved] of unmatched) {
      const sent = await send({ event_id, ...abandoned, ...identity });
      assert.equal(sent.status, 202, event_id);
      const started = starts.at(-1);
      assert.ok(started, event_id);
      assert.equal(started.triggerEventId, event_id);
      assert.equal(started.personKey ?? null, resolved, event_id);
      assert.deepEqual((await runsFor(event_id)).rows.map(row => row.person_key), [resolved], event_id);
      const exited = await stepsFor(started.event);
      assert.equal(exited.valid, false, event_id);
      assert.deepEqual(exited.ids, ['validate_identity', 'identity_is_valid', 'skipped_invalid_identity'], event_id);
      for (const id of ['wait_for_return', 'upsert_deal', 'log_intent_signal', 'enroll_followup']) assert.equal(exited.ids.includes(id), false, `${event_id}: ${id}`);
    }
    assert.equal(starts.length, 3);

    const withdrawn = await send({ event_id: 'evt_consent_denied_0042', event_name: 'consent_updated', user_id: 'cust_42', consent: { scope: 'denied' } });
    assert.equal(withdrawn.status, 202);
    assert.deepEqual(withdrawn.body.signalled, [workflowId]);
    assert.equal(consentSignals.length, 1);
    assert.equal(consentSignals[0]?.orgId, orgId);
    assert.equal(consentSignals[0]?.workflowId, workflowId);
    assert.equal(consentSignals[0]?.personKey, 'cust_42');
    assert.equal(starts.length, 3);
  } finally {
    await pool.end();
    await admin.end();
  }
});

test('JWT mutations require both an administrator role and write scope', async () => {
  const resolver = createConsoleJwtAuthResolver({ issuerUrl: issuer, resourceUri: resource, jwks: { keys: [publicJwk] } }, { now: () => now * 1000 });
  const app = createApp({ pool: {} as never, authResolver: resolver, ingressResolver: () => null, internalAuthSecret: 'test-secret', workflowStarter: { async startWorkflow() { throw new Error('unexpected workflow'); } } });
  const paths = ['/v1/flows', '/v1/flows/example/versions', '/v1/flows/example/publish', '/v1/config/apply', '/v1/runs/run123/replay', '/v1/flows/example/webhook-token', '/v1/triggers/poll/example'];
  for (const role of ['viewer', 'member']) {
    const token = makeConsoleJwt({ iss:issuer, aud:resource, sub:'user', org_id:'test_org', org_role:role, actor_kind:'person', iat:now-30, exp:now+600, scope:'flows:read flows:write' });
    for (const path of paths) {
      const response = await app.request(path, { method:'POST', headers:{authorization:`Bearer ${token}`, 'content-type':'application/json'}, body:JSON.stringify(path.includes('config/apply') ? {dry_run:false} : {}) });
      assert.equal(response.status,403,`${role} ${path}`);
    }
    assert.equal((await app.request('/v1/flows/example/pin-data/node', {method:'PUT',headers:{authorization:`Bearer ${token}`},body:'{}'})).status,403);
    assert.equal((await app.request('/v1/flows/example/pin-data/node', {method:'DELETE',headers:{authorization:`Bearer ${token}`}})).status,403);
  }
  const statics = createStaticTokenAuthResolver({ fallback: { orgId:'org', actorId:'user' } });
  assert.deepEqual(await statics('fallback'), { orgId:'org', actorId:'user', orgRole:'admin', scopes:['flows:read','flows:write'] });
  for (const identity of [{orgId:'org',actorId:'user'}, {orgId:'org',actorId:'user',orgRole:'admin'}]) {
    const untrusted = createApp({ pool:{} as never, authResolver:()=>identity, ingressResolver:()=>null, internalAuthSecret:'secret', workflowStarter:{async startWorkflow(){throw Error('unexpected');}} });
    assert.equal((await untrusted.request('/v1/flows',{method:'POST',headers:{authorization:'Bearer token'},body:'{}'})).status,403);
  }
});

test('replay fails closed for downstream and nested effects and records override audit', async () => {
  const base = { schema:'archway.flows.definition.v1', slug:'nested-flow', title:'Nested', tenant:{connectProfileSlug:'store-primary'}, trigger:{id:'start',type:'manual'}, nodes:[{id:'nested',type:'noop'}], edges:[{from:'start',port:'out',to:'nested'}] };
  let definition: Record<string, unknown> = {};
  let inserted: unknown;
  const client = {
    async query(sql: string, args: unknown[] = []) {
      if (sql.includes('FROM fl_runs')) return {rows:[{id:'source_record',flow_id:'f',flow_version_id:'v',trigger_event_id:'e',trigger_payload_json:{input:1},person_key:null,cancel_on_withdrawal:false,flow_slug:'test-flow'}]};
      if (sql.startsWith('SELECT v.definition_json')) return {rows:[{definition_json:definition,slug:'test-flow'}]};
      if (sql.includes('fl_consume_run_quota')) return {rows:[{exceeded_metric:null,quota_limit:0,current_usage:0}]};
      if (sql.includes('SELECT DISTINCT ON')) return {rows:[]};
      if (sql.startsWith('INSERT INTO fl_runs')) { inserted = JSON.parse(String(args[7])); return {rows:[]}; }
      return {rows:[]};
    }, release() {},
  };
  const app = createApp({ pool:{connect:async()=>client} as never, authResolver:createStaticTokenAuthResolver({token:{orgId:'org',actorId:'actor'}}), ingressResolver:()=>null, internalAuthSecret:'secret', workflowStarter:{async startWorkflow(req){return {workflowId:req.workflowId,runId:'new_run'};}} });
  const replay = async (overridePolicy = false) => app.request('/v1/runs/old/replay', {method:'POST',headers:{authorization:'Bearer token','content-type':'application/json'},body:JSON.stringify({fromNodeId:'first',overridePolicy})});
  for (const unsafe of [
    {id:'unsafe',type:'connect_tool'}, {id:'unsafe',type:'connect_tool',sideEffects:'idempotent'},
    {id:'unsafe',type:'http_request',method:'POST'}, {id:'unsafe',type:'http_request',method:{$expr:'trigger.method'}},
    {id:'unsafe',type:'code'}, {id:'unsafe',type:'agent'}, {id:'unsafe',type:'approval'},
    {id:'unsafe',type:'subflow'}, {id:'unsafe',type:'for_each',body:[{id:'inner',type:'cli'}]},
    {id:'unsafe',type:'subflow',definition:{...base,nodes:[{id:'nested',type:'code'}]}},
  ]) {
    definition = {...base,nodes:[{id:'first',type:'noop'},unsafe],edges:[{from:'start',port:'out',to:'first'},{from:'first',port:'out',to:'unsafe'}]};
    const refused = await replay(); assert.equal(refused.status,409,JSON.stringify(unsafe));
    assert.equal((await refused.json() as {code:string}).code,'REPLAY_NON_IDEMPOTENT_REFUSED');
  }
  const allowed = [{id:'unsafe',type:'connect_tool',sideEffects:'none'}, {id:'unsafe',type:'http_request',method:'GET'}, {id:'unsafe',type:'subflow',definition:base}];
  for (const safe of allowed) {
    definition = {...base,nodes:[{id:'first',type:'noop'},safe],edges:[{from:'start',port:'out',to:'first'},{from:'first',port:'out',to:'unsafe'}]};
    assert.equal((await replay()).status,201,JSON.stringify(safe));
  }
  definition = {...base,nodes:[{id:'first',type:'code'}],edges:[{from:'start',port:'out',to:'first'}]};
  assert.equal((await replay(true)).status,201);
  assert.deepEqual((inserted as {_replayAudit:unknown})._replayAudit,{actorId:'actor',orgRole:'admin',sourceRunId:'source_record',fromNodeId:'first',overridePolicy:true,blockedNodes:['first']});
  const invalid = await app.request('/v1/runs/old/replay',{method:'POST',headers:{authorization:'Bearer token'},body:JSON.stringify({fromNodeId:'../bad'})});
  assert.equal(invalid.status,400);
  definition = {...base,nodes:[{id:'fork',type:'parallel'},{id:'a',type:'noop'},{id:'b',type:'noop'},{id:'join',type:'merge',mode:'wait_all_reachable'}],edges:[{from:'start',port:'out',to:'fork'},{from:'fork',port:'out',to:'a'},{from:'fork',port:'out',to:'b'},{from:'a',port:'out',to:'join'},{from:'b',port:'out',to:'join'}]};
  const mergeReplay = await app.request('/v1/runs/old/replay',{method:'POST',headers:{authorization:'Bearer token','content-type':'application/json'},body:JSON.stringify({fromNodeId:'join'})});
  assert.equal(mergeReplay.status,422);
  assert.equal((await mergeReplay.json() as {error:string}).error,'invalid_replay_node');
});

test('webhook strips unsafe headers and persists normalized status and consent metadata', async () => {
  const definition = {tenant:{connectProfileSlug:'store-primary',consentPolicy:{cancelOnWithdrawal:true}},nodes:[{id:'reply',type:'respond_to_webhook'}]};
  const updates: unknown[][] = []; const inserts: unknown[][] = [];
  let runStatus = 'succeeded'; let started: StartWorkflowRequest | undefined;
  const client = {async query(sql:string,args:unknown[] = []) {
    if (sql.startsWith('SELECT f.id,f.slug,v.id')) return {rows:[{id:'f',slug:'hook',version_id:'v',definition_json:definition,webhook_secret_ref:null}]};
    if (sql.includes('fl_consume_run_quota')) return {rows:[{exceeded_metric:null,quota_limit:0,current_usage:0}]};
    if (sql.startsWith('INSERT INTO fl_runs')) {inserts.push(args); return {rows:[{id:'row'}]};}
    if (sql.startsWith('UPDATE fl_runs')) updates.push(args);
    return {rows:[]};
  },release(){}};
  const app = createApp({pool:{query:async()=>({rows:[{org_id:'org',subscription_id:'s'}]}),connect:async()=>client} as never,authResolver:()=>null,ingressResolver:()=>null,internalAuthSecret:'secret',workflowStarter:{async startWorkflow(){throw Error('unexpected');},async startSyncWebhook(req){started=req; return {status:200,body:{ok:true},runId:'run',runStatus,headers:{'x-safe':'yes','x-forwarded-for':'spoof','set-cookie':'bad','location':'https://evil.test','access-control-allow-origin':'*','x-bad':'good\r\nbad','x-unicode':'😃','bad name':'bad','vary':'accept'}};}}});
  const response = await app.request('/v1/ingress/webhooks/token',{method:'POST',body:JSON.stringify({userId:'person'})});
  assert.equal(response.status,200); assert.equal(response.headers.get('x-safe'),'yes'); assert.equal(response.headers.get('vary'),'accept');
  assert.equal(response.headers.get('x-content-type-options'),'nosniff');
  assert.equal(response.headers.get('content-security-policy'),"default-src 'none'; sandbox");
  for (const key of ['x-forwarded-for','set-cookie','location','access-control-allow-origin','x-bad','x-unicode']) assert.equal(response.headers.get(key),null);
  assert.equal([...response.headers.keys()].includes('bad name'), false);
  assert.equal(updates[0]?.[2],'succeeded'); assert.equal(inserts[0]?.[10],'person'); assert.equal(inserts[0]?.[11],true); assert.equal(started?.personKey,'person'); assert.equal(started?.cancelOnWithdrawal,true);
  runStatus = 'completed'; await app.request('/v1/ingress/webhooks/token',{method:'POST',body:'{}'}); assert.equal(updates[1]?.[2],'failed');
});

test('simulation secrets and signed internal key boundaries fail before database access', async () => {
  const secret = 'internal-test';
  const app = createApp({pool:{} as never,authResolver:createStaticTokenAuthResolver({token:{orgId:'org',actorId:'actor'}}),ingressResolver:()=>null,internalAuthSecret:secret,nowSec:()=>now,workflowStarter:{async startWorkflow(){throw Error('unexpected');}}});
  for (const body of [{pinData:{x:{password:'secret'}}},{triggerPayload:{token:'sk_live_1234567890abcdef'}}]) assert.equal((await app.request('/v1/flows/example/simulate',{method:'POST',headers:{authorization:'Bearer token'},body:JSON.stringify(body)})).status,422);
  for (const [method,path,body,status] of [
    ['GET','/internal/state/org/poll_cursor/key','',403],
    ['GET','/internal/state/org/_schedule_outbox/daily','',403],
    ['GET',`/internal/state/org/${'a'.repeat(129)}/key`,'',400],
    ['POST',`/internal/dedupe/org/${'a'.repeat(129)}/key`,'{}',400],
  ] as const) {
    const signature = signInternalRequest(method,path,Buffer.from(body),secret,now);
    assert.equal((await app.request(path,{method,headers:{'x-archway-internal-signature':signature},...(body ? {body} : {})})).status,status);
  }
});
