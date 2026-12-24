import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { applyControlPlaneSchema, createPool, withOrgTx } from '@archwayai/flows-db';
import { canonicalizeJson, sha256Hex } from '@archwayai/flows-config';
import { verifyAgentHandoffEnvelope } from '@archwayai/flows-extensions';
import {
  TenantRateLimiter,
  createApp,
  createStaticTokenAuthResolver,
  type StartWorkflowRequest,
} from '../dist/index.js';

const handoffSecret = 'agent-handoff-hmac-secret-material-0001';
const rawToken = ['sk', 'live', 'Q'.repeat(24)].join('_');

const baseRequest = {
  targetFlowSlug: 'ticket-triage',
  senderAgent: 'planner',
  correlationId: 'corr-1',
  input: { ticketId: 't_1' },
};

const unreachablePool = {
  query: async () => { throw new Error('database must not be reached'); },
  connect: async () => { throw new Error('database must not be reached'); },
} as unknown as Pool;

test('POST /v1/agent-handoffs and archway_flows_handoff fail closed before touching the database', async () => {
  const orgA = 'org_handoff_unit';
  const tokens = {
    admin: `tok_adm_${randomUUID()}`,
    editor: `tok_ed_${randomUUID()}`,
    viewer: `tok_vw_${randomUUID()}`,
    readOnlyEditor: `tok_roe_${randomUUID()}`,
  };
  const authResolver = createStaticTokenAuthResolver({
    [tokens.admin]: { orgId: orgA, actorId: 'admin-a', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    [tokens.editor]: { orgId: orgA, actorId: 'editor-a', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    [tokens.viewer]: { orgId: orgA, actorId: 'viewer-a', orgRole: 'viewer', scopes: ['flows:read'] },
    [tokens.readOnlyEditor]: { orgId: orgA, actorId: 'roe-a', orgRole: 'editor', scopes: ['flows:read'] },
  });
  const started: StartWorkflowRequest[] = [];
  const workflowStarter = { async startWorkflow(req: StartWorkflowRequest) { started.push(req); return { workflowId: req.workflowId, runId: 'never' }; } };
  const common = {
    pool: unreachablePool,
    internalAuthSecret: 'internal_test_secret_agent_handoff_unit',
    ingressResolver: async () => null,
    authResolver,
    workflowStarter,
    callbackDnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
  };
  const unsigned = createApp(common);
  const signed = createApp({ ...common, agentHandoffHmacSecret: handoffSecret, agentHandoffKeyId: 'k1' });

  const post = async (app: ReturnType<typeof createApp>, token: string, body: unknown) => {
    const res = await app.request('/v1/agent-handoffs', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  assert.equal((await post(signed, tokens.viewer, baseRequest)).status, 403);
  assert.equal((await post(signed, tokens.readOnlyEditor, baseRequest)).status, 403);
  const unconfigured = await post(unsigned, tokens.editor, baseRequest);
  assert.equal(unconfigured.status, 503);
  assert.equal(unconfigured.body.error, 'handoff_signing_unconfigured');
  assert.equal((await post(signed, tokens.editor, '{not json')).status, 400);
  assert.equal((await post(signed, tokens.editor, { ...baseRequest, extra: true })).body.error, 'invalid_handoff_request');
  assert.equal((await post(signed, tokens.editor, { ...baseRequest, senderAgent: 'Planner' })).body.error, 'invalid_sender_agent');
  assert.equal((await post(signed, tokens.editor, { ...baseRequest, input: [] })).body.error, 'invalid_input');
  assert.equal((await post(signed, tokens.editor, { ...baseRequest, replyChannel: { kind: 'kv_mailbox', url: 'x' } })).body.error, 'invalid_reply_channel');
  const ttl = await post(signed, tokens.editor, { ...baseRequest, ttlSeconds: 86_401 });
  assert.equal(ttl.status, 400);
  assert.equal(ttl.body.error, 'invalid_ttl_seconds');
  const cycle = await post(signed, tokens.editor, { ...baseRequest, responderAgent: 'planner' });
  assert.equal(cycle.body.error, 'handoff_cycle_detected');

  const secret = await post(signed, tokens.editor, { ...baseRequest, input: { apiKey: rawToken } });
  assert.equal(secret.status, 400);
  assert.equal(secret.body.error, 'raw_secrets_forbidden');
  assert.equal(JSON.stringify(secret.body).includes(rawToken), false);

  for (const url of ['https://127.0.0.1/reply', 'https://169.254.169.254/latest/meta-data', 'https://[fd00::1]/reply', 'http://hooks.example.com/reply']) {
    const blocked = await post(signed, tokens.editor, { ...baseRequest, replyChannel: { kind: 'signed_webhook', url } });
    assert.equal(blocked.status, 422, url);
    assert.match(blocked.body.error, /^callback_/);
  }
  const rebound = await post(signed, tokens.editor, { ...baseRequest, replyChannel: { kind: 'signed_webhook', url: 'https://rebind.example.com/reply' } });
  assert.equal(rebound.status, 422);
  assert.equal(rebound.body.error, 'callback_host_forbidden');

  const badEvent = await post(signed, tokens.editor, { ...baseRequest, replyChannel: { kind: 'flow_event', eventName: 'Bad-Event' } });
  assert.equal(badEvent.status, 400);
  assert.equal(badEvent.body.error, 'invalid_reply_channel');
  const longUrl = await post(signed, tokens.editor, { ...baseRequest, replyChannel: { kind: 'signed_webhook', url: `https://hooks.example.com/${'a'.repeat(600)}` } });
  assert.equal(longUrl.status, 400);
  assert.equal(longUrl.body.error, 'invalid_reply_channel');
  assert.equal((await post(signed, tokens.editor, { ...baseRequest, responderAgent: 'Bad Agent' })).body.error, 'invalid_responder_agent');

  const limited = createApp({
    ...common,
    agentHandoffHmacSecret: handoffSecret,
    ingressRateLimiter: new TenantRateLimiter({ capacity: 1000, refillPerSec: 1000 }),
    controlPlaneRateLimiter: new TenantRateLimiter({ capacity: 2, refillPerSec: 0.0001 }),
  });
  const rpc = async (token: string, args: Record<string, unknown>) => {
    const res = await limited.request('/v1/mcp/agent', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'archway_flows_handoff', arguments: args } }),
    });
    return { status: res.status, headers: res.headers, body: (await res.json()) as any };
  };
  const ssrfArgs = { ...baseRequest, replyChannel: { kind: 'signed_webhook', url: 'https://169.254.169.254/latest' } };
  assert.equal((await rpc(tokens.viewer, ssrfArgs)).body.error.code, -32003);
  const firstMcp = await rpc(tokens.editor, ssrfArgs);
  assert.equal(firstMcp.status, 200);
  assert.equal(firstMcp.body.error.code, -32602);
  assert.equal(firstMcp.body.error.message, 'callback_host_forbidden');
  const secondHttp = await post(limited, tokens.editor, ssrfArgs);
  assert.equal(secondHttp.status, 422);
  const throttledMcp = await rpc(tokens.editor, ssrfArgs);
  assert.equal(throttledMcp.status, 429);
  assert.equal(throttledMcp.body.error, 'rate_limited');
  assert.ok(throttledMcp.headers.get('retry-after'));
  const throttledHttp = await post(limited, tokens.admin, baseRequest);
  assert.equal(throttledHttp.status, 429);
  assert.equal(throttledHttp.body.error, 'rate_limited');

  const generousIngress = createApp({
    ...common,
    agentHandoffHmacSecret: handoffSecret,
    ingressRateLimiter: new TenantRateLimiter({ capacity: 10_000, refillPerSec: 10_000 }),
  });
  const statuses: number[] = [];
  for (let i = 0; i < 61; i += 1) {
    statuses.push((await post(generousIngress, tokens.editor, { ...baseRequest, senderAgent: 'Planner' })).status);
  }
  assert.deepEqual(statuses.slice(0, 60), Array.from({ length: 60 }, () => 400));
  assert.equal(statuses[60], 429);
  assert.equal(started.length, 0);
});

