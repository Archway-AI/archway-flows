import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { buildFlowsConfigEnvelope } from '@archwayai/flows-config';
import { applyControlPlaneSchema, createPool, withOrgTx } from '@archwayai/flows-db';
import { TOP25_CONNECTOR_PACK, TOP25_STARTER_TEMPLATES, exportTop25ConnectTools } from '@archwayai/flows-extensions';
import {
  WorkflowBridgeError,
  createApp,
  createStaticTokenAuthResolver,
  signInternalOrgRequest,
  signInternalRequest,
  signWebhookBody,
  type DecisionSignalRequest,
  type EventSignalRequest,
  type SyncScheduleRequest,
} from '../dist/index.js';

const url = process.env.FLOWS_TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://flows_admin:flows_dev_password@127.0.0.1:15439/archway_flows_dev';
const appPassword = process.env.FLOWS_TEST_APP_PASSWORD ?? 'flows_test_app_password_2026';
const required = process.env.FLOWS_REQUIRE_PG === '1' || Boolean(process.env.FLOWS_TEST_DATABASE_URL);

test('GET /v1/connectors returns curated Top-25 catalog with category and query filters', async () => {
  const app = createApp({
    pool: { connect: async () => { throw new Error('unused'); } } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      viewer: { orgId: 'org_cat', actorId: 'vw_1', orgRole: 'viewer', scopes: ['flows:read'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'int-secret',
    workflowStarter: { async startWorkflow() { throw new Error('unused'); } },
  });

  const allRes = await app.request('/v1/connectors', { headers: { authorization: 'Bearer viewer' } });
  assert.equal(allRes.status, 200);
  const allBody = (await allRes.json()) as {
    ok: boolean;
    count: number;
    connectors: unknown[];
    tools: unknown[];
    templates: unknown[];
  };
  assert.equal(allBody.ok, true);
  assert.equal(allBody.count, TOP25_CONNECTOR_PACK.length);
  assert.equal(allBody.tools.length, exportTop25ConnectTools().length);
  assert.equal(allBody.templates.length, TOP25_STARTER_TEMPLATES.length);

  const payRes = await app.request('/v1/connectors?category=payments&q=stripe', {
    headers: { authorization: 'Bearer viewer' },
  });
  assert.equal(payRes.status, 200);
  const payBody = (await payRes.json()) as { count: number; connectors: Array<{ slug: string }> };
  assert.equal(payBody.count, 1);
  assert.equal(payBody.connectors[0]?.slug, 'stripe');

  const badRes = await app.request('/v1/connectors?category=invalid_cat', {
    headers: { authorization: 'Bearer viewer' },
  });
  assert.equal(badRes.status, 400);
});

test('Wave 5.3 polling auto-schedules, internal poll HMAC, form/chat ingress, and mid-flow human resume under Postgres 18 FORCE RLS', async t => {
  const adminPool = createPool(url);
  try {
    await adminPool.query('SELECT 1');
  } catch (error) {
    await adminPool.end();
    if (required) throw error;
    t.skip('Postgres unavailable for Wave 5.3 RLS test');
    return;
  }

  let appPool: Pool | null = null;
  try {
    await applyControlPlaneSchema(adminPool, { appPassword });
    const parsedUrl = new URL(url);
    parsedUrl.username = 'flows_app';
    parsedUrl.password = appPassword;
    appPool = createPool(parsedUrl.toString());

    const orgA = `org_w53_a_${randomUUID().slice(0, 8)}`;
    const orgB = `org_w53_b_${randomUUID().slice(0, 8)}`;
    const internalSecret = 'w53-internal-secret-0123456789';
    const humanSecret = 'w53-human-resume-secret-9876543210';
    const formHmacSecret = 'w53-form-hmac-secret-abcdef';

    const syncedSchedules: SyncScheduleRequest[] = [];
    const deletedSchedules: Array<{ orgId: string; scheduleId: string }> = [];
    const startedWorkflows: Array<{ workflowId: string; orgId: string; event: Record<string, unknown>; personKey?: string }> = [];
    const eventSignals: EventSignalRequest[] = [];
    const decisionSignals: DecisionSignalRequest[] = [];
    const failScheduleIds = new Set<string>();
    const failDeleteScheduleIds = new Set<string>();
    let failNextStart = false;
    let pollSourceHook: ((cursor: string | null) => Promise<void>) | null = null;
    let nowSec = 1_760_000_000;

    const listTop25ConnectTools = async () => ({
      liveAvailable: true as const,
      tools: exportTop25ConnectTools().map(tool => ({
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        inputSchema: tool.inputSchema,
        ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
        schemaHash: tool.schemaHash,
      })),
      skippedCount: 0,
      truncated: false,
    });

    const app = createApp({
      pool: appPool,
      nowSec: () => nowSec,
      authResolver: createStaticTokenAuthResolver({
        adminA: { orgId: orgA, actorId: 'adm_a', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
        viewerA: { orgId: orgA, actorId: 'vw_a', orgRole: 'viewer', scopes: ['flows:read'] },
        adminB: { orgId: orgB, actorId: 'adm_b', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      }),
      ingressResolver: () => null,
      webhookSecretResolver: (ref) => (ref === 'vault:forms/hmac' ? formHmacSecret : null),
      internalAuthSecret: internalSecret,
      humanInputTokenSecret: humanSecret,
      pollSource: async ({ cursor }) => {
        if (pollSourceHook) {
          const hook = pollSourceHook;
          pollSourceHook = null;
          await hook(cursor);
        }
        return {
          items: [{ key: `backfill_${cursor ?? 'start'}`, payload: { id: `bf_${cursor ?? 'start'}` } }],
          nextCursor: `after_${cursor ?? 'start'}`,
        };
      },
      workflowStarter: {
        async startWorkflow(req) {
          if (failNextStart) {
            failNextStart = false;
            throw Object.assign(new Error('bridge unavailable'), { confirmedNotStarted: true });
          }
          startedWorkflows.push({
            workflowId: req.workflowId,
            orgId: req.orgId,
            event: req.event,
            ...(req.personKey ? { personKey: req.personKey } : {}),
          });
          return { workflowId: req.workflowId, runId: `run_${randomUUID()}`, alreadyExists: false };
        },
        async startSyncWebhook(req) {
          startedWorkflows.push({
            workflowId: req.workflowId,
            orgId: req.orgId,
            event: req.event,
            ...(req.personKey ? { personKey: req.personKey } : {}),
          });
          return {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'cache-control': 'public, max-age=3600',
              'x-custom-reply': 'ok',
              'set-cookie': 'dropped=1',
            },
            body: { ok: true, echo: req.event },
            workflowId: req.workflowId,
            runId: `sync_${randomUUID()}`,
            alreadyExists: false,
            runStatus: 'succeeded',
          };
        },
        async syncSchedule(req) {
          if (failScheduleIds.has(req.scheduleId)) {
            throw new Error(`bridge rejected ${req.scheduleId}`);
          }
          syncedSchedules.push(req);
        },
        async deleteSchedule(orgId, scheduleId) {
          if (failDeleteScheduleIds.has(scheduleId)) {
            throw new Error(`bridge rejected delete ${scheduleId}`);
          }
          deletedSchedules.push({ orgId, scheduleId });
        },
        async signalEvent(req) { eventSignals.push(req); },
        async signalDecision(req) { decisionSignals.push(req); },
        listConnectTools: listTop25ConnectTools,
      },
    });

    const authA = { authorization: 'Bearer adminA', 'content-type': 'application/json' };
    const authB = { authorization: 'Bearer adminB', 'content-type': 'application/json' };
    const stripePin = exportTop25ConnectTools().find(item => item.name === 'stripe_list_disputes')!.schemaHash;

    // 1. Publish a durable polling flow and verify poll.<slug> Temporal schedule auto-sync
    const pollDef = {
      schema: 'archway.flows.definition.v1',
      slug: 'stripe-disputes-poll',
      title: 'Stripe Disputes Poll',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: {
        id: 'poll_start',
        type: 'poll',
        intervalSec: 120,
        source: {
          kind: 'connect_tool',
          tool: 'stripe_list_disputes',
          schemaHash: stripePin,
          cursorParam: 'starting_after',
          sideEffects: 'none',
        },
        itemsPath: 'disputes',
        cursorPath: 'next_cursor',
        dedupeKeyPath: 'dispute_id',
        maxItemsPerPoll: 25,
      },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'poll_start', port: 'out', to: 'done' }],
    };

    const createPollRes = await app.request('/v1/flows', { method: 'POST', headers: authA, body: JSON.stringify({ slug: pollDef.slug, title: pollDef.title }) });
    assert.equal(createPollRes.status, 201);
    const { id: pollFlowId } = (await createPollRes.json()) as { id: string };
    // M3 + H11: default API validator rejects invalid static args, mutating Top-25 tools (with otherwise valid poll config), and unknown tools
    const badPollArgDef = {
      ...pollDef,
      trigger: { ...pollDef.trigger, source: { ...pollDef.trigger.source, args: { limit: 0 } } },
    };
    const badVerRes = await app.request(`/v1/flows/${pollDef.slug}/versions`, { method: 'POST', headers: authA, body: JSON.stringify(badPollArgDef) });
    assert.equal(badVerRes.status, 422);
    const refundTool = exportTop25ConnectTools().find(item => item.name === 'stripe_create_refund')!;
    const mutatingPollDef = {
      ...pollDef,
      trigger: {
        id: 'poll_start',
        type: 'poll',
        intervalSec: 120,
        source: {
          kind: 'connect_tool',
          tool: refundTool.name,
          schemaHash: refundTool.schemaHash,
          args: { payment_intent_id: 'pi_123', amount_cents: 500 },
          sideEffects: 'none',
        },
        itemsPath: 'items',
        dedupeKeyPath: 'id',
      },
    };
    const mutatingVerRes = await app.request(`/v1/flows/${pollDef.slug}/versions`, { method: 'POST', headers: authA, body: JSON.stringify(mutatingPollDef) });
    assert.equal(mutatingVerRes.status, 422);
    const mutatingVerJson = (await mutatingVerRes.json()) as { findings: Array<{ rule: string; path: string }> };
    assert.ok(mutatingVerJson.findings.some(f => f.rule === 'INVALID_POLL_TRIGGER' && f.path === '$.trigger.source.tool'));
    assert.ok(mutatingVerJson.findings.every(f => f.rule === 'INVALID_POLL_TRIGGER'));

    const unknownToolPollDef = {
      ...mutatingPollDef,
      trigger: {
        ...mutatingPollDef.trigger,
        source: {
          kind: 'connect_tool',
          tool: 'untrusted_unknown_mutator',
          schemaHash: refundTool.schemaHash,
          args: {},
          sideEffects: 'none',
        },
      },
    };
    const unknownVerRes = await app.request(`/v1/flows/${pollDef.slug}/versions`, { method: 'POST', headers: authA, body: JSON.stringify(unknownToolPollDef) });
    assert.equal(unknownVerRes.status, 422);
    const unknownVerJson = (await unknownVerRes.json()) as { findings: Array<{ rule: string; path: string }> };
    assert.ok(unknownVerJson.findings.some(f => f.rule === 'UNKNOWN_TOOL' && f.path === '$.trigger.source.tool'));

    // Static poll args reject empty/oversized Slack channel and $expr templates at publish/version time
    const slackTool = exportTop25ConnectTools().find(item => item.name === 'slack_list_channel_messages')!;
    for (const badArgs of [{ channel: '' }, { channel: 'x'.repeat(65) }, { channel: { $expr: 'vars.channel' } }]) {
      const badSlackDef = {
        ...pollDef,
        trigger: {
          id: 'poll_start',
          type: 'poll',
          intervalSec: 120,
          source: { kind: 'connect_tool', tool: slackTool.name, schemaHash: slackTool.schemaHash, args: badArgs, sideEffects: 'none' },
          itemsPath: 'messages',
          dedupeKeyPath: 'ts',
        },
      };
      const badSlackRes = await app.request(`/v1/flows/${pollDef.slug}/versions`, { method: 'POST', headers: authA, body: JSON.stringify(badSlackDef) });
      assert.equal(badSlackRes.status, 422, JSON.stringify(badArgs));
      assert.ok(((await badSlackRes.json()) as { findings: Array<{ rule: string }> }).findings.some(f => f.rule === 'INVALID_ARGUMENTS'));
    }
    // Single-record shopify_get_order and cursorParam colliding with static args rejected at version/publish time
    const singleGetTool = exportTop25ConnectTools().find(item => item.name === 'shopify_get_order')!;
    const singleGetPollRes = await app.request(`/v1/flows/${pollDef.slug}/versions`, {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        ...pollDef,
        trigger: {
          id: 'poll_start',
          type: 'poll',
          intervalSec: 120,
          source: { kind: 'connect_tool', tool: singleGetTool.name, schemaHash: singleGetTool.schemaHash, args: { order_id: 'ord_1' }, sideEffects: 'none' },
          itemsPath: 'orders',
          dedupeKeyPath: 'order_id',
        },
      }),
    });
    assert.equal(singleGetPollRes.status, 422);
    assert.ok(((await singleGetPollRes.json()) as { findings: Array<{ rule: string; path: string }> }).findings.some(f => f.rule === 'INVALID_POLL_TRIGGER' && f.path === '$.trigger.itemsPath'));

    const ghCheckTool = exportTop25ConnectTools().find(item => item.name === 'github_list_pull_requests')!;
    const cursorCollisionRes = await app.request(`/v1/flows/${pollDef.slug}/versions`, {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        ...pollDef,
        trigger: {
          id: 'poll_start',
          type: 'poll',
          intervalSec: 120,
          source: { kind: 'connect_tool', tool: ghCheckTool.name, schemaHash: ghCheckTool.schemaHash, args: { repo: 'archway/repo-a' }, cursorParam: 'repo', sideEffects: 'none' },
          itemsPath: 'pull_requests',
          cursorPath: 'next_cursor',
          dedupeKeyPath: 'number',
        },
      }),
    });
    assert.equal(cursorCollisionRes.status, 422);
    assert.ok(((await cursorCollisionRes.json()) as { findings: Array<{ rule: string; path: string }> }).findings.some(f => f.rule === 'INVALID_POLL_TRIGGER' && f.path === '$.trigger.source.cursorParam'));
    const createPollVerRes = await app.request(`/v1/flows/${pollDef.slug}/versions`, { method: 'POST', headers: authA, body: JSON.stringify(pollDef) });
    assert.equal(createPollVerRes.status, 201);
    const { id: pollVersionId } = (await createPollVerRes.json()) as { id: string };
    assert.equal((await app.request(`/v1/flows/${pollDef.slug}/publish`, { method: 'POST', headers: authA, body: '{}' })).status, 200);
    assert.equal(syncedSchedules.length, 1);
    assert.equal(syncedSchedules[0]?.scheduleId, 'poll.stripe-disputes-poll');
    assert.equal(syncedSchedules[0]?.intervalSec, 120);

    // 2. Internal poll cursor & batch endpoints enforce per-org HMAC subkey + FORCE RLS + version pin + CAS revision + non-advancing cursor on 503
    const cursorPath = `/internal/triggers/poll/${orgA}/${pollDef.slug}/cursor`;
    const cursorReqBody = JSON.stringify({ flowId: pollFlowId, flowVersionId: pollVersionId });
    assert.equal((await app.request(cursorPath, { method: 'POST', body: cursorReqBody })).status, 401);
    // Legacy master-key signature rejected
    const legacySig = signInternalRequest('POST', cursorPath, cursorReqBody, internalSecret, nowSec);
    assert.equal(
      (await app.request(cursorPath, { method: 'POST', headers: { 'content-type': 'application/json', 'x-archway-internal-signature': legacySig, 'x-archway-org-id': orgA }, body: cursorReqBody })).status,
      401,
    );
    // Cross-org subkey or missing/mismatched org header rejected
    const orgASubkeySig = signInternalOrgRequest('POST', cursorPath, cursorReqBody, internalSecret, orgA, nowSec);
    const orgBSubkeySig = signInternalOrgRequest('POST', cursorPath, cursorReqBody, internalSecret, orgB, nowSec);
    assert.equal(
      (await app.request(cursorPath, { method: 'POST', headers: { 'content-type': 'application/json', 'x-archway-internal-signature': orgBSubkeySig, 'x-archway-org-id': orgA }, body: cursorReqBody })).status,
      401,
    );
    assert.equal(
      (await app.request(cursorPath, { method: 'POST', headers: { 'content-type': 'application/json', 'x-archway-internal-signature': orgASubkeySig }, body: cursorReqBody })).status,
      401,
    );
    assert.equal(
      (await app.request(cursorPath, { method: 'POST', headers: { 'content-type': 'application/json', 'x-archway-internal-signature': orgASubkeySig, 'x-archway-org-id': orgB }, body: cursorReqBody })).status,
      401,
    );
    // Superseded flowVersionId rejected with 409
    const staleVerBody = JSON.stringify({ flowId: pollFlowId, flowVersionId: randomUUID() });
    assert.equal(
      (await app.request(cursorPath, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-archway-internal-signature': signInternalOrgRequest('POST', cursorPath, staleVerBody, internalSecret, orgA, nowSec),
          'x-archway-org-id': orgA,
        },
        body: staleVerBody,
      })).status,
      409,
    );
    const okCursorRes = await app.request(cursorPath, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-archway-internal-signature': orgASubkeySig, 'x-archway-org-id': orgA },
      body: cursorReqBody,
    });
    assert.equal(okCursorRes.status, 200);
    const initialCursorJson = (await okCursorRes.json()) as { cursor: string | null; revision: number };
    assert.equal(initialCursorJson.cursor, null);
    assert.equal(initialCursorJson.revision, 0);

    // Cross-org cursor read returns 404 under FORCE RLS
    const orgBCursorPath = `/internal/triggers/poll/${orgB}/${pollDef.slug}/cursor`;
    const orgBCursorBody = JSON.stringify({ flowId: pollFlowId, flowVersionId: pollVersionId });
    const orgBSig = signInternalOrgRequest('POST', orgBCursorPath, orgBCursorBody, internalSecret, orgB, nowSec);
    assert.equal(
      (await app.request(orgBCursorPath, { method: 'POST', headers: { 'content-type': 'application/json', 'x-archway-internal-signature': orgBSig, 'x-archway-org-id': orgB }, body: orgBCursorBody })).status,
      404,
    );

    // Transient startWorkflow failure returns 503 and does NOT advance cursor or revision
    const batchPath = `/internal/triggers/poll/${orgA}/${pollDef.slug}`;
    failNextStart = true;
    const failBody = JSON.stringify({
      flowId: pollFlowId,
      flowVersionId: pollVersionId,
      expectedRevision: 0,
      items: [{ key: 'dp_1', payload: { dispute_id: 'dp_1' } }],
      nextCursor: 'cur_fail',
    });
    const failRes = await app.request(batchPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-archway-org-id': orgA,
        'x-archway-internal-signature': signInternalOrgRequest('POST', batchPath, failBody, internalSecret, orgA, nowSec),
      },
      body: failBody,
    });
    assert.equal(failRes.status, 503);
    const stillNullCursor = await app.request(cursorPath, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-archway-internal-signature': orgASubkeySig, 'x-archway-org-id': orgA },
      body: cursorReqBody,
    });
    const stillNullJson = (await stillNullCursor.json()) as { cursor: string | null; revision: number };
    assert.equal(stillNullJson.cursor, null);
    assert.equal(stillNullJson.revision, 0);

    // Retry succeeds, advances cursor & revision, stale expectedRevision returns 409, and replay deduplicates via fl_dedupe_keys
    const okBody = JSON.stringify({
      flowId: pollFlowId,
      flowVersionId: pollVersionId,
      expectedRevision: 0,
      items: [{ key: 'dp_1', payload: { dispute_id: 'dp_1' } }],
      nextCursor: 'cur_1',
    });
    const okBatchRes = await app.request(batchPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-archway-org-id': orgA,
        'x-archway-internal-signature': signInternalOrgRequest('POST', batchPath, okBody, internalSecret, orgA, nowSec),
      },
      body: okBody,
    });
    assert.equal(okBatchRes.status, 202);
    const okBatchJson = (await okBatchRes.json()) as { cursor: string; revision: number; started: unknown[]; duplicates: unknown[] };
    assert.equal(okBatchJson.cursor, 'cur_1');
    assert.equal(okBatchJson.revision, 1);
    assert.equal(okBatchJson.started.length, 1);
    assert.equal(okBatchJson.duplicates.length, 0);

    // Stale expectedRevision=0 fails CAS with 409 poll_cursor_conflict
    const staleCasRes = await app.request(batchPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-archway-org-id': orgA,
        'x-archway-internal-signature': signInternalOrgRequest('POST', batchPath, okBody, internalSecret, orgA, nowSec),
      },
      body: okBody,
    });
    assert.equal(staleCasRes.status, 409);
    assert.equal(((await staleCasRes.json()) as { error: string }).error, 'poll_cursor_conflict');

    const dupBody = JSON.stringify({
      flowId: pollFlowId,
      flowVersionId: pollVersionId,
      expectedRevision: 1,
      items: [{ key: 'dp_1', payload: { dispute_id: 'dp_1' } }],
      nextCursor: 'cur_1',
    });
    const dupBatchRes = await app.request(batchPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-archway-org-id': orgA,
        'x-archway-internal-signature': signInternalOrgRequest('POST', batchPath, dupBody, internalSecret, orgA, nowSec),
      },
      body: dupBody,
    });
    assert.equal(dupBatchRes.status, 202);
    const dupBatchJson = (await dupBatchRes.json()) as { started: unknown[]; duplicates: unknown[]; revision: number };
    assert.equal(dupBatchJson.started.length, 0);
    assert.equal(dupBatchJson.duplicates.length, 1);
    assert.equal(dupBatchJson.revision, 2);

    // Backfill with cursorOverride invokes pollSource from overridden cursor, bumps revision, and writes poll.triggered audit entry
    const backfillRes = await app.request(`/v1/triggers/poll/${pollDef.slug}`, {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({ cursorOverride: 'hist_2025' }),
    });
    assert.equal(backfillRes.status, 202);
    const backfillJson = (await backfillRes.json()) as { cursor: string; revision: number; started: Array<{ key: string }> };
    assert.equal(backfillJson.cursor, 'after_hist_2025');
    assert.equal(backfillJson.revision, 3);
    assert.equal(backfillJson.started[0]?.key, 'backfill_hist_2025');

    // H8 + H12: ordinary manual poll races with concurrent cursorOverride -> slow manual poll fails CAS 409 BEFORE starting any workflow
    const startsBeforeRace = startedWorkflows.length;
    pollSourceHook = async () => {
      const overrideRes = await app.request(`/v1/triggers/poll/${pollDef.slug}`, {
        method: 'POST',
        headers: authA,
        body: JSON.stringify({ cursorOverride: 'override_wins', items: [], nextCursor: 'override_wins' }),
      });
      assert.equal(overrideRes.status, 202);
    };
    const racedManualRes = await app.request(`/v1/triggers/poll/${pollDef.slug}`, {
      method: 'POST',
      headers: authA,
      body: '{}',
    });
    assert.equal(racedManualRes.status, 409);
    assert.equal(((await racedManualRes.json()) as { error: string }).error, 'poll_cursor_conflict');
    assert.equal(startedWorkflows.length, startsBeforeRace);
    const afterRaceCursorRes = await app.request(cursorPath, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-archway-internal-signature': orgASubkeySig, 'x-archway-org-id': orgA },
      body: cursorReqBody,
    });
    const afterRaceCursorJson = (await afterRaceCursorRes.json()) as { cursor: string; revision: number };
    assert.equal(afterRaceCursorJson.cursor, 'override_wins');

    // Internal poll endpoints require flowId, flowVersionId (and expectedRevision on batch)
    for (const badCursorBody of ['{}', JSON.stringify({ flowId: pollFlowId }), JSON.stringify({ flowVersionId: pollVersionId })]) {
      const badCursorRes = await app.request(cursorPath, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-archway-org-id': orgA,
          'x-archway-internal-signature': signInternalOrgRequest('POST', cursorPath, badCursorBody, internalSecret, orgA, nowSec),
        },
        body: badCursorBody,
      });
      assert.equal(badCursorRes.status, 400, badCursorBody);
    }
    const batchPathPreCheck = `/internal/triggers/poll/${orgA}/${pollDef.slug}`;
    for (const badBatchBody of [
      JSON.stringify({ flowId: pollFlowId, expectedRevision: 0, items: [] }),
      JSON.stringify({ flowVersionId: pollVersionId, expectedRevision: 0, items: [] }),
      JSON.stringify({ flowId: pollFlowId, flowVersionId: pollVersionId, items: [] }),
    ]) {
      const badBatchRes = await app.request(batchPathPreCheck, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-archway-org-id': orgA,
          'x-archway-internal-signature': signInternalOrgRequest('POST', batchPathPreCheck, badBatchBody, internalSecret, orgA, nowSec),
        },
        body: badBatchBody,
      });
      assert.equal(badBatchRes.status, 400, badBatchBody);
    }

    // H12 atomic reservation: verify single-tx locking (no preflight unlock gap) + live Postgres competing-lock serialization
    const txHistory: string[][] = [];
    let activeClaimBackendPid: number | null = null;
    const basePool = appPool;
    const instrumentedPool = Object.create(basePool) as typeof basePool;
    instrumentedPool.connect = (async () => {
      const realClient = await basePool.connect();
      const origQuery = realClient.query.bind(realClient);
      const pidRes = await origQuery('SELECT pg_backend_pid() AS pid');
      const clientPid = Number((pidRes.rows[0] as { pid: number }).pid);
      let currentTx: string[] | null = null;
      realClient.query = (async (sql: unknown, params?: unknown) => {
        const text = typeof sql === 'string' ? sql : '';
        if (text === 'BEGIN') {
          currentTx = [];
          txHistory.push(currentTx);
        } else if (currentTx) {
          currentTx.push(text);
        }
        if (text.includes('pg_advisory_xact_lock') || text.includes('FOR SHARE OF f')) {
          activeClaimBackendPid = clientPid;
        }
        const res = params !== undefined ? await origQuery(sql as never, params as never) : await origQuery(sql as never);
        if (text === 'COMMIT' || text === 'ROLLBACK') {
          currentTx = null;
        }
        return res;
      }) as typeof realClient.query;
      const origRelease = realClient.release.bind(realClient);
      realClient.release = ((err?: Error | boolean) => {
        realClient.query = origQuery as typeof realClient.query;
        realClient.release = origRelease;
        return origRelease(err);
      }) as typeof realClient.release;
      return realClient;
    }) as typeof basePool.connect;
    const instrumentedApp = createApp({
      pool: instrumentedPool,
      authResolver: createStaticTokenAuthResolver({
        adminA: { orgId: orgA, actorId: 'adm_a', orgRole: 'admin', scopes: ['flows:read', 'flows:write', 'flows:audit:export'] },
      }),
      ingressResolver: () => null,
      internalAuthSecret: internalSecret,
      humanInputTokenSecret: humanSecret,
      nowSec: () => nowSec,
      workflowStarter: {
        async startWorkflow(req) {
          startedWorkflows.push({ workflowId: req.workflowId, orgId: req.orgId, event: req.event });
          return { workflowId: req.workflowId, runId: `trun_${startedWorkflows.length}` };
        },
      },
    });

    // Atomicity check: successful admission validates lock + fl_flows + fl_state_kv in the EXACT same transaction as INSERT INTO fl_runs
    txHistory.length = 0;
    const atomicCheckBody = JSON.stringify({
      flowId: pollFlowId,
      flowVersionId: pollVersionId,
      expectedRevision: afterRaceCursorJson.revision,
      items: [{ key: 'atomic_check_key', payload: { dispute_id: 'atomic_check_key' } }],
      nextCursor: 'cur_atomic',
    });
    const atomicCheckRes = await instrumentedApp.request(batchPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-archway-org-id': orgA,
        'x-archway-internal-signature': signInternalOrgRequest('POST', batchPath, atomicCheckBody, internalSecret, orgA, nowSec),
      },
      body: atomicCheckBody,
    });
    assert.equal(atomicCheckRes.status, 202);
    const claimTx = txHistory.find(tx => tx.some(q => q.includes('INSERT INTO fl_runs')));
    assert.ok(claimTx, 'expected an INSERT INTO fl_runs transaction');
    const lockIdx = claimTx.findIndex(q => q.includes('pg_advisory_xact_lock'));
    const flowShareIdx = claimTx.findIndex(q => q.includes('FOR SHARE OF f'));
    const cursorShareIdx = claimTx.findIndex(q => q.includes("namespace='poll_cursor'") && q.includes('FOR SHARE'));
    const insertRunIdx = claimTx.findIndex(q => q.includes('INSERT INTO fl_runs'));
    assert.ok(lockIdx >= 0 && flowShareIdx > lockIdx && cursorShareIdx > flowShareIdx && insertRunIdx > cursorShareIdx, JSON.stringify(claimTx));
    // No separate preflight transaction between state load and claim
    const claimTxPos = txHistory.indexOf(claimTx);
    assert.equal(claimTxPos, 1, `expected claim tx immediately after initial state load, got index ${claimTxPos}`);

    // Real Postgres competing lock A: observe exact claim backend PID blocked by exact holder PID via pg_blocking_pids(pid) before committing -> 409, 0 starts, 0 dedupe
    const waitForExactPostgresBlocker = async (getWaiterPid: () => number | null, blockerPid: number, timeoutMs = 5000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const waiterPid = getWaiterPid();
        if (waiterPid !== null) {
          const res = await adminPool.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE state='active' AND wait_event_type='Lock' AND pid=$1 AND $2 = ANY(pg_blocking_pids(pid))",
            [waiterPid, blockerPid],
          );
          if ((res.rows[0]?.n ?? 0) >= 1) return;
        }
        await new Promise(r => setTimeout(r, 10));
      }
      throw new Error(`Timed out waiting for Postgres backend ${getWaiterPid()} to be blocked by PID ${blockerPid}`);
    };
    const revAfterAtomic = afterRaceCursorJson.revision + 1;
    const startsBeforeCompeteA = startedWorkflows.length;
    activeClaimBackendPid = null;
    let releaseCursorHolder!: () => void;
    let cursorHolderDone!: Promise<void>;
    const cursorHolderPid = await new Promise<number>(resolve => {
      const waitRelease = new Promise<void>(r => { releaseCursorHolder = r; });
      cursorHolderDone = withOrgTx(basePool, orgA, async client => {
        const pidRes = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('poll-cursor:' || $1 || ':' || $2, 0))", [orgA, pollDef.slug]);
        resolve(Number(pidRes.rows[0]!.pid));
        await waitRelease;
        const existingCur = await client.query<{ key: string; value_json: { cursor?: string; revision?: number } }>(
          "SELECT key,value_json FROM fl_state_kv WHERE namespace='poll_cursor' AND key LIKE $1 ORDER BY updated_at DESC LIMIT 1",
          [`${pollDef.slug}:%`],
        );
        const curKey = existingCur.rows[0]!.key;
        const curRev = Number(existingCur.rows[0]!.value_json?.revision ?? 0);
        await client.query(
          "UPDATE fl_state_kv SET value_json=$2,updated_at=now() WHERE namespace='poll_cursor' AND key=$1",
          [curKey, JSON.stringify({ cursor: 'competing_lock_override', revision: curRev + 1 })],
        );
      });
    });
    const competeABody = JSON.stringify({
      flowId: pollFlowId,
      flowVersionId: pollVersionId,
      expectedRevision: revAfterAtomic,
      items: [{ key: 'race_key_cursor', payload: { dispute_id: 'race_key_cursor' } }],
      nextCursor: 'stale_cursor_a',
    });
    const competeAPromise = instrumentedApp.request(batchPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-archway-org-id': orgA,
        'x-archway-internal-signature': signInternalOrgRequest('POST', batchPath, competeABody, internalSecret, orgA, nowSec),
      },
      body: competeABody,
    });
    try {
      await waitForExactPostgresBlocker(() => activeClaimBackendPid, cursorHolderPid);
    } finally {
      releaseCursorHolder();
    }
    const [competeARes] = await Promise.all([competeAPromise, cursorHolderDone]);
    assert.equal(competeARes.status, 409);
    assert.equal(((await competeARes.json()) as { error: string }).error, 'poll_cursor_conflict');
    assert.equal(startedWorkflows.length, startsBeforeCompeteA);
    const dedupeCheckA = await withOrgTx(appPool, orgA, c => c.query("SELECT count(*)::int AS n FROM fl_dedupe_keys WHERE dedupe_key='race_key_cursor'"));
    assert.equal(dedupeCheckA.rows[0]?.n, 0);

    // Real Postgres competing lock B: observe exact claim backend PID blocked by exact fl_flows FOR UPDATE holder PID before updating active_version_id -> 409, 0 starts, 0 dedupe
    const revBeforeB = revAfterAtomic + 1;
    const v2PollDef = { ...pollDef, title: 'Stripe Disputes Poll V2' };
    const v2CreateRes = await app.request(`/v1/flows/${pollDef.slug}/versions`, { method: 'POST', headers: authA, body: JSON.stringify(v2PollDef) });
    assert.equal(v2CreateRes.status, 201);
    const { id: v2PollVerId } = (await v2CreateRes.json()) as { id: string };
    const startsBeforeCompeteB = startedWorkflows.length;
    activeClaimBackendPid = null;
    let releaseFlowHolder!: () => void;
    let flowHolderDone!: Promise<void>;
    const flowHolderPid = await new Promise<number>(resolve => {
      const waitRelease = new Promise<void>(r => { releaseFlowHolder = r; });
      flowHolderDone = withOrgTx(basePool, orgA, async client => {
        const pidRes = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        await client.query('SELECT id FROM fl_flows WHERE slug=$1 FOR UPDATE', [pollDef.slug]);
        resolve(Number(pidRes.rows[0]!.pid));
        await waitRelease;
        await client.query('UPDATE fl_flows SET active_version_id=$2,updated_at=now() WHERE slug=$1', [pollDef.slug, v2PollVerId]);
      });
    });
    const competeBBody = JSON.stringify({
      flowId: pollFlowId,
      flowVersionId: pollVersionId,
      expectedRevision: revBeforeB,
      items: [{ key: 'race_key_repub', payload: { dispute_id: 'race_key_repub' } }],
      nextCursor: 'stale_cursor_b',
    });
    const competeBPromise = instrumentedApp.request(batchPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-archway-org-id': orgA,
        'x-archway-internal-signature': signInternalOrgRequest('POST', batchPath, competeBBody, internalSecret, orgA, nowSec),
      },
      body: competeBBody,
    });
    try {
      await waitForExactPostgresBlocker(() => activeClaimBackendPid, flowHolderPid);
    } finally {
      releaseFlowHolder();
    }
    const [competeBRes] = await Promise.all([competeBPromise, flowHolderDone]);
    assert.equal(competeBRes.status, 409);
    assert.equal(((await competeBRes.json()) as { error: string }).error, 'flow_version_superseded');
    assert.equal(startedWorkflows.length, startsBeforeCompeteB);
    const dedupeCheckB = await withOrgTx(appPool, orgA, c => c.query("SELECT count(*)::int AS n FROM fl_dedupe_keys WHERE dedupe_key='race_key_repub'"));
    assert.equal(dedupeCheckB.rows[0]?.n, 0);

    // Source-scoped poll state: switching GitHub repo resets cursor & dedupe scope while unrelated edits preserve continuity
    const ghTool = exportTop25ConnectTools().find(item => item.name === 'github_list_pull_requests')!;
    const makeGhFlow = (repo: string, title: string, limit: number) => ({
      schema: 'archway.flows.definition.v1',
      slug: 'github-pr-watcher',
      title,
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: {
        id: 'poll_prs',
        type: 'poll',
        intervalSec: 120,
        source: {
          kind: 'connect_tool',
          tool: ghTool.name,
          schemaHash: ghTool.schemaHash,
          args: { repo, limit },
          cursorParam: 'cursor',
          sideEffects: 'none',
        },
        itemsPath: 'pull_requests',
        cursorPath: 'next_cursor',
        dedupeKeyPath: 'number',
      },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'poll_prs', port: 'out', to: 'done' }],
    });
    const ghFlowRes = await app.request('/v1/flows', { method: 'POST', headers: authA, body: JSON.stringify({ slug: 'github-pr-watcher', title: 'GitHub PR Watcher' }) });
    assert.equal(ghFlowRes.status, 201);
    const { id: ghFlowId } = (await ghFlowRes.json()) as { id: string };
    const ghV1Res = await app.request('/v1/flows/github-pr-watcher/versions', { method: 'POST', headers: authA, body: JSON.stringify(makeGhFlow('archway/repo-a', 'Watcher A', 25)) });
    assert.equal(ghV1Res.status, 201);
    const { id: ghV1Id } = (await ghV1Res.json()) as { id: string };
    assert.equal((await app.request('/v1/flows/github-pr-watcher/publish', { method: 'POST', headers: authA, body: JSON.stringify({ flow_version_id: ghV1Id }) })).status, 200);

    const ghCursorPath = `/internal/triggers/poll/${orgA}/github-pr-watcher/cursor`;
    const ghBatchPath = `/internal/triggers/poll/${orgA}/github-pr-watcher`;
    const ghRepoABatch = JSON.stringify({
      flowId: ghFlowId,
      flowVersionId: ghV1Id,
      expectedRevision: 0,
      items: [{ key: '42', payload: { number: 42, title: 'Repo A PR 42' } }],
      nextCursor: 'cur_repo_a',
    });
    const ghRepoARes = await app.request(ghBatchPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-archway-org-id': orgA,
        'x-archway-internal-signature': signInternalOrgRequest('POST', ghBatchPath, ghRepoABatch, internalSecret, orgA, nowSec),
      },
      body: ghRepoABatch,
    });
    assert.equal(ghRepoARes.status, 202);
    const ghRepoAJson = (await ghRepoARes.json()) as { started: Array<{ workflow_id: string }>; cursor: string; revision: number };
    assert.equal(ghRepoAJson.started.length, 1);
    assert.equal(ghRepoAJson.cursor, 'cur_repo_a');
    assert.equal(ghRepoAJson.revision, 1);

    // Unrelated edit (title + args.limit) preserves cursor continuity & dedupe on repo-a
    const ghV2Res = await app.request('/v1/flows/github-pr-watcher/versions', { method: 'POST', headers: authA, body: JSON.stringify(makeGhFlow('archway/repo-a', 'Watcher A Renamed', 50)) });
    assert.equal(ghV2Res.status, 201);
    const { id: ghV2Id } = (await ghV2Res.json()) as { id: string };
    assert.equal((await app.request('/v1/flows/github-pr-watcher/publish', { method: 'POST', headers: authA, body: JSON.stringify({ flow_version_id: ghV2Id }) })).status, 200);
    const ghV2CurBody = JSON.stringify({ flowId: ghFlowId, flowVersionId: ghV2Id });
    const ghV2CurRes = await app.request(ghCursorPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-archway-org-id': orgA,
        'x-archway-internal-signature': signInternalOrgRequest('POST', ghCursorPath, ghV2CurBody, internalSecret, orgA, nowSec),
      },
      body: ghV2CurBody,
    });
    assert.equal(ghV2CurRes.status, 200);
    const ghV2CurJson = (await ghV2CurRes.json()) as { cursor: string | null; revision: number };
    assert.equal(ghV2CurJson.cursor, 'cur_repo_a');
    assert.equal(ghV2CurJson.revision, 1);
    const ghV2DupBody = JSON.stringify({
      flowId: ghFlowId,
      flowVersionId: ghV2Id,
      expectedRevision: 1,
      items: [{ key: '42', payload: { number: 42, title: 'Repo A PR 42 again' } }],
      nextCursor: 'cur_repo_a',
    });
    const ghV2DupRes = await app.request(ghBatchPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-archway-org-id': orgA,
        'x-archway-internal-signature': signInternalOrgRequest('POST', ghBatchPath, ghV2DupBody, internalSecret, orgA, nowSec),
      },
      body: ghV2DupBody,
    });
    assert.equal(ghV2DupRes.status, 202);
    const ghV2DupJson = (await ghV2DupRes.json()) as { started: unknown[]; duplicates: unknown[] };
    assert.equal(ghV2DupJson.started.length, 0);
    assert.equal(ghV2DupJson.duplicates.length, 1);

    // Switching repo to archway/repo-b resets cursor to null/rev 0 and admits PR #42 as a fresh workflow (not duplicate!)
    const ghV3Res = await app.request('/v1/flows/github-pr-watcher/versions', { method: 'POST', headers: authA, body: JSON.stringify(makeGhFlow('archway/repo-b', 'Watcher B', 25)) });
    assert.equal(ghV3Res.status, 201);
    const { id: ghV3Id } = (await ghV3Res.json()) as { id: string };
    assert.equal((await app.request('/v1/flows/github-pr-watcher/publish', { method: 'POST', headers: authA, body: JSON.stringify({ flow_version_id: ghV3Id }) })).status, 200);
    const ghV3CurBody = JSON.stringify({ flowId: ghFlowId, flowVersionId: ghV3Id });
    const ghV3CurRes = await app.request(ghCursorPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-archway-org-id': orgA,
        'x-archway-internal-signature': signInternalOrgRequest('POST', ghCursorPath, ghV3CurBody, internalSecret, orgA, nowSec),
      },
      body: ghV3CurBody,
    });
    assert.equal(ghV3CurRes.status, 200);
    const ghV3CurJson = (await ghV3CurRes.json()) as { cursor: string | null; revision: number };
    assert.equal(ghV3CurJson.cursor, null);
    assert.equal(ghV3CurJson.revision, 0);
    const ghRepoBBatch = JSON.stringify({
      flowId: ghFlowId,
      flowVersionId: ghV3Id,
      expectedRevision: 0,
      items: [{ key: '42', payload: { number: 42, title: 'Repo B PR 42' } }],
      nextCursor: 'cur_repo_b',
    });
    const ghRepoBRes = await app.request(ghBatchPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-archway-org-id': orgA,
        'x-archway-internal-signature': signInternalOrgRequest('POST', ghBatchPath, ghRepoBBatch, internalSecret, orgA, nowSec),
      },
      body: ghRepoBBatch,
    });
    assert.equal(ghRepoBRes.status, 202);
    const ghRepoBJson = (await ghRepoBRes.json()) as { started: Array<{ workflow_id: string }>; duplicates: unknown[]; cursor: string; revision: number };
    assert.equal(ghRepoBJson.started.length, 1);
    assert.equal(ghRepoBJson.duplicates.length, 0);
    assert.notEqual(ghRepoBJson.started[0]?.workflow_id, ghRepoAJson.started[0]?.workflow_id);
    assert.equal(ghRepoBJson.cursor, 'cur_repo_b');
    assert.equal(ghRepoBJson.revision, 1);

    // HTTP source-scoped poll state: changing X-Account header on same URL resets cursor & dedupe scope while header case change preserves continuity
    const makeHttpPollFlow = (headers: Record<string, string>) => ({
      schema: 'archway.flows.definition.v1',
      slug: 'http-acct-poller',
      title: 'HTTP Account Poller',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: {
        id: 'poll_http',
        type: 'poll',
        intervalSec: 120,
        source: {
          kind: 'http_request',
          method: 'GET',
          url: 'https://api.example.com/events',
          headers,
          cursorQueryParam: 'after',
        },
        itemsPath: 'events',
        cursorPath: 'next',
        dedupeKeyPath: 'id',
      },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'poll_http', port: 'out', to: 'done' }],
    });
    const httpFlowRes = await app.request('/v1/flows', { method: 'POST', headers: authA, body: JSON.stringify({ slug: 'http-acct-poller', title: 'HTTP Account Poller' }) });
    assert.equal(httpFlowRes.status, 201);
    const { id: httpFlowId } = (await httpFlowRes.json()) as { id: string };
    const httpV1Id = ((await (await app.request('/v1/flows/http-acct-poller/versions', { method: 'POST', headers: authA, body: JSON.stringify(makeHttpPollFlow({ 'X-Account': 'acct-a' })) })).json()) as { id: string }).id;
    assert.equal((await app.request('/v1/flows/http-acct-poller/publish', { method: 'POST', headers: authA, body: JSON.stringify({ flow_version_id: httpV1Id }) })).status, 200);
    const httpCursorPath = `/internal/triggers/poll/${orgA}/http-acct-poller/cursor`;
    const httpBatchPath = `/internal/triggers/poll/${orgA}/http-acct-poller`;
    const httpAcctABatch = JSON.stringify({ flowId: httpFlowId, flowVersionId: httpV1Id, expectedRevision: 0, items: [{ key: '42', payload: { id: '42' } }], nextCursor: 'cur_acct_a' });
    const httpAcctARes = await app.request(httpBatchPath, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-archway-org-id': orgA, 'x-archway-internal-signature': signInternalOrgRequest('POST', httpBatchPath, httpAcctABatch, internalSecret, orgA, nowSec) },
      body: httpAcctABatch,
    });
    assert.equal(httpAcctARes.status, 202);
    const httpAcctAJson = (await httpAcctARes.json()) as { started: Array<{ workflow_id: string }>; cursor: string; revision: number };
    assert.equal(httpAcctAJson.started.length, 1);

    // Case-only header name change (x-account vs X-Account) preserves cursor & dedupe scope
    const httpV2Id = ((await (await app.request('/v1/flows/http-acct-poller/versions', { method: 'POST', headers: authA, body: JSON.stringify(makeHttpPollFlow({ 'x-account': 'acct-a' })) })).json()) as { id: string }).id;
    assert.equal((await app.request('/v1/flows/http-acct-poller/publish', { method: 'POST', headers: authA, body: JSON.stringify({ flow_version_id: httpV2Id }) })).status, 200);
    const httpV2CurBody = JSON.stringify({ flowId: httpFlowId, flowVersionId: httpV2Id });
    const httpV2CurJson = (await (await app.request(httpCursorPath, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-archway-org-id': orgA, 'x-archway-internal-signature': signInternalOrgRequest('POST', httpCursorPath, httpV2CurBody, internalSecret, orgA, nowSec) },
      body: httpV2CurBody,
    })).json()) as { cursor: string | null; revision: number };
    assert.equal(httpV2CurJson.cursor, 'cur_acct_a');
    assert.equal(httpV2CurJson.revision, 1);

    // Changing X-Account value from acct-a to acct-b resets cursor to null/rev 0 and admits item 42 cleanly
    const httpV3Id = ((await (await app.request('/v1/flows/http-acct-poller/versions', { method: 'POST', headers: authA, body: JSON.stringify(makeHttpPollFlow({ 'X-Account': 'acct-b' })) })).json()) as { id: string }).id;
    assert.equal((await app.request('/v1/flows/http-acct-poller/publish', { method: 'POST', headers: authA, body: JSON.stringify({ flow_version_id: httpV3Id }) })).status, 200);
    const httpV3CurBody = JSON.stringify({ flowId: httpFlowId, flowVersionId: httpV3Id });
    const httpV3CurJson = (await (await app.request(httpCursorPath, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-archway-org-id': orgA, 'x-archway-internal-signature': signInternalOrgRequest('POST', httpCursorPath, httpV3CurBody, internalSecret, orgA, nowSec) },
      body: httpV3CurBody,
    })).json()) as { cursor: string | null; revision: number };
    assert.equal(httpV3CurJson.cursor, null);
    assert.equal(httpV3CurJson.revision, 0);
    const httpAcctBBatch = JSON.stringify({ flowId: httpFlowId, flowVersionId: httpV3Id, expectedRevision: 0, items: [{ key: '42', payload: { id: '42' } }], nextCursor: 'cur_acct_b' });
    const httpAcctBRes = await app.request(httpBatchPath, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-archway-org-id': orgA, 'x-archway-internal-signature': signInternalOrgRequest('POST', httpBatchPath, httpAcctBBatch, internalSecret, orgA, nowSec) },
      body: httpAcctBBatch,
    });
    assert.equal(httpAcctBRes.status, 202);
    const httpAcctBJson = (await httpAcctBRes.json()) as { started: Array<{ workflow_id: string }>; duplicates: unknown[]; cursor: string; revision: number };
    assert.equal(httpAcctBJson.started.length, 1);
    assert.equal(httpAcctBJson.duplicates.length, 0);
    assert.notEqual(httpAcctBJson.started[0]?.workflow_id, httpAcctAJson.started[0]?.workflow_id);
    assert.equal(httpAcctBJson.cursor, 'cur_acct_b');
    assert.equal(httpAcctBJson.revision, 1);

    // Authenticated HTTP poll with prefixed $secretRef header ("Bearer ") publishes & syncs cleanly, never blocks subsequent org schedules, and rejects unsupported prefix or __PROTO__ header
    const badPrefixHttpRes = await app.request('/v1/flows/http-acct-poller/versions', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify(makeHttpPollFlow({ Authorization: { $secretRef: 'vault:poller/token', prefix: 'Custom ' } as unknown as string })),
    });
    assert.equal(badPrefixHttpRes.status, 422);
    const protoHeaderRes = await app.request('/v1/flows/http-acct-poller/versions', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify(makeHttpPollFlow({ __PROTO__: 'acct-a' })),
    });
    assert.equal(protoHeaderRes.status, 422);

    const bearerHttpFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'http-bearer-poller',
      title: 'HTTP Bearer Poller',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: {
        id: 'poll_auth_http',
        type: 'poll',
        intervalSec: 120,
        source: {
          kind: 'http_request',
          method: 'GET',
          url: 'https://api.example.com/secure-events',
          headers: { Authorization: { $secretRef: 'vault:poller/token', prefix: 'Bearer ' } },
          cursorQueryParam: 'after',
        },
        itemsPath: 'events',
        cursorPath: 'next',
        dedupeKeyPath: 'id',
      },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'poll_auth_http', port: 'out', to: 'done' }],
    };
    const syncedBeforeBearer = syncedSchedules.length;
    assert.equal((await app.request('/v1/flows', { method: 'POST', headers: authA, body: JSON.stringify({ slug: bearerHttpFlow.slug, title: bearerHttpFlow.title }) })).status, 201);
    assert.equal((await app.request(`/v1/flows/${bearerHttpFlow.slug}/versions`, { method: 'POST', headers: authA, body: JSON.stringify(bearerHttpFlow) })).status, 201);
    assert.equal((await app.request(`/v1/flows/${bearerHttpFlow.slug}/publish`, { method: 'POST', headers: authA, body: '{}' })).status, 200);
    assert.equal(syncedSchedules.length, syncedBeforeBearer + 1);
    assert.equal(syncedSchedules.at(-1)?.scheduleId, 'poll.http-bearer-poller');
    // Independent subsequent schedule for the same org still syncs cleanly without outbox head-of-line blocking
    const secondPollFlow = {
      ...bearerHttpFlow,
      slug: 'http-second-poller',
      title: 'HTTP Second Poller',
    };
    assert.equal((await app.request('/v1/flows', { method: 'POST', headers: authA, body: JSON.stringify({ slug: secondPollFlow.slug, title: secondPollFlow.title }) })).status, 201);
    assert.equal((await app.request(`/v1/flows/${secondPollFlow.slug}/versions`, { method: 'POST', headers: authA, body: JSON.stringify(secondPollFlow) })).status, 201);
    assert.equal((await app.request(`/v1/flows/${secondPollFlow.slug}/publish`, { method: 'POST', headers: authA, body: '{}' })).status, 200);
    assert.equal(syncedSchedules.length, syncedBeforeBearer + 2);
    assert.equal(syncedSchedules.at(-1)?.scheduleId, 'poll.http-second-poller');

    const pollAuditRes = await app.request('/v1/audit/export?action=poll.triggered', { headers: { authorization: 'Bearer adminA' } });
    assert.equal(pollAuditRes.status, 200);
    assert.ok(((await pollAuditRes.json()) as { entries: unknown[] }).entries.length >= 1);

    // Switching trigger off poll deletes poll.<slug> schedule
    const manualDef = { ...pollDef, trigger: { id: 'manual_start', type: 'manual' }, edges: [{ from: 'manual_start', port: 'out', to: 'done' }] };
    assert.equal((await app.request(`/v1/flows/${pollDef.slug}/versions`, { method: 'POST', headers: authA, body: JSON.stringify(manualDef) })).status, 201);
    assert.equal((await app.request(`/v1/flows/${pollDef.slug}/publish`, { method: 'POST', headers: authA, body: '{}' })).status, 200);
    assert.ok(deletedSchedules.some(d => d.orgId === orgA && d.scheduleId === 'poll.stripe-disputes-poll'));

    // M5: direct publish switching a flow with an active OR disabled explicit schedule to poll returns clean 422 (preserving export->plan round-trip)
    const expRes = await app.request('/v1/config/export', { headers: { authorization: 'Bearer adminA' } });
    assert.equal(expRes.status, 200);
    const expCfg = (await expRes.json()) as { content_sha256: string; resources: { flows: unknown[]; schedules?: unknown[] } };
    const rev = `cfg_${expCfg.content_sha256.slice(0, 16)}`;
    const applySchedRes = await app.request('/v1/config/apply', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        dry_run: false,
        prune: false,
        expected_revision: rev,
        config: {
          schema: 'archway.flows.config.v1',
          schema_version: '1',
          resources: {
            flows: [],
            schedules: [{ slug: 'explicit-sched', flowSlug: pollDef.slug, cron: '*/5 * * * *', timezone: 'UTC' }],
          },
        },
      }),
    });
    assert.equal(applySchedRes.status, 200);
    const conflictPollVerRes = await app.request(`/v1/flows/${pollDef.slug}/versions`, { method: 'POST', headers: authA, body: JSON.stringify(pollDef) });
    assert.equal(conflictPollVerRes.status, 201);
    const { id: conflictPollVerId } = (await conflictPollVerRes.json()) as { id: string };
    const conflictPublishRes = await app.request(`/v1/flows/${pollDef.slug}/publish`, {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({ flow_version_id: conflictPollVerId }),
    });
    assert.equal(conflictPublishRes.status, 422);
    const conflictPublishJson = (await conflictPublishRes.json()) as { findings: Array<{ rule: string }> };
    assert.ok(conflictPublishJson.findings.some(f => f.rule === 'CONFIG_POLL_SCHEDULE_CONFLICT'));

    // Disabled explicit schedule targeting the flow must ALSO reject direct poll publish with 422
    const expAfterSched = (await (await app.request('/v1/config/export', { headers: { authorization: 'Bearer adminA' } })).json()) as { content_sha256: string };
    const disableSchedRes = await app.request('/v1/config/apply', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        dry_run: false,
        prune: false,
        expected_revision: `cfg_${expAfterSched.content_sha256.slice(0, 16)}`,
        config: {
          schema: 'archway.flows.config.v1',
          schema_version: '1',
          resources: {
            flows: [],
            schedules: [{ slug: 'explicit-sched', flowSlug: pollDef.slug, cron: '*/5 * * * *', timezone: 'UTC', enabled: false }],
          },
        },
      }),
    });
    assert.equal(disableSchedRes.status, 200);
    const disabledConflictRes = await app.request(`/v1/flows/${pollDef.slug}/publish`, {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({ flow_version_id: conflictPollVerId }),
    });
    assert.equal(disabledConflictRes.status, 422);
    assert.ok(((await disabledConflictRes.json()) as { findings: Array<{ rule: string }> }).findings.some(f => f.rule === 'CONFIG_POLL_SCHEDULE_CONFLICT'));
    // Exported config keeps the disabled schedule and round-trips with an empty diff through /v1/config/plan
    const exportedAfterDisabled = (await (await app.request('/v1/config/export', { headers: { authorization: 'Bearer adminA' } })).json()) as {
      resources: { schedules?: Array<{ slug: string; flowSlug: string; enabled?: boolean }> };
    };
    const disabledExportedSched = exportedAfterDisabled.resources.schedules?.find(s => s.slug === 'explicit-sched');
    assert.equal(disabledExportedSched?.flowSlug, pollDef.slug);
    assert.equal(disabledExportedSched?.enabled, false);
    const roundTripPlanRes = await app.request('/v1/config/plan', { method: 'POST', headers: authA, body: JSON.stringify(exportedAfterDisabled) });
    assert.equal(roundTripPlanRes.status, 200);
    const roundTripPlanJson = (await roundTripPlanRes.json()) as { ok: boolean; has_changes: boolean; operations: unknown[] };
    assert.equal(roundTripPlanJson.ok, true);
    assert.equal(roundTripPlanJson.has_changes, false);
    assert.deepEqual(roundTripPlanJson.operations, []);

    // 3. Durable Form Trigger (sync respond_to_webhook, HMAC signature, filter, strict fields wrapper, safe person_key, raw secret guard)
    const formDef = {
      schema: 'archway.flows.definition.v1',
      slug: 'ops-intake-form',
      title: 'Ops Intake Form',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: {
        id: 'form_start',
        type: 'form',
        authMode: 'public_signed',
        title: 'Ops Request',
        submitLabel: 'Send',
        filter: { op: 'neq', path: 'fields.priority', value: 'spam' },
        fields: [
          { name: 'email', label: 'Email', type: 'email', required: true },
          { name: 'priority', label: 'Priority', type: 'select', required: true, options: ['low', 'urgent', 'spam'] },
        ],
      },
      nodes: [
        { id: 'reply', type: 'respond_to_webhook', status: 200, headers: { 'content-type': 'application/json' }, body: { ok: true } },
      ],
      edges: [{ from: 'form_start', port: 'out', to: 'reply' }],
    };
    assert.equal((await app.request('/v1/flows', { method: 'POST', headers: authA, body: JSON.stringify({ slug: formDef.slug, title: formDef.title }) })).status, 201);
    assert.equal((await app.request(`/v1/flows/${formDef.slug}/versions`, { method: 'POST', headers: authA, body: JSON.stringify(formDef) })).status, 201);
    assert.equal((await app.request(`/v1/flows/${formDef.slug}/publish`, { method: 'POST', headers: authA, body: '{}' })).status, 200);
    assert.equal((await app.request(`/v1/flows/${formDef.slug}/chat-token`, { method: 'POST', headers: authA, body: '{}' })).status, 404);
    const formTokRes = await app.request(`/v1/flows/${formDef.slug}/form-token`, {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({ webhook_secret_ref: 'vault:forms/hmac' }),
    });
    assert.equal(formTokRes.status, 201);
    const { token: formToken } = (await formTokRes.json()) as { token: string };
    assert.ok(formToken.startsWith('flf_'));

    const validFormPayload = JSON.stringify({
      fields: { email: 'ops@example.com', priority: 'urgent' },
      metadata: { userId: 'untrusted_victim_id' },
    });
    // Missing HMAC rejected with Referrer-Policy: no-referrer
    const noHmacRes = await app.request(`/v1/ingress/forms/${formToken}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: validFormPayload });
    assert.equal(noHmacRes.status, 401);
    assert.equal(noHmacRes.headers.get('referrer-policy'), 'no-referrer');
    // Flat body without { fields } wrapper and unknown top-level keys rejected
    const flatPayload = JSON.stringify({ email: 'ops@example.com', priority: 'urgent' });
    assert.equal(
      (await app.request(`/v1/ingress/forms/${formToken}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-archway-signature': signWebhookBody(flatPayload, formHmacSecret, nowSec) },
        body: flatPayload,
      })).status,
      400,
    );
    const extraKeyPayload = JSON.stringify({ fields: { email: 'ops@example.com', priority: 'urgent' }, unknownKey: true });
    assert.equal(
      (await app.request(`/v1/ingress/forms/${formToken}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-archway-signature': signWebhookBody(extraKeyPayload, formHmacSecret, nowSec) },
        body: extraKeyPayload,
      })).status,
      400,
    );
    // trigger.filter skips non-matching submissions without starting workflow
    const beforeFilterStarts = startedWorkflows.length;
    const filteredPayload = JSON.stringify({ fields: { email: 'ops@example.com', priority: 'spam' } });
    const filteredRes = await app.request(`/v1/ingress/forms/${formToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-archway-signature': signWebhookBody(filteredPayload, formHmacSecret, nowSec) },
      body: filteredPayload,
    });
    assert.equal(filteredRes.status, 202);
    assert.equal(((await filteredRes.json()) as { filtered: boolean }).filtered, true);
    assert.equal(startedWorkflows.length, beforeFilterStarts);
    // Invalid field rejected (signed)
    const badFormPayload = JSON.stringify({ fields: { email: 'not-an-email', priority: 'urgent' } });
    assert.equal(
      (await app.request(`/v1/ingress/forms/${formToken}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-archway-signature': signWebhookBody(badFormPayload, formHmacSecret, nowSec) },
        body: badFormPayload,
      })).status,
      400,
    );
    // Raw secret rejected with 422
    const secretFormPayload = JSON.stringify({ fields: { email: 'ops@example.com', priority: 'urgent' }, metadata: { k: ['sk', 'live', '1234567890abcdefghijklmnop'].join('_') } });
    assert.equal(
      (await app.request(`/v1/ingress/forms/${formToken}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-archway-signature': signWebhookBody(secretFormPayload, formHmacSecret, nowSec) },
        body: secretFormPayload,
      })).status,
      422,
    );
    // Valid signed form returns sync 200 with safe headers (drops set-cookie, sets Referrer-Policy) and NEVER populates person_key from untrusted metadata
    const formSig = signWebhookBody(validFormPayload, formHmacSecret, nowSec);
    const formOkRes = await app.request(`/v1/ingress/forms/${formToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-archway-signature': formSig },
      body: validFormPayload,
    });
    assert.equal(formOkRes.status, 200);
    assert.equal(formOkRes.headers.get('x-custom-reply'), 'ok');
    assert.equal(formOkRes.headers.get('set-cookie'), null);
    assert.equal(formOkRes.headers.get('cache-control'), 'no-store');
    assert.equal(formOkRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(formOkRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(startedWorkflows.at(-1)?.personKey, undefined);
    // Replay of identical signature returns 409
    assert.equal(
      (await app.request(`/v1/ingress/forms/${formToken}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-archway-signature': formSig },
        body: validFormPayload,
      })).status,
      409,
    );

    // Unsigned public_signed async form: start_failed reclamation + 60s content-hash replay guard
    const asyncFormDef = {
      schema: 'archway.flows.definition.v1',
      slug: 'ops-async-form',
      title: 'Ops Async Form',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: {
        id: 'form_start',
        type: 'form',
        authMode: 'public_signed',
        fields: [{ name: 'summary', label: 'Summary', type: 'string', required: true }],
      },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'form_start', port: 'out', to: 'done' }],
    };
    assert.equal((await app.request('/v1/flows', { method: 'POST', headers: authA, body: JSON.stringify({ slug: asyncFormDef.slug, title: asyncFormDef.title }) })).status, 201);
    assert.equal((await app.request(`/v1/flows/${asyncFormDef.slug}/versions`, { method: 'POST', headers: authA, body: JSON.stringify(asyncFormDef) })).status, 201);
    assert.equal((await app.request(`/v1/flows/${asyncFormDef.slug}/publish`, { method: 'POST', headers: authA, body: '{}' })).status, 200);
    const asyncFormTokRes = await app.request(`/v1/flows/${asyncFormDef.slug}/form-token`, { method: 'POST', headers: authA, body: '{}' });
    assert.equal(asyncFormTokRes.status, 201);
    const { token: asyncFormToken } = (await asyncFormTokRes.json()) as { token: string };
    const asyncFormBody = JSON.stringify({ fields: { summary: 'Need warehouse audit' } });
    failNextStart = true;
    assert.equal(
      (await app.request(`/v1/ingress/forms/${asyncFormToken}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: asyncFormBody })).status,
      503,
    );
    // Retry reclaims start_failed row and succeeds
    const asyncFirstOk = await app.request(`/v1/ingress/forms/${asyncFormToken}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: asyncFormBody });
    assert.equal(asyncFirstOk.status, 202);
    const asyncFirstJson = (await asyncFirstOk.json()) as { workflow_id: string };
    // Duplicate submission within 60s is blocked with 409 duplicate_submission
    const dupSubRes = await app.request(`/v1/ingress/forms/${asyncFormToken}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: asyncFormBody });
    assert.equal(dupSubRes.status, 409);
    assert.equal(((await dupSubRes.json()) as { error: string }).error, 'duplicate_submission');
    // H10: after 60s content-dedupe window expires, identical legitimate submission succeeds with a fresh workflow_id
    nowSec += 61;
    const asyncAfterExpiry = await app.request(`/v1/ingress/forms/${asyncFormToken}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: asyncFormBody });
    assert.equal(asyncAfterExpiry.status, 202);
    const asyncAfterJson = (await asyncAfterExpiry.json()) as { workflow_id: string };
    assert.notEqual(asyncAfterJson.workflow_id, asyncFirstJson.workflow_id);

    // 4. Durable Chat Trigger (authenticated mode + maxMessageBytes + scoped sessionKeyPath)
    const chatDef = {
      schema: 'archway.flows.definition.v1',
      slug: 'ops-chat-bot',
      title: 'Ops Chat Bot',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: {
        id: 'chat_start',
        type: 'chat',
        authMode: 'authenticated',
        sessionKeyPath: 'metadata.thread_key',
        maxMessageBytes: 128,
      },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'chat_start', port: 'out', to: 'done' }],
    };
    assert.equal((await app.request('/v1/flows', { method: 'POST', headers: authA, body: JSON.stringify({ slug: chatDef.slug, title: chatDef.title }) })).status, 201);
    assert.equal((await app.request(`/v1/flows/${chatDef.slug}/versions`, { method: 'POST', headers: authA, body: JSON.stringify(chatDef) })).status, 201);
    assert.equal((await app.request(`/v1/flows/${chatDef.slug}/publish`, { method: 'POST', headers: authA, body: '{}' })).status, 200);
    const chatTokRes = await app.request(`/v1/flows/${chatDef.slug}/chat-token`, { method: 'POST', headers: authA, body: '{}' });
    assert.equal(chatTokRes.status, 201);
    const { token: chatToken } = (await chatTokRes.json()) as { token: string };
    assert.ok(chatToken.startsWith('flc_'));

    // Unauthenticated or wrong-org Bearer rejected with 401
    assert.equal((await app.request(`/v1/ingress/chat/${chatToken}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'hi' }) })).status, 401);
    assert.equal((await app.request(`/v1/ingress/chat/${chatToken}`, { method: 'POST', headers: authB, body: JSON.stringify({ message: 'hi' }) })).status, 401);
    // Oversized message rejected with 400
    assert.equal((await app.request(`/v1/ingress/chat/${chatToken}`, { method: 'POST', headers: authA, body: JSON.stringify({ message: 'a'.repeat(200) }) })).status, 400);
    // Valid authenticated chat returns 202 and extracts scoped person_key from sessionKeyPath
    const chatOkRes = await app.request(`/v1/ingress/chat/${chatToken}`, {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({ message: 'Check order #10', sessionId: 'sess_1', metadata: { thread_key: 'thread_ops_9' } }),
    });
    assert.equal(chatOkRes.status, 202);
    const chatOkJson = (await chatOkRes.json()) as { workflow_id: string; run_id: string; session_id: string };
    assert.equal(chatOkJson.session_id, 'sess_1');
    assert.equal(startedWorkflows.at(-1)?.personKey, 'chat:ops-chat-bot:thread_ops_9');

    // 5. Mid-flow Human Input Resume (authenticated dotted event + approval, plus single-use signed public token)
    const activeRunId = await withOrgTx(appPool, orgA, async client => {
      const r = await client.query<{ id: string }>('SELECT id FROM fl_runs WHERE workflow_id=$1', [chatOkJson.workflow_id]);
      return r.rows[0]!.id;
    });

    // Cross-org access denied under FORCE RLS (404)
    assert.equal(
      (await app.request(`/v1/runs/${activeRunId}/human-input`, {
        method: 'POST',
        headers: authB,
        body: JSON.stringify({ kind: 'event', eventName: 'warehouse.ack', payload: { status: 'acknowledged' } }),
      })).status,
      404,
    );
    // Viewer forbidden (403)
    assert.equal(
      (await app.request(`/v1/runs/${activeRunId}/human-input`, {
        method: 'POST',
        headers: { authorization: 'Bearer viewerA', 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'event', eventName: 'warehouse.ack', payload: { status: 'acknowledged' } }),
      })).status,
      403,
    );
    // Authenticated mixed-case and dotted event signals (M6 parity)
    const evRes = await app.request(`/v1/runs/${activeRunId}/human-input`, {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({ kind: 'event', eventName: 'WarehouseAck', correlationKey: 'shp_901', payload: { status: 'acknowledged' } }),
    });
    assert.equal(evRes.status, 200);
    assert.equal(eventSignals.length, 1);
    assert.equal(eventSignals[0]?.eventName, 'WarehouseAck');
    assert.equal(eventSignals[0]?.correlationKey, 'shp_901');

    // Authenticated approval signal
    const appRes = await app.request(`/v1/runs/${activeRunId}/human-input`, {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({ kind: 'approval', actionId: 'act_123', decision: 'approved', warrantToken: 'war_v1.hdr.sig', reason: 'Confirmed' }),
    });
    assert.equal(appRes.status, 200);
    assert.equal(decisionSignals.length, 1);
    assert.equal(decisionSignals[0]?.actionId, 'act_123');
    assert.equal(decisionSignals[0]?.decision, 'approved');

    // Single-use public human-input token: mint with dotted eventName, reject internal state read (403), reject bad payload without burning, consume once, reject replay (opaque 401 + no-referrer)
    const mintRes = await app.request(`/v1/runs/${activeRunId}/human-input-token`, {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        eventName: 'warehouse.ack',
        correlationKey: 'shp_902',
        ttlSec: 300,
        inputSchema: {
          type: 'object',
          properties: { status: { type: 'string', enum: ['acknowledged', 'escalated'] } },
          required: ['status'],
          additionalProperties: false,
        },
      }),
    });
    assert.equal(mintRes.status, 201);
    const { token: resumeToken, token_id: tokenId } = (await mintRes.json()) as { token: string; token_id: string };
    assert.ok(resumeToken.startsWith('flh_'));

    // Internal state route refuses direct access to _human_input_token namespace
    const statePath = `/internal/state/${orgA}/_human_input_token/${tokenId}`;
    assert.equal(
      (await app.request(statePath, {
        headers: { 'x-archway-org-id': orgA, 'x-archway-internal-signature': signInternalRequest('GET', statePath, '', internalSecret, nowSec) },
      })).status,
      403,
    );

    // Tampered token rejected with opaque 401 + Referrer-Policy: no-referrer
    const tamperedRes = await app.request(`/v1/ingress/human-input/${resumeToken.slice(0, -2)}${resumeToken.endsWith('ff') ? 'ee' : 'ff'}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'acknowledged' }),
    });
    assert.equal(tamperedRes.status, 401);
    assert.equal(tamperedRes.headers.get('referrer-policy'), 'no-referrer');

    // Invalid payload against inputSchema returns 400 and preserves the token
    assert.equal(
      (await app.request(`/v1/ingress/human-input/${resumeToken}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'invalid_choice' }),
      })).status,
      400,
    );

    // Valid payload consumes token and signals workflow once
    const consumeRes = await app.request(`/v1/ingress/human-input/${resumeToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'acknowledged' }),
    });
    assert.equal(consumeRes.status, 200);
    assert.equal(consumeRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(eventSignals.length, 2);
    assert.equal(eventSignals[1]?.eventName, 'warehouse.ack');
    assert.equal(eventSignals[1]?.correlationKey, 'shp_902');

    // Immediate replay rejected with opaque 401 + Referrer-Policy: no-referrer
    const replayRes = await app.request(`/v1/ingress/human-input/${resumeToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'acknowledged' }),
    });
    assert.equal(replayRes.status, 401);
    assert.equal(replayRes.headers.get('referrer-policy'), 'no-referrer');

    // Audit records for human-input tokens MUST omit token_id
    const auditRes = await app.request('/v1/audit/export?action=run.human_input_token_consumed', { headers: { authorization: 'Bearer adminA' } });
    assert.equal(auditRes.status, 200);
    const auditJson = (await auditRes.json()) as { entries: Array<{ actor_id: string; metadata_json: Record<string, unknown> }> };
    assert.ok(auditJson.entries.length >= 1);
    assert.equal(auditJson.entries[0]?.actor_id, 'human_input_token');
    assert.equal(Object.hasOwn(auditJson.entries[0]?.metadata_json ?? {}, 'token_id'), false);

    // Mint a second token, then transition run to terminal -> token consumption returns opaque 401 (no status oracle)
    const mint2Res = await app.request(`/v1/runs/${activeRunId}/human-input-token`, {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({ eventName: 'warehouse.ack', ttlSec: 300 }),
    });
    assert.equal(mint2Res.status, 201);
    const { token: terminalRunToken } = (await mint2Res.json()) as { token: string };
    await withOrgTx(appPool, orgA, client => client.query("UPDATE fl_runs SET status='succeeded' WHERE id=$1", [activeRunId]));
    assert.equal(
      (await app.request(`/v1/ingress/human-input/${terminalRunToken}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'acknowledged' }),
      })).status,
      401,
    );

    // Strict key separation: omitting humanInputTokenSecret returns 503 even when internalAuthSecret is set
    const appNoHumanSecret = createApp({
      pool: appPool,
      authResolver: createStaticTokenAuthResolver({
        adminA: { orgId: orgA, actorId: 'adm_a', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      }),
      ingressResolver: () => null,
      internalAuthSecret: internalSecret,
      workflowStarter: { async startWorkflow() { throw new Error('unused'); } },
    });
    assert.equal(
      (await appNoHumanSecret.request(`/v1/runs/${activeRunId}/human-input-token`, {
        method: 'POST',
        headers: authA,
        body: JSON.stringify({ eventName: 'warehouse_ack' }),
      })).status,
      503,
    );

    const badRefPoll = {
      schema: 'archway.flows.definition.v1',
      slug: 'bad-http-ref-poll',
      title: 'Bad Ref Poll',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: {
        id: 'poll_start',
        type: 'poll',
        intervalSec: 120,
        source: {
          kind: 'http_request',
          url: 'https://api.example.com/events',
          headers: { Authorization: { $secretRef: 'vault:foo..bar' } },
        },
        itemsPath: 'items',
        dedupeKeyPath: 'id',
      },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'poll_start', port: 'out', to: 'done' }],
    };
    assert.equal((await app.request('/v1/flows', { method: 'POST', headers: authA, body: JSON.stringify({ slug: badRefPoll.slug, title: badRefPoll.title }) })).status, 201);
    assert.equal((await app.request(`/v1/flows/${badRefPoll.slug}/versions`, { method: 'POST', headers: authA, body: JSON.stringify(badRefPoll) })).status, 422);

    const cookiePoll = {
      ...badRefPoll,
      slug: 'bad-http-cookie-poll',
      title: 'Bad Cookie Poll',
      trigger: {
        ...badRefPoll.trigger,
        source: {
          kind: 'http_request',
          url: 'https://api.example.com/events',
          headers: { 'X-Session-Cookie': 'sid=plaintext-cookie-value-1234' },
        },
      },
    };
    assert.equal((await app.request('/v1/flows', { method: 'POST', headers: authA, body: JSON.stringify({ slug: cookiePoll.slug, title: cookiePoll.title }) })).status, 201);
    assert.equal((await app.request(`/v1/flows/${cookiePoll.slug}/versions`, { method: 'POST', headers: authA, body: JSON.stringify(cookiePoll) })).status, 422);

    const poisonPoll = {
      schema: 'archway.flows.definition.v1',
      slug: 'outbox-a-poison',
      title: 'Outbox Poison A',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: {
        id: 'poll_start',
        type: 'poll',
        intervalSec: 120,
        source: { kind: 'http_request', url: 'https://api.example.com/poison-a' },
        itemsPath: 'items',
        dedupeKeyPath: 'id',
      },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'poll_start', port: 'out', to: 'done' }],
    };
    const healthyPoll = {
      ...poisonPoll,
      slug: 'outbox-z-healthy',
      title: 'Outbox Healthy Z',
      trigger: {
        ...poisonPoll.trigger,
        source: { kind: 'http_request', url: 'https://api.example.com/healthy-z' },
      },
    };
    assert.equal((await app.request('/v1/flows', { method: 'POST', headers: authA, body: JSON.stringify({ slug: poisonPoll.slug, title: poisonPoll.title }) })).status, 201);
    assert.equal((await app.request(`/v1/flows/${poisonPoll.slug}/versions`, { method: 'POST', headers: authA, body: JSON.stringify(poisonPoll) })).status, 201);
    failScheduleIds.add('poll.outbox-a-poison');
    assert.equal((await app.request(`/v1/flows/${poisonPoll.slug}/publish`, { method: 'POST', headers: authA, body: '{}' })).status, 500);

    assert.equal((await app.request('/v1/flows', { method: 'POST', headers: authA, body: JSON.stringify({ slug: healthyPoll.slug, title: healthyPoll.title }) })).status, 201);
    assert.equal((await app.request(`/v1/flows/${healthyPoll.slug}/versions`, { method: 'POST', headers: authA, body: JSON.stringify(healthyPoll) })).status, 201);
    assert.equal((await app.request(`/v1/flows/${healthyPoll.slug}/publish`, { method: 'POST', headers: authA, body: '{}' })).status, 200);
    assert.ok(syncedSchedules.some(req => req.scheduleId === 'poll.outbox-z-healthy'));
    assert.equal((await app.request(`/v1/flows/${poisonPoll.slug}/publish`, { method: 'POST', headers: authA, body: '{}' })).status, 500);

    failScheduleIds.delete('poll.outbox-a-poison');
    assert.equal((await app.request(`/v1/flows/${poisonPoll.slug}/publish`, { method: 'POST', headers: authA, body: '{}' })).status, 200);
    assert.ok(syncedSchedules.some(req => req.scheduleId === 'poll.outbox-a-poison'));

    const poisonManual = {
      schema: 'archway.flows.definition.v1',
      slug: poisonPoll.slug,
      title: 'Outbox Poison A Manual',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'manual_start', type: 'manual' },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'manual_start', port: 'out', to: 'done' }],
    };
    assert.equal((await app.request(`/v1/flows/${poisonPoll.slug}/versions`, { method: 'POST', headers: authA, body: JSON.stringify(poisonManual) })).status, 201);
    failDeleteScheduleIds.add('poll.outbox-a-poison');
    assert.equal((await app.request(`/v1/flows/${poisonPoll.slug}/publish`, { method: 'POST', headers: authA, body: '{}' })).status, 500);
    assert.equal((await app.request(`/v1/flows/${poisonPoll.slug}/publish`, { method: 'POST', headers: authA, body: '{}' })).status, 500);
    assert.equal((await app.request(`/v1/flows/${healthyPoll.slug}/publish`, { method: 'POST', headers: authA, body: '{}' })).status, 200);

    const unrelatedManual = {
      schema: 'archway.flows.definition.v1',
      slug: 'outbox-z-config',
      title: 'Unrelated Config Flow',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'manual_start', type: 'manual' },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'manual_start', port: 'out', to: 'done' }],
    };
    const unrelatedEnvelope = buildFlowsConfigEnvelope({ flows: [unrelatedManual] });
    const planUnrelated1 = await (await app.request('/v1/config/plan', { method: 'POST', headers: authA, body: JSON.stringify({ config: unrelatedEnvelope }) })).json() as { before_revision: string; plan_hash: string; has_changes: boolean };
    assert.equal(planUnrelated1.has_changes, true);
    assert.equal((await app.request('/v1/config/apply', { method: 'POST', headers: authA, body: JSON.stringify({ config: unrelatedEnvelope, dry_run: false, expected_revision: planUnrelated1.before_revision, plan_hash: planUnrelated1.plan_hash }) })).status, 200);
    const planUnrelated2 = await (await app.request('/v1/config/plan', { method: 'POST', headers: authA, body: JSON.stringify({ config: unrelatedEnvelope }) })).json() as { before_revision: string; plan_hash: string; has_changes: boolean };
    assert.equal(planUnrelated2.has_changes, false);
    assert.equal((await app.request('/v1/config/apply', { method: 'POST', headers: authA, body: JSON.stringify({ config: unrelatedEnvelope, dry_run: false, expected_revision: planUnrelated2.before_revision, plan_hash: planUnrelated2.plan_hash }) })).status, 200);

    const poisonEnvelope = buildFlowsConfigEnvelope({ flows: [poisonManual] });
    const planPoison = await (await app.request('/v1/config/plan', { method: 'POST', headers: authA, body: JSON.stringify({ config: poisonEnvelope }) })).json() as { before_revision: string; plan_hash: string; has_changes: boolean };
    assert.equal(planPoison.has_changes, false);
    assert.equal((await app.request('/v1/config/apply', { method: 'POST', headers: authA, body: JSON.stringify({ config: poisonEnvelope, dry_run: false, expected_revision: planPoison.before_revision, plan_hash: planPoison.plan_hash }) })).status, 500);

    failDeleteScheduleIds.delete('poll.outbox-a-poison');
    assert.equal((await app.request(`/v1/flows/${poisonPoll.slug}/publish`, { method: 'POST', headers: authA, body: '{}' })).status, 200);
    assert.ok(deletedSchedules.some(entry => entry.orgId === orgA && entry.scheduleId === 'poll.outbox-a-poison'));

    let deepVal: Record<string, unknown> = { ok: true };
    for (let i = 0; i < 60; i++) deepVal = { nested: deepVal };
    const deepPoll = {
      ...poisonPoll,
      slug: 'outbox-a-deep',
      title: 'Outbox Deep A',
      pinData: { done: deepVal },
    };
    const healthyPoll2 = {
      ...healthyPoll,
      slug: 'outbox-z-healthy-2',
      title: 'Outbox Healthy Z2',
      trigger: { ...healthyPoll.trigger, source: { kind: 'http_request', url: 'https://api.example.com/healthy-z2' } },
    };
    assert.equal((await app.request('/v1/flows', { method: 'POST', headers: authA, body: JSON.stringify({ slug: deepPoll.slug, title: deepPoll.title }) })).status, 201);
    assert.equal((await app.request(`/v1/flows/${deepPoll.slug}/versions`, { method: 'POST', headers: authA, body: JSON.stringify(deepPoll) })).status, 201);
    assert.equal((await app.request(`/v1/flows/${deepPoll.slug}/publish`, { method: 'POST', headers: authA, body: '{}' })).status, 500);

    assert.equal((await app.request('/v1/flows', { method: 'POST', headers: authA, body: JSON.stringify({ slug: healthyPoll2.slug, title: healthyPoll2.title }) })).status, 201);
    assert.equal((await app.request(`/v1/flows/${healthyPoll2.slug}/versions`, { method: 'POST', headers: authA, body: JSON.stringify(healthyPoll2) })).status, 201);
    assert.equal((await app.request(`/v1/flows/${healthyPoll2.slug}/publish`, { method: 'POST', headers: authA, body: '{}' })).status, 200);
    assert.ok(syncedSchedules.some(req => req.scheduleId === 'poll.outbox-z-healthy-2'));

    const shallowDeepPoll = { ...poisonPoll, slug: deepPoll.slug, title: 'Outbox Deep A Recovered' };
    assert.equal((await app.request(`/v1/flows/${deepPoll.slug}/versions`, { method: 'POST', headers: authA, body: JSON.stringify(shallowDeepPoll) })).status, 201);
    assert.equal((await app.request(`/v1/flows/${deepPoll.slug}/publish`, { method: 'POST', headers: authA, body: '{}' })).status, 200);
    assert.ok(syncedSchedules.some(req => req.scheduleId === 'poll.outbox-a-deep'));

    const reassignA = {
      schema: 'archway.flows.definition.v1',
      slug: 'reassign-a',
      title: 'Reassign Flow A',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'manual_start', type: 'manual' },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'manual_start', port: 'out', to: 'done' }],
    };
    const reassignB = { ...reassignA, slug: 'reassign-b', title: 'Reassign Flow B' };
    const reassignC = { ...reassignA, slug: 'reassign-c', title: 'Reassign Flow C' };
    const applyConfig = async (cfg: ReturnType<typeof buildFlowsConfigEnvelope>) => {
      const planRes = await app.request('/v1/config/plan', { method: 'POST', headers: authA, body: JSON.stringify({ config: cfg }) });
      assert.equal(planRes.status, 200);
      const plan = (await planRes.json()) as { before_revision: string; plan_hash: string; has_changes: boolean };
      const applyRes = await app.request('/v1/config/apply', {
        method: 'POST',
        headers: authA,
        body: JSON.stringify({ config: cfg, dry_run: false, expected_revision: plan.before_revision, plan_hash: plan.plan_hash }),
      });
      return { status: applyRes.status, hasChanges: plan.has_changes };
    };
    assert.equal((await applyConfig(buildFlowsConfigEnvelope({
      flows: [reassignA, reassignB, reassignC],
      schedules: [{ slug: 'nightly-reassign', flowSlug: 'reassign-a', cron: '0 2 * * *', timezone: 'UTC' }],
    }))).status, 200);
    assert.equal((await applyConfig(buildFlowsConfigEnvelope({
      flows: [reassignA, reassignB, reassignC],
      schedules: [{ slug: 'nightly-reassign', flowSlug: 'reassign-b', cron: '0 2 * * *', timezone: 'UTC' }],
    }))).status, 200);

    failDeleteScheduleIds.add('nightly-reassign');
    assert.equal((await applyConfig(buildFlowsConfigEnvelope({
      flows: [reassignA, reassignB, reassignC],
      schedules: [{ slug: 'nightly-reassign', flowSlug: 'reassign-b', cron: '0 2 * * *', timezone: 'UTC', enabled: false }],
    }))).status, 500);

    assert.equal((await app.request('/v1/flows/reassign-a/publish', { method: 'POST', headers: authA, body: '{}' })).status, 200);
    assert.equal((await app.request('/v1/flows/reassign-b/publish', { method: 'POST', headers: authA, body: '{}' })).status, 500);
    const unchangedA = await applyConfig(buildFlowsConfigEnvelope({ flows: [reassignA] }));
    assert.equal(unchangedA.hasChanges, false);
    assert.equal(unchangedA.status, 200);
    const changedA = await applyConfig(buildFlowsConfigEnvelope({ flows: [{ ...reassignA, title: 'Reassign Flow A v2' }] }));
    assert.equal(changedA.hasChanges, true);
    assert.equal(changedA.status, 200);
    const unchangedB = await applyConfig(buildFlowsConfigEnvelope({ flows: [reassignB] }));
    assert.equal(unchangedB.hasChanges, false);
    assert.equal(unchangedB.status, 500);
    assert.equal((await app.request('/v1/flows/reassign-c/publish', { method: 'POST', headers: authA, body: '{}' })).status, 200);

    failDeleteScheduleIds.delete('nightly-reassign');
    assert.equal((await app.request('/v1/flows/reassign-b/publish', { method: 'POST', headers: authA, body: '{}' })).status, 200);
    assert.ok(deletedSchedules.some(entry => entry.orgId === orgA && entry.scheduleId === 'nightly-reassign'));

    failDeleteScheduleIds.add('nightly-reassign');
    await withOrgTx(appPool, orgA, client =>
      client.query(
        "INSERT INTO fl_state_kv (org_id,namespace,key,value_json,expires_at) VALUES ($1,'_schedule_outbox','nightly-reassign',$2,NULL) ON CONFLICT (org_id,namespace,key) DO UPDATE SET value_json=EXCLUDED.value_json,expires_at=NULL,updated_at=now()",
        [orgA, JSON.stringify({ op: 'delete', scheduleId: 'nightly-reassign' })],
      ),
    );
    assert.equal((await app.request('/v1/flows/reassign-a/publish', { method: 'POST', headers: authA, body: '{}' })).status, 200);
    assert.equal((await app.request('/v1/flows/reassign-b/publish', { method: 'POST', headers: authA, body: '{}' })).status, 500);
    assert.equal((await applyConfig(buildFlowsConfigEnvelope({ flows: [{ ...reassignA, title: 'Reassign Flow A v2' }] }))).status, 200);
    assert.equal((await applyConfig(buildFlowsConfigEnvelope({ flows: [reassignB] }))).status, 500);
    failDeleteScheduleIds.delete('nightly-reassign');
    assert.equal((await app.request('/v1/flows/reassign-b/publish', { method: 'POST', headers: authA, body: '{}' })).status, 200);

    // Bulk poll admission edge cases: intra-batch duplicates, partial quota exhaustion rollback,
    // and partial workflow start failure refund without advancing cursor.
    const bulkOrg = `org_bulk_poll_${randomUUID().slice(0, 8)}`;
    const bulkStarted: string[] = [];
    const failKeys = new Set<string>();
    const bulkApp = createApp({
      pool: appPool,
      authResolver: createStaticTokenAuthResolver({
        bulkAdmin: { orgId: bulkOrg, actorId: 'bulk_adm', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      }),
      ingressResolver: () => null,
      internalAuthSecret: internalSecret,
      nowSec: () => nowSec,
      workflowStarter: {
        async startWorkflow(req) {
          for (const key of failKeys) {
            if (req.workflowId.endsWith(`:${key}`)) {
              throw new WorkflowBridgeError('confirmed failure', 400, true);
            }
          }
          bulkStarted.push(req.workflowId);
          return { workflowId: req.workflowId, runId: `brun_${bulkStarted.length}` };
        },
        async syncSchedule() {},
        async deleteSchedule() {},
        listConnectTools: listTop25ConnectTools,
      },
    });
    const bulkAuth = { authorization: 'Bearer bulkAdmin', 'content-type': 'application/json' };
    const bulkPollDef = { ...pollDef, slug: 'bulk-edge-poll', title: 'Bulk Edge Poll' };
    assert.equal((await bulkApp.request('/v1/flows', { method: 'POST', headers: bulkAuth, body: JSON.stringify({ slug: bulkPollDef.slug, title: bulkPollDef.title }) })).status, 201);
    assert.equal((await bulkApp.request(`/v1/flows/${bulkPollDef.slug}/versions`, { method: 'POST', headers: bulkAuth, body: JSON.stringify(bulkPollDef) })).status, 201);
    assert.equal((await bulkApp.request(`/v1/flows/${bulkPollDef.slug}/publish`, { method: 'POST', headers: bulkAuth, body: '{}' })).status, 200);

    // Intra-batch duplicate keys deduplicated cleanly
    const dupBatch = await bulkApp.request(`/v1/triggers/poll/${bulkPollDef.slug}`, {
      method: 'POST',
      headers: bulkAuth,
      body: JSON.stringify({
        items: [
          { key: 'b1', payload: { dispute_id: 'b1' } },
          { key: 'b2', payload: { dispute_id: 'b2' } },
          { key: 'b1', payload: { dispute_id: 'b1' } },
          { key: 'b3', payload: { dispute_id: 'b3' } },
        ],
        nextCursor: 'bulk_c1',
      }),
    });
    assert.equal(dupBatch.status, 202);
    const dupBatchBody = (await dupBatch.json()) as { started: unknown[]; duplicates: unknown[]; cursor: string; revision: number };
    assert.equal(dupBatchBody.started.length, 3);
    assert.equal(dupBatchBody.duplicates.length, 1);
    assert.equal(dupBatchBody.cursor, 'bulk_c1');
    assert.equal(dupBatchBody.revision, 1);

    // Partial failure refunds quota for confirmed_not_started item, keeps successful items deduped, and leaves cursor unchanged
    failKeys.add('b5');
    const partialFailRes = await bulkApp.request(`/v1/triggers/poll/${bulkPollDef.slug}`, {
      method: 'POST',
      headers: bulkAuth,
      body: JSON.stringify({
        items: [
          { key: 'b4', payload: { dispute_id: 'b4' } },
          { key: 'b5', payload: { dispute_id: 'b5' } },
          { key: 'b6', payload: { dispute_id: 'b6' } },
        ],
        nextCursor: 'bulk_c2',
      }),
    });
    assert.equal(partialFailRes.status, 503);
    const partialFailBody = (await partialFailRes.json()) as { started: unknown[]; failures: Array<{ key: string }> };
    assert.equal(partialFailBody.started.length, 2);
    assert.equal(partialFailBody.failures.length, 1);
    assert.equal(partialFailBody.failures[0]?.key, 'b5');

    // Retry succeeds: b4 & b6 deduplicated, b5 started, cursor advances to bulk_c2
    failKeys.delete('b5');
    const retryRes = await bulkApp.request(`/v1/triggers/poll/${bulkPollDef.slug}`, {
      method: 'POST',
      headers: bulkAuth,
      body: JSON.stringify({
        items: [
          { key: 'b4', payload: { dispute_id: 'b4' } },
          { key: 'b5', payload: { dispute_id: 'b5' } },
          { key: 'b6', payload: { dispute_id: 'b6' } },
        ],
        nextCursor: 'bulk_c2',
      }),
    });
    assert.equal(retryRes.status, 202);
    const retryBody = (await retryRes.json()) as { started: Array<{ key: string }>; duplicates: unknown[]; cursor: string; revision: number };
    assert.deepEqual(retryBody.started.map(s => s.key), ['b5']);
    assert.equal(retryBody.duplicates.length, 2);
    assert.equal(retryBody.cursor, 'bulk_c2');
    assert.equal(retryBody.revision, 2);

    // Partial quota exhaustion: allow only 2 more runs today (6 already started -> cap at 8),
    // send 4 fresh items -> admits exact 2, leaves zero phantom pending rows for q3/q4, and keeps cursor at bulk_c2
    const setQuotaRes = await bulkApp.request('/v1/quotas', {
      method: 'PUT',
      headers: bulkAuth,
      body: JSON.stringify({ max_runs_per_day: 8 }),
    });
    assert.equal(setQuotaRes.status, 200);
    const quotaBatchRes = await bulkApp.request(`/v1/triggers/poll/${bulkPollDef.slug}`, {
      method: 'POST',
      headers: bulkAuth,
      body: JSON.stringify({
        items: [
          { key: 'q1', payload: { dispute_id: 'q1' } },
          { key: 'q2', payload: { dispute_id: 'q2' } },
          { key: 'q3', payload: { dispute_id: 'q3' } },
          { key: 'q4', payload: { dispute_id: 'q4' } },
        ],
        nextCursor: 'bulk_c3',
      }),
    });
    assert.equal(quotaBatchRes.status, 429);
    const quotaBatchBody = (await quotaBatchRes.json()) as { started: Array<{ key: string }>; cursor: string; revision: number };
    assert.deepEqual(quotaBatchBody.started.map(s => s.key), ['q1', 'q2']);
    assert.equal(quotaBatchBody.cursor, 'bulk_c2');
    assert.equal(quotaBatchBody.revision, 2);
    const phantomRows = await withOrgTx(appPool, bulkOrg, client =>
      client.query<{ workflow_id: string }>("SELECT workflow_id FROM fl_runs WHERE workflow_id LIKE '%:q3' OR workflow_id LIKE '%:q4'"),
    );
    assert.equal(phantomRows.rows.length, 0, 'unadmitted poll items after quota cutoff must leave zero fl_runs rows');

    // H2 regression: concurrency=1 with stale pending run X in DB + ordered batch [fresh Y, X]
    // must reap stale X and admit Y without stalling in an infinite retry loop.
    const stallOrg = `org_stall_poll_${randomUUID().slice(0, 8)}`;
    const stallStarted: string[] = [];
    const stallApp = createApp({
      pool: appPool,
      authResolver: createStaticTokenAuthResolver({
        stallAdmin: { orgId: stallOrg, actorId: 'stall_adm', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      }),
      ingressResolver: () => null,
      internalAuthSecret: internalSecret,
      nowSec: () => nowSec,
      workflowStarter: {
        async startWorkflow(req) {
          stallStarted.push(req.workflowId);
          return { workflowId: req.workflowId, runId: `srun_${stallStarted.length}` };
        },
        async syncSchedule() {},
        async deleteSchedule() {},
        listConnectTools: listTop25ConnectTools,
      },
    });
    const stallAuth = { authorization: 'Bearer stallAdmin', 'content-type': 'application/json' };
    const stallPollDef = { ...pollDef, slug: 'stall-edge-poll', title: 'Stall Edge Poll' };
    const stallFlowRes = await stallApp.request('/v1/flows', { method: 'POST', headers: stallAuth, body: JSON.stringify({ slug: stallPollDef.slug, title: stallPollDef.title }) });
    assert.equal(stallFlowRes.status, 201);
    const { id: stallFlowId } = (await stallFlowRes.json()) as { id: string };
    const stallVerRes = await stallApp.request(`/v1/flows/${stallPollDef.slug}/versions`, { method: 'POST', headers: stallAuth, body: JSON.stringify(stallPollDef) });
    assert.equal(stallVerRes.status, 201);
    const { id: stallVerId } = (await stallVerRes.json()) as { id: string };
    assert.equal((await stallApp.request(`/v1/flows/${stallPollDef.slug}/publish`, { method: 'POST', headers: stallAuth, body: '{}' })).status, 200);
    assert.equal((await stallApp.request('/v1/quotas', { method: 'PUT', headers: stallAuth, body: JSON.stringify({ max_concurrent_runs: 1 }) })).status, 200);

    // Seed stale pending run X (started 600s ago, lease expired 540s ago) for key "stale_x"
    await withOrgTx(appPool, stallOrg, async client => {
      const staleRunId = randomUUID();
      await client.query(
        "INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,started_at,lease_expires_at) VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,'{}'::jsonb,to_timestamp($8::double precision - 600),to_timestamp($8::double precision - 540))",
        [staleRunId, stallOrg, stallFlowId, stallVerId, `${stallOrg}:${stallPollDef.slug}:poll:placeholder_x`, `pending:${staleRunId}`, 'evt_stale_x', nowSec],
      );
    });
    // Replace placeholder_x with the exact source-scoped workflow_id used by stallPollDef
    const scopedProbe = await stallApp.request(`/v1/triggers/poll/${stallPollDef.slug}`, {
      method: 'POST',
      headers: stallAuth,
      body: JSON.stringify({
        items: [
          { key: 'fresh_y', payload: { dispute_id: 'fresh_y' } },
          { key: 'stale_x', payload: { dispute_id: 'stale_x' } },
        ],
        nextCursor: 'stall_c1',
      }),
    });
    assert.equal(scopedProbe.status, 429);
    const scopedProbeBody = (await scopedProbe.json()) as { started: Array<{ key: string; workflow_id: string }> };
    assert.deepEqual(scopedProbeBody.started.map(s => s.key), ['fresh_y']);
    const scopePrefix = scopedProbeBody.started[0]!.workflow_id.replace(/:fresh_y$/, '');
    // Now mark fresh_y succeeded and seed an exact-matching stale pending run for "stale_x2" so [fresh_y2, stale_x2] hits the exact collision!
    await withOrgTx(appPool, stallOrg, async client => {
      await client.query("UPDATE fl_runs SET status='succeeded',finished_at=now() WHERE workflow_id=$1", [scopedProbeBody.started[0]!.workflow_id]);
      const stale2Id = randomUUID();
      await client.query(
        "INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,started_at,lease_expires_at) VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,'{}'::jsonb,to_timestamp($8::double precision - 600),to_timestamp($8::double precision - 540))",
        [stale2Id, stallOrg, stallFlowId, stallVerId, `${scopePrefix}:stale_x2`, `pending:${stale2Id}`, 'evt_stale_x2', nowSec],
      );
    });
    const exactCollisionRes = await stallApp.request(`/v1/triggers/poll/${stallPollDef.slug}`, {
      method: 'POST',
      headers: stallAuth,
      body: JSON.stringify({
        items: [
          { key: 'fresh_y2', payload: { dispute_id: 'fresh_y2' } },
          { key: 'stale_x2', payload: { dispute_id: 'stale_x2' } },
        ],
        nextCursor: 'stall_c2',
      }),
    });
    assert.equal(exactCollisionRes.status, 429);
    const exactCollisionBody = (await exactCollisionRes.json()) as { started: Array<{ key: string }> };
    assert.deepEqual(exactCollisionBody.started.map(s => s.key), ['fresh_y2']);
    const stale2Row = await withOrgTx(appPool, stallOrg, client =>
      client.query<{ status: string }>('SELECT status FROM fl_runs WHERE workflow_id=$1', [`${scopePrefix}:stale_x2`]),
    );
    assert.equal(stale2Row.rows[0]?.status, 'timed_out');

    const waveOrg = `org_wave_poll_${randomUUID().slice(0, 8)}`;
    const waveApp = createApp({
      pool: appPool,
      authResolver: createStaticTokenAuthResolver({
        waveAdmin: { orgId: waveOrg, actorId: 'wave_adm', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      }),
      ingressResolver: () => null,
      internalAuthSecret: internalSecret,
      nowSec: () => nowSec,
      workflowStarter: {
        async startWorkflow(req) {
          if (req.workflowId.endsWith(':w19')) {
            const err = new Error('simulated_not_started') as Error & { code?: string };
            err.code = 'ECONNREFUSED';
            throw err;
          }
          return { workflowId: req.workflowId, runId: `wrun_${req.workflowId}` };
        },
        async syncSchedule() {},
        async deleteSchedule() {},
        listConnectTools: listTop25ConnectTools,
      },
    });
    const waveAuth = { authorization: 'Bearer waveAdmin', 'content-type': 'application/json' };
    const wavePollDef = { ...pollDef, slug: 'wave-stop-poll', title: 'Wave Stop Poll' };
    assert.equal((await waveApp.request('/v1/flows', { method: 'POST', headers: waveAuth, body: JSON.stringify({ slug: wavePollDef.slug, title: wavePollDef.title }) })).status, 201);
    assert.equal((await waveApp.request(`/v1/flows/${wavePollDef.slug}/versions`, { method: 'POST', headers: waveAuth, body: JSON.stringify(wavePollDef) })).status, 201);
    assert.equal((await waveApp.request(`/v1/flows/${wavePollDef.slug}/publish`, { method: 'POST', headers: waveAuth, body: '{}' })).status, 200);
    const waveItems = [
      ...Array.from({ length: 20 }, (_, i) => ({ key: `w${i}`, payload: { dispute_id: `w${i}` } })),
      { key: 'w20', payload: { dispute_id: 'w20' } },
      { key: 'w0', payload: { dispute_id: 'w0' } },
    ];
    const waveRes = await waveApp.request(`/v1/triggers/poll/${wavePollDef.slug}`, {
      method: 'POST',
      headers: waveAuth,
      body: JSON.stringify({ items: waveItems, nextCursor: 'wave_c1' }),
    });
    assert.equal(waveRes.status, 503);
    const waveBody = (await waveRes.json()) as { started: Array<{ key: string }>; duplicates: Array<{ key: string }>; failures: Array<{ key: string }> };
    assert.equal(waveBody.started.length, 19);
    assert.deepEqual(waveBody.failures.map(f => f.key), ['w19']);
    assert.deepEqual(waveBody.duplicates, []);

    const twoFlowOrg = `org_two_flow_${randomUUID().slice(0, 8)}`;
    const twoFlowApp = createApp({
      pool: appPool,
      authResolver: createStaticTokenAuthResolver({
        tfAdmin: { orgId: twoFlowOrg, actorId: 'tf_adm', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      }),
      ingressResolver: () => null,
      internalAuthSecret: internalSecret,
      nowSec: () => nowSec,
      workflowStarter: {
        async startWorkflow(req) {
          return { workflowId: req.workflowId, runId: `tfrun_${req.workflowId}` };
        },
        async syncSchedule() {},
        async deleteSchedule() {},
        listConnectTools: listTop25ConnectTools,
      },
    });
    const tfAuth = { authorization: 'Bearer tfAdmin', 'content-type': 'application/json' };
    const tfDefA = { ...pollDef, slug: 'two-flow-a', title: 'Two Flow A' };
    const tfDefB = { ...pollDef, slug: 'two-flow-b', title: 'Two Flow B' };
    const tfFlowARes = await twoFlowApp.request('/v1/flows', { method: 'POST', headers: tfAuth, body: JSON.stringify({ slug: tfDefA.slug, title: tfDefA.title }) });
    const tfFlowBRes = await twoFlowApp.request('/v1/flows', { method: 'POST', headers: tfAuth, body: JSON.stringify({ slug: tfDefB.slug, title: tfDefB.title }) });
    const { id: tfFlowAId } = (await tfFlowARes.json()) as { id: string };
    const { id: tfFlowBId } = (await tfFlowBRes.json()) as { id: string };
    const tfVerARes = await twoFlowApp.request(`/v1/flows/${tfDefA.slug}/versions`, { method: 'POST', headers: tfAuth, body: JSON.stringify(tfDefA) });
    const tfVerBRes = await twoFlowApp.request(`/v1/flows/${tfDefB.slug}/versions`, { method: 'POST', headers: tfAuth, body: JSON.stringify(tfDefB) });
    const { id: tfVerAId } = (await tfVerARes.json()) as { id: string };
    const { id: tfVerBId } = (await tfVerBRes.json()) as { id: string };
    assert.equal((await twoFlowApp.request(`/v1/flows/${tfDefA.slug}/publish`, { method: 'POST', headers: tfAuth, body: '{}' })).status, 200);
    assert.equal((await twoFlowApp.request(`/v1/flows/${tfDefB.slug}/publish`, { method: 'POST', headers: tfAuth, body: '{}' })).status, 200);

    const probeA = await twoFlowApp.request(`/v1/triggers/poll/${tfDefA.slug}`, {
      method: 'POST',
      headers: tfAuth,
      body: JSON.stringify({ items: [{ key: 'seed_a', payload: { dispute_id: 'seed_a' } }] }),
    });
    const probeB = await twoFlowApp.request(`/v1/triggers/poll/${tfDefB.slug}`, {
      method: 'POST',
      headers: tfAuth,
      body: JSON.stringify({ items: [{ key: 'seed_b', payload: { dispute_id: 'seed_b' } }] }),
    });
    const prefixA = ((await probeA.json()) as { started: Array<{ workflow_id: string }> }).started[0]!.workflow_id.replace(/:seed_a$/, '');
    const prefixB = ((await probeB.json()) as { started: Array<{ workflow_id: string }> }).started[0]!.workflow_id.replace(/:seed_b$/, '');

    assert.equal((await twoFlowApp.request('/v1/quotas', { method: 'PUT', headers: tfAuth, body: JSON.stringify({ max_concurrent_runs: 2 }) })).status, 200);
    await withOrgTx(appPool, twoFlowOrg, async client => {
      await client.query("UPDATE fl_runs SET status='succeeded',finished_at=now()");
      for (const [fId, vId, wfId] of [
        [tfFlowAId, tfVerAId, `${prefixA}:stale_a`],
        [tfFlowBId, tfVerBId, `${prefixB}:stale_b`],
      ] as const) {
        const rid = randomUUID();
        await client.query(
          "INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,started_at,lease_expires_at) VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,'{}'::jsonb,to_timestamp($8::double precision - 600),to_timestamp($8::double precision - 540))",
          [rid, twoFlowOrg, fId, vId, wfId, `pending:${rid}`, `evt_${rid}`, nowSec],
        );
      }
    });
    const [resA, resB] = await Promise.all([
      twoFlowApp.request(`/v1/triggers/poll/${tfDefA.slug}`, {
        method: 'POST',
        headers: tfAuth,
        body: JSON.stringify({
          items: [
            { key: 'fresh_a', payload: { dispute_id: 'fresh_a' } },
            { key: 'stale_a', payload: { dispute_id: 'stale_a' } },
          ],
        }),
      }),
      twoFlowApp.request(`/v1/triggers/poll/${tfDefB.slug}`, {
        method: 'POST',
        headers: tfAuth,
        body: JSON.stringify({
          items: [
            { key: 'fresh_b', payload: { dispute_id: 'fresh_b' } },
            { key: 'stale_b', payload: { dispute_id: 'stale_b' } },
          ],
        }),
      }),
    ]);
    assert.ok(resA.status === 202 || resA.status === 429, `Flow A unexpected status ${resA.status}`);
    assert.ok(resB.status === 202 || resB.status === 429, `Flow B unexpected status ${resB.status}`);
    const bodyA = (await resA.json()) as { started: Array<{ key: string }> };
    const bodyB = (await resB.json()) as { started: Array<{ key: string }> };
    assert.equal(
      bodyA.started.length + bodyB.started.length,
      2,
      `expected exactly 2 runs admitted across concurrent flows under max_concurrent_runs=2, got A=${bodyA.started.length} B=${bodyB.started.length}`,
    );
    const remainingExpired = await withOrgTx(appPool, twoFlowOrg, client =>
      client.query<{ workflow_id: string }>(
        "SELECT workflow_id FROM fl_runs WHERE status='pending' AND lease_expires_at <= to_timestamp($1::double precision)",
        [nowSec],
      ),
    );
    assert.equal(remainingExpired.rows.length, 0, 'both stale pending rows must be reaped or reclaimed');
  } finally {
    if (appPool) await appPool.end();
    await adminPool.end();
  }
});