test('POST /v1/agent-handoffs rejects bodies over 512 KiB with 413 without buffering the whole stream', async () => {
  const token = `tok_ed_${randomUUID()}`;
  const app = createApp({
    pool: unreachablePool,
    internalAuthSecret: 'internal_test_secret_agent_handoff_body',
    ingressResolver: async () => null,
    authResolver: createStaticTokenAuthResolver({
      [token]: { orgId: 'org_handoff_body', actorId: 'editor-a', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    agentHandoffHmacSecret: handoffSecret,
    workflowStarter: { async startWorkflow(req: StartWorkflowRequest) { return { workflowId: req.workflowId, runId: 'never' }; } },
  });
  const oversized = JSON.stringify({ ...baseRequest, input: { blob: 'x'.repeat(600 * 1024) } });
  const declared = await app.request('/v1/agent-handoffs', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(oversized)) },
    body: oversized,
  });
  assert.equal(declared.status, 413);
  assert.equal(((await declared.json()) as any).error, 'payload_too_large');

  const chunk = new Uint8Array(64 * 1024).fill(0x61);
  let pulledBytes = 0;
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulledBytes >= 16 * 1024 * 1024) {
        controller.close();
        return;
      }
      pulledBytes += chunk.length;
      controller.enqueue(chunk);
    },
  });
  const streamed = await app.request('/v1/agent-handoffs', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: endless,
    duplex: 'half',
  } as RequestInit);
  assert.equal(streamed.status, 413);
  assert.equal(((await streamed.json()) as any).error, 'payload_too_large');
  assert.ok(pulledBytes <= 512 * 1024 + 3 * chunk.length, `pulled ${pulledBytes} bytes`);
});

test('Postgres 18 API: signed agent handoffs start org-scoped runs idempotently over HTTP and MCP', async (t) => {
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

  const orgA = `org_ho_a_${randomUUID().slice(0, 8)}`;
  const orgB = `org_ho_b_${randomUUID().slice(0, 8)}`;
  const tokAdminA = `tok_ho_adm_a_${randomUUID()}`;
  const tokEditorA = `tok_ho_ed_a_${randomUUID()}`;
  const tokViewerA = `tok_ho_vw_a_${randomUUID()}`;
  const tokAdminB = `tok_ho_adm_b_${randomUUID()}`;
  const started: StartWorkflowRequest[] = [];
  const app = createApp({
    pool,
    internalAuthSecret: 'internal_test_secret_agent_handoff_pg_1',
    ingressResolver: async () => null,
    agentHandoffHmacSecret: handoffSecret,
    agentHandoffKeyId: 'handoff-k1',
    callbackDnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    authResolver: createStaticTokenAuthResolver({
      [tokAdminA]: { orgId: orgA, actorId: 'admin-a', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      [tokEditorA]: { orgId: orgA, actorId: 'editor-a', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
      [tokViewerA]: { orgId: orgA, actorId: 'viewer-a', orgRole: 'viewer', scopes: ['flows:read'] },
      [tokAdminB]: { orgId: orgB, actorId: 'admin-b', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    workflowStarter: {
      async startWorkflow(req) {
        started.push(req);
        return { workflowId: req.workflowId, runId: `trun_ho_${started.length}` };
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
  const post = async (token: string, body: unknown) => {
    const res = await app.request('/v1/agent-handoffs', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const saveAndPublish = async (token: string, definition: Record<string, unknown>) => {
    const saved = await rpc(token, 'archway_flows_save_draft', { definition, createOnly: true });
    assert.equal(saved.body.result.isError, false, JSON.stringify(saved.body));
    const pub = await rpc(token, 'archway_flows_publish', {
      slug: String(definition.slug),
      flowVersionId: saved.body.result.structuredContent.flowVersionId,
      confirm: true,
    });
    assert.equal(pub.body.result.isError, false, JSON.stringify(pub.body));
  };
  const target = {
    schema: 'archway.flows.definition.v1',
    slug: 'ticket-triage',
    title: 'Ticket triage',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  };
  await saveAndPublish(tokAdminA, target);

  const agentLoopFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'loop-triage',
    title: 'Loop triage',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{
      id: 'triage',
      type: 'agent_loop',
      instructions: 'Triage the ticket and summarize it.',
      allowedTools: ['tickets.lookup', 'orders.lookup'],
      maxTurns: 6,
      maxTokens: 8000,
      timeoutMs: 120000,
    }],
    edges: [{ from: 'start', port: 'out', to: 'triage' }],
  };
  const validated = await rpc(tokEditorA, 'archway_flows_validate', { definition: agentLoopFlow });
  assert.equal(validated.body.result.structuredContent.ok, true, JSON.stringify(validated.body));
  const loopSaved = await rpc(tokEditorA, 'archway_flows_save_draft', { definition: agentLoopFlow, createOnly: true });
  assert.equal(loopSaved.body.result.isError, false, JSON.stringify(loopSaved.body));
  const loopSim = await app.request('/v1/flows/loop-triage/simulate', {
    method: 'POST',
    headers: { authorization: `Bearer ${tokEditorA}`, 'content-type': 'application/json' },
    body: JSON.stringify({ flowVersionId: loopSaved.body.result.structuredContent.flowVersionId, triggerPayload: { ticketId: 't_1' } }),
  });
  assert.equal(loopSim.status, 200, await loopSim.clone().text());

  assert.equal((await post(tokViewerA, baseRequest)).status, 403);

  const fresh = await post(tokEditorA, { ...baseRequest, responderAgent: 'triager', idempotencyKey: 'ticket-t_1', ttlSeconds: 600 });
  assert.equal(fresh.status, 201, JSON.stringify(fresh.body));
  assert.equal(fresh.body.ok, true);
  assert.equal(fresh.body.deduplicated, false);
  assert.equal(fresh.body.signingKeyId, 'handoff-k1');
  assert.ok(fresh.body.runId);
  assert.ok(fresh.body.workflowId.startsWith(`${orgA}:ticket-triage:agent:handoff:ho-`));
  const verified = verifyAgentHandoffEnvelope(fresh.body.handoff, { hmacSecret: handoffSecret });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  assert.equal(fresh.body.handoff.orgId, orgA);
  assert.equal(fresh.body.handoff.targetFlowSlug, 'ticket-triage');
  assert.deepEqual(fresh.body.handoff.sourceAgent, { id: 'planner', kind: 'agent' });
  assert.equal(fresh.body.handoff.replyChannel.kind, 'kv_mailbox');
  assert.equal(fresh.body.handoff.replyChannel.target, `handoff:${fresh.body.handoff.handoffId}`);
  assert.equal(verifyAgentHandoffEnvelope(fresh.body.handoff, { hmacSecret: 'wrong-secret-material-0000000000' }).ok, false);
  const tampered = { ...fresh.body.handoff, input: { ticketId: 't_2' } };
  assert.equal(verifyAgentHandoffEnvelope(tampered, { hmacSecret: handoffSecret }).ok, false);
  assert.equal(started.length, 1);
  assert.deepEqual(started[0]!.event.handoff, fresh.body.handoff);
  assert.equal(started[0]!.event.responderAgent, 'triager');
  assert.equal(started[0]!.event.trigger, 'manual');

  const replay = await post(tokEditorA, { ...baseRequest, responderAgent: 'triager', idempotencyKey: 'ticket-t_1', ttlSeconds: 600 });
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.deduplicated, true);
  assert.equal(replay.body.runRecordId, fresh.body.runRecordId);
  assert.deepEqual(replay.body.handoff, fresh.body.handoff);
  assert.equal(started.length, 1);

  const reusedVariants: Array<Record<string, unknown>> = [
    { input: { ticketId: 't_2' } },
    { correlationId: 'corr-other' },
    { replyChannel: { kind: 'flow_event', eventName: 'ticket_triaged' } },
    { ttlSeconds: 900 },
    { responderAgent: 'escalator' },
  ];
  for (const variant of reusedVariants) {
    const reused = await post(tokEditorA, { ...baseRequest, responderAgent: 'triager', idempotencyKey: 'ticket-t_1', ttlSeconds: 600, ...variant });
    assert.equal(reused.status, 409, `${JSON.stringify(variant)} ${JSON.stringify(reused.body)}`);
    assert.equal(reused.body.ok, false);
    assert.equal(reused.body.error, 'idempotency_key_reused');
    assert.equal(reused.body.handoff, undefined);
  }
  const reusedMcp = await rpc(tokEditorA, 'archway_flows_handoff', { ...baseRequest, responderAgent: 'triager', idempotencyKey: 'ticket-t_1', ttlSeconds: 600, input: { ticketId: 't_9' } });
  assert.equal(reusedMcp.body.result.isError, true, JSON.stringify(reusedMcp.body));
  assert.equal(reusedMcp.body.result.structuredContent.error, 'idempotency_key_reused');
  assert.equal(started.length, 1);

  const forgedKey = 'forged-key-1';
  const forgedHandoffId = `ho-${sha256Hex(canonicalizeJson(['archway.flows.agent-handoff.id.v1', orgA, 'planner', 'ticket-triage', forgedKey])).slice(0, 40)}`;
  const forgedRequest = { ...baseRequest, idempotencyKey: forgedKey };
  const forgedFingerprint = sha256Hex(canonicalizeJson({
    senderAgent: 'planner',
    responderAgent: null,
    targetFlowSlug: 'ticket-triage',
    correlationId: 'corr-1',
    input: { ticketId: 't_1' },
    expectedOutputSchema: null,
    replyChannel: null,
    ttlSeconds: null,
  }));
  const forgedHandoff = { ...fresh.body.handoff, handoffId: forgedHandoffId, signature: 'f'.repeat(64) };
  const preSeeded = await rpc(tokAdminA, 'archway_flows_trigger_run', {
    slug: 'ticket-triage',
    mode: 'async',
    idempotencyKey: `handoff:${forgedHandoffId}`,
    payload: { handoff: forgedHandoff, handoffRequestFingerprint: forgedFingerprint },
  });
  assert.equal(preSeeded.body.result.isError, false, JSON.stringify(preSeeded.body));
  assert.equal(started.length, 2);
  const forgedReplay = await post(tokEditorA, forgedRequest);
  assert.equal(forgedReplay.status, 409, JSON.stringify(forgedReplay.body));
  assert.equal(forgedReplay.body.ok, false);
  assert.equal(forgedReplay.body.error, 'idempotency_key_reused');
  assert.equal(forgedReplay.body.handoff, undefined);
  assert.equal(JSON.stringify(forgedReplay.body).includes('f'.repeat(64)), false);

  const unsignedKey = 'forged-key-2';
  const unsignedHandoffId = `ho-${sha256Hex(canonicalizeJson(['archway.flows.agent-handoff.id.v1', orgA, 'planner', 'ticket-triage', unsignedKey])).slice(0, 40)}`;
  const { signature: _dropped, ...unsignedHandoff } = { ...fresh.body.handoff, handoffId: unsignedHandoffId };
  const preSeededUnsigned = await rpc(tokAdminA, 'archway_flows_trigger_run', {
    slug: 'ticket-triage',
    mode: 'async',
    idempotencyKey: `handoff:${unsignedHandoffId}`,
    payload: { handoff: unsignedHandoff, handoffRequestFingerprint: forgedFingerprint },
  });
  assert.equal(preSeededUnsigned.body.result.isError, false, JSON.stringify(preSeededUnsigned.body));
  const unsignedReplay = await post(tokEditorA, { ...baseRequest, idempotencyKey: unsignedKey });
  assert.equal(unsignedReplay.status, 409, JSON.stringify(unsignedReplay.body));
  assert.equal(unsignedReplay.body.error, 'idempotency_key_reused');
  assert.equal(unsignedReplay.body.handoff, undefined);
  const baselineStarts = started.length;

  const auditRows = await withOrgTx(pool, orgA, client =>
    client.query<{ metadata_json: Record<string, unknown>; resource_id: string }>(
      "SELECT metadata_json, resource_id FROM fl_audit_log WHERE action='agent_handoff.dispatched'",
    ),
  );
  assert.equal(auditRows.rows.length, 1);
  assert.equal(auditRows.rows[0]!.resource_id, fresh.body.runRecordId);
  assert.deepEqual(auditRows.rows[0]!.metadata_json, {
    handoff_id: fresh.body.handoff.handoffId,
    correlation_id: 'corr-1',
    target_flow_slug: 'ticket-triage',
    envelope_digest: fresh.body.handoff.envelopeDigest,
    sender_agent: 'planner',
    reply_channel_kind: 'kv_mailbox',
    reply_host: null,
    signing_key_id: 'handoff-k1',
    has_idempotency_key: true,
  });
  assert.equal(JSON.stringify(auditRows.rows[0]!.metadata_json).includes('t_1'), false);

  const adminWebhook = await post(tokAdminA, {
    ...baseRequest,
    correlationId: 'corr-2',
    expectedOutputSchema: { type: 'object', properties: { summary: { type: 'string' } } },
    replyChannel: { kind: 'signed_webhook', url: 'https://hooks.example.com/reply' },
  });
  assert.equal(adminWebhook.status, 201, JSON.stringify(adminWebhook.body));
  assert.equal(adminWebhook.body.handoff.replyChannel.kind, 'signed_webhook');
  assert.equal(adminWebhook.body.handoff.replyChannel.target, 'https://hooks.example.com/reply');
  assert.ok(verifyAgentHandoffEnvelope(adminWebhook.body.handoff, { hmacSecret: handoffSecret }).ok);
  assert.equal(started.length, baselineStarts + 1);
  const webhookAudit = await withOrgTx(pool, orgA, client =>
    client.query<{ metadata_json: Record<string, unknown>; actor_role: string }>(
      "SELECT metadata_json, actor_role FROM fl_audit_log WHERE action='agent_handoff.dispatched' AND resource_id=$1",
      [adminWebhook.body.runRecordId],
    ),
  );
  assert.equal(webhookAudit.rows.length, 1);
  assert.equal(webhookAudit.rows[0]!.metadata_json.reply_host, 'hooks.example.com');
  assert.equal(webhookAudit.rows[0]!.actor_role, 'admin');
  assert.equal(JSON.stringify(webhookAudit.rows[0]!.metadata_json).includes('/reply'), false);

  const crossOrg = await post(tokAdminB, { ...baseRequest, correlationId: 'corr-3' });
  assert.equal(crossOrg.status, 404, JSON.stringify(crossOrg.body));
  assert.equal(crossOrg.body.error, 'not_found');
  const unpublished = await post(tokEditorA, { ...baseRequest, targetFlowSlug: 'loop-triage' });
  assert.equal(unpublished.status, 409, JSON.stringify(unpublished.body));
  assert.equal(started.length, baselineStarts + 1);

  const mcpViewer = await rpc(tokViewerA, 'archway_flows_handoff', baseRequest);
  assert.equal(mcpViewer.body.error.code, -32003);
  const mcp = await rpc(tokEditorA, 'archway_flows_handoff', {
    ...baseRequest,
    correlationId: 'corr-4',
    replyChannel: { kind: 'flow_event', eventName: 'ticket_triaged' },
  });
  assert.equal(mcp.body.result.isError, false, JSON.stringify(mcp.body));
  const structured = mcp.body.result.structuredContent;
  assert.equal(structured.deduplicated, false);
  assert.equal(structured.handoff.replyChannel.target, 'flow_event:ticket_triaged');
  assert.ok(verifyAgentHandoffEnvelope(structured.handoff, { hmacSecret: handoffSecret }).ok);
  assert.equal(started.length, baselineStarts + 2);
  assert.deepEqual(started[started.length - 1]!.event.handoff, structured.handoff);

  await withOrgTx(pool, orgA, client =>
    client.query("UPDATE fl_runs SET status='failed', finished_at=now() WHERE id=$1", [fresh.body.runRecordId]),
  );
  const auditBefore = await withOrgTx(pool, orgA, client =>
    client.query("SELECT 1 FROM fl_audit_log WHERE action='agent_handoff.dispatched'"),
  );
  const failedReplay = await post(tokEditorA, { ...baseRequest, responderAgent: 'triager', idempotencyKey: 'ticket-t_1', ttlSeconds: 600 });
  assert.equal(failedReplay.status, 503, JSON.stringify(failedReplay.body));
  assert.equal(failedReplay.body.ok, false);
  assert.equal(failedReplay.body.error, 'workflow_start_failed');
  assert.equal(failedReplay.body.handoff, undefined);
  const auditAfter = await withOrgTx(pool, orgA, client =>
    client.query("SELECT 1 FROM fl_audit_log WHERE action='agent_handoff.dispatched'"),
  );
  assert.equal(auditAfter.rows.length, auditBefore.rows.length);
});
