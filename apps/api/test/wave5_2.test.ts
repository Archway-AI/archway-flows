import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { applyControlPlaneSchema, createPool, withOrgTx } from '@archwayai/flows-db';
import {
  createApp,
  createStaticTokenAuthResolver,
  signInternalRequest,
  TenantRateLimiter,
} from '../dist/index.js';

const url = process.env.FLOWS_TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://flows_admin:flows_dev_password@127.0.0.1:15439/archway_flows_dev';
const appPassword = process.env.FLOWS_TEST_APP_PASSWORD ?? 'flows_test_app_password_2026';
const required = process.env.FLOWS_REQUIRE_PG === '1' || Boolean(process.env.FLOWS_TEST_DATABASE_URL);

async function parseSseEvents(response: Response): Promise<Array<{ event: string; data: unknown }>> {
  const events: Array<{ event: string; data: unknown }> = [];
  const reader = response.body!.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx = buffer.indexOf('\n\n');
    while (idx !== -1) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      let event = 'message';
      const dataLines: string[] = [];
      for (const line of block.split('\n')) {
        if (!line || line.startsWith(':')) continue;
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
      if (dataLines.length) {
        events.push({ event, data: JSON.parse(dataLines.join('\n')) });
      }
      idx = buffer.indexOf('\n\n');
    }
  }
  return events;
}

test('POST /v1/copilot/draft enforces RBAC, body limits, profile validation, failure auditing, and rate limits', async () => {
  const auditRows: Array<{ action: string; metadata: Record<string, unknown> }> = [];
  const client = {
    async query(sql: string, args: unknown[] = []) {
      if (sql.includes('INSERT INTO fl_audit_log')) {
        auditRows.push({
          action: String(args[4]),
          metadata: JSON.parse(String(args[8] ?? '{}')) as Record<string, unknown>,
        });
      }
      return { rows: [] };
    },
    release() {},
  };

  const limiter = new TenantRateLimiter({ capacity: 4, refillPerSec: 0.01 });
  const app = createApp({
    pool: { connect: async () => client } as unknown as Pool,
    ingressRateLimiter: limiter,
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_a', actorId: 'ed_1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
      viewer: { orgId: 'org_a', actorId: 'vw_1', orgRole: 'viewer', scopes: ['flows:read'] },
      noWrite: { orgId: 'org_a', actorId: 'ed_2', orgRole: 'editor', scopes: ['flows:read'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: { async startWorkflow() { throw new Error('unused'); } },
  });

  const headers = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });

  assert.equal(
    (await app.request('/v1/copilot/draft', { method: 'POST', headers: headers('viewer'), body: JSON.stringify({ prompt: 'High value order hold with approval' }) })).status,
    403,
  );
  assert.equal(
    (await app.request('/v1/copilot/draft', { method: 'POST', headers: headers('noWrite'), body: JSON.stringify({ prompt: 'High value order hold with approval' }) })).status,
    403,
  );

  const oversized = await app.request('/v1/copilot/draft', {
    method: 'POST',
    headers: headers('editor'),
    body: JSON.stringify({ prompt: 'a'.repeat(300 * 1024) }),
  });
  assert.equal(oversized.status, 413);

  const badProfile = await app.request('/v1/copilot/draft', {
    method: 'POST',
    headers: headers('editor'),
    body: JSON.stringify({ prompt: 'Hold high-value orders', connectProfileSlug: 'bad profile!' }),
  });
  assert.equal(badProfile.status, 400);

  const syntheticSecret = ['sk', 'live', '1234567890abcdefghijklmnop'].join('_');
  const secretRes = await app.request('/v1/copilot/draft', {
    method: 'POST',
    headers: headers('editor'),
    body: JSON.stringify({ prompt: `Use ${syntheticSecret} to hold high-value orders` }),
  });
  assert.equal(secretRes.status, 422);
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0]!.action, 'copilot.draft_rejected');
  assert.equal(auditRows[0]!.metadata.code, 'raw_secrets_forbidden');
  assert.equal(Object.hasOwn(auditRows[0]!.metadata, 'prompt'), false);

  const okRes = await app.request('/v1/copilot/draft', {
    method: 'POST',
    headers: headers('editor'),
    body: JSON.stringify({ prompt: 'When a high-value order over $500 is created, require approval and hold fulfillment.' }),
  });
  assert.equal(okRes.status, 200);
  const okBody = (await okRes.json()) as {
    ok: boolean;
    mode: string;
    validation: { ok: boolean };
    simulation: { ok: boolean; executedExternalWrites: number };
    definition: { slug: string; nodes: unknown[] };
  };
  assert.equal(okBody.ok, true);
  assert.equal(okBody.mode, 'deterministic');
  assert.equal(okBody.validation.ok, true);
  assert.equal(okBody.simulation.ok, true);
  assert.equal(okBody.simulation.executedExternalWrites, 0);
  assert.ok(okBody.definition.nodes.length >= 3);
  assert.equal(auditRows.length, 2);
  assert.equal(auditRows[1]!.action, 'copilot.draft_generated');
  assert.equal(Object.hasOwn(auditRows[1]!.metadata, 'prompt'), false);

  const missingSlugRes = await app.request('/v1/copilot/draft', {
    method: 'POST',
    headers: headers('editor'),
    body: JSON.stringify({ prompt: 'Hold high-value orders', currentFlowSlug: 'does-not-exist' }),
  });
  assert.equal(missingSlugRes.status, 404);

  const rateLimited = await app.request('/v1/copilot/draft', {
    method: 'POST',
    headers: headers('editor'),
    body: JSON.stringify({ prompt: 'Hold high-value orders' }),
  });
  assert.equal(rateLimited.status, 429);
});

test('GET /v1/runs/:runId/stream enforces Postgres 18 FORCE RLS, incremental metadata polling, truncation caps, and org/global stream limits', async t => {
  const adminPool = createPool(url);
  try {
    await adminPool.query('SELECT 1');
  } catch (error) {
    await adminPool.end();
    if (required) throw error;
    t.skip('Postgres unavailable for live SSE RLS test');
    return;
  }

  let appPool: Pool | null = null;
  try {
    await applyControlPlaneSchema(adminPool, { appPassword });

    const parsedUrl = new URL(url);
    parsedUrl.username = 'flows_app';
    parsedUrl.password = appPassword;
    appPool = createPool(parsedUrl.toString());

    const orgA = `org_sse_a_${randomUUID().slice(0, 8)}`;
    const orgB = `org_sse_b_${randomUUID().slice(0, 8)}`;
    const flowId = randomUUID();
    const versionId = randomUUID();
    const runRecordId = randomUUID();
    const terminalRunId = randomUUID();
    const orgBFlowId = randomUUID();
    const orgBVersionId = randomUUID();
    const orgBRunId = randomUUID();

    await withOrgTx(appPool, orgA, async client => {
      await client.query(
        "INSERT INTO fl_flows (id,org_id,slug,title,status) VALUES ($1,$2,$3,$4,'active')",
        [flowId, orgA, 'sse-test-flow', 'SSE Test Flow'],
      );
      await client.query(
        "INSERT INTO fl_flow_versions (id,org_id,flow_id,version_num,definition_json,content_sha256,schema_pins_json,published_by) VALUES ($1,$2,$3,1,$4,$5,'{}','tester')",
        [
          versionId,
          orgA,
          flowId,
          JSON.stringify({
            schema: 'archway.flows.definition.v1',
            slug: 'sse-test-flow',
            title: 'SSE Test Flow',
            tenant: { connectProfileSlug: 'default' },
            trigger: { id: 'start', type: 'manual' },
            nodes: [{ id: 'step_1', type: 'noop' }],
            edges: [{ from: 'start', port: 'out', to: 'step_1' }],
          }),
          'sha256:' + 'a'.repeat(64),
        ],
      );
      await client.query('UPDATE fl_flows SET active_version_id=$2 WHERE id=$1', [flowId, versionId]);
      await client.query(
        "INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,started_at) VALUES ($1,$2,$3,$4,$5,$6,'running','evt_sse_1','{}',now())",
        [runRecordId, orgA, flowId, versionId, `${orgA}:sse:1`, `run_${runRecordId}`],
      );
      await client.query(
        "INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,started_at,finished_at) VALUES ($1,$2,$3,$4,$5,$6,'succeeded','evt_sse_2',$7::jsonb,now(),now())",
        [terminalRunId, orgA, flowId, versionId, `${orgA}:sse:2`, `run_${terminalRunId}`, JSON.stringify({ huge_trigger: 't'.repeat(600 * 1024) })],
      );
      const hugePayload = JSON.stringify({ blob: 'x'.repeat(300 * 1024) });
      await client.query(
        "INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,output_json,duration_ms,started_at,finished_at) VALUES ($1,$2,$3,'huge_step',1,'succeeded',$4::jsonb,10,now(),now())",
        [randomUUID(), orgA, terminalRunId, hugePayload],
      );
      const mediumPayload = JSON.stringify({ blob: 'y'.repeat(52 * 1024) });
      for (let i = 0; i < 15; i++) {
        await client.query(
          "INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,output_json,duration_ms,started_at,finished_at) VALUES ($1,$2,$3,$4,1,'succeeded',$5::jsonb,5,now(),now())",
          [randomUUID(), orgA, terminalRunId, `med_${i}`, mediumPayload],
        );
      }
      await client.query(
        "INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,output_json,duration_ms,started_at,finished_at) VALUES ($1,$2,$3,'tail_small',1,'succeeded','{\"ok\":1}'::jsonb,2,now() + interval '1 second',now() + interval '1 second')",
        [randomUUID(), orgA, terminalRunId],
      );
    });

    await withOrgTx(appPool, orgB, async client => {
      await client.query(
        "INSERT INTO fl_flows (id,org_id,slug,title,status) VALUES ($1,$2,$3,$4,'active')",
        [orgBFlowId, orgB, 'sse-org-b', 'Org B Flow'],
      );
      await client.query(
        "INSERT INTO fl_flow_versions (id,org_id,flow_id,version_num,definition_json,content_sha256,schema_pins_json,published_by) VALUES ($1,$2,$3,1,$4,$5,'{}','tester')",
        [
          orgBVersionId,
          orgB,
          orgBFlowId,
          JSON.stringify({
            schema: 'archway.flows.definition.v1',
            slug: 'sse-org-b',
            title: 'Org B Flow',
            tenant: { connectProfileSlug: 'default' },
            trigger: { id: 'start', type: 'manual' },
            nodes: [{ id: 'step_b', type: 'noop' }],
            edges: [{ from: 'start', port: 'out', to: 'step_b' }],
          }),
          'sha256:' + 'b'.repeat(64),
        ],
      );
      await client.query('UPDATE fl_flows SET active_version_id=$2 WHERE id=$1', [orgBFlowId, orgBVersionId]);
      await client.query(
        "INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,started_at) VALUES ($1,$2,$3,$4,$5,$6,'running','evt_sse_b','{}',now())",
        [orgBRunId, orgB, orgBFlowId, orgBVersionId, `${orgB}:sse:1`, `run_${orgBRunId}`],
      );
    });

    const app = createApp({
      pool: appPool,
      authResolver: createStaticTokenAuthResolver({
        tokenA: { orgId: orgA, actorId: 'user_a', orgRole: 'viewer', scopes: ['flows:read'] },
        tokenB: { orgId: orgB, actorId: 'user_b', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
        noScope: { orgId: orgA, actorId: 'user_ns', orgRole: 'viewer', scopes: [] },
      }),
      ingressResolver: () => null,
      internalAuthSecret: 'secret',
      ssePollIntervalMs: 250,
      sseHeartbeatMs: 500,
      sseMaxDurationMs: 4000,
      sseMaxStreamsPerOrg: 2,
      sseMaxTotalStreams: 1,
      workflowStarter: { async startWorkflow() { throw new Error('unused'); } },
    });

    const noScopeRes = await app.request(`/v1/runs/${runRecordId}/stream`, {
      headers: { authorization: 'Bearer noScope' },
    });
    assert.equal(noScopeRes.status, 403);

    const noScopeStepsRes = await app.request(`/v1/runs/${terminalRunId}/steps`, {
      headers: { authorization: 'Bearer noScope' },
    });
    assert.equal(noScopeStepsRes.status, 403);

    const bogusStatusRes = await app.request('/v1/runs?status=not_a_real_status', {
      headers: { authorization: 'Bearer tokenA' },
    });
    assert.equal(bogusStatusRes.status, 400);

    const boundedStepsRes = await app.request(`/v1/runs/${terminalRunId}/steps`, {
      headers: { authorization: 'Bearer tokenA' },
    });
    assert.equal(boundedStepsRes.status, 200);
    const boundedStepsBody = (await boundedStepsRes.json()) as { steps: Array<Record<string, unknown>> };
    assert.equal(boundedStepsBody.steps.find(s => s.node_id === 'huge_step')?.output_truncated, true);
    assert.equal(boundedStepsBody.steps.find(s => s.node_id === 'huge_step')?.output_json, undefined);
    assert.ok(boundedStepsBody.steps.some(s => String(s.node_id).startsWith('med_') && s.output_truncated === true));
    assert.equal(boundedStepsBody.steps.find(s => s.node_id === 'tail_small')?.output_truncated, true);
    assert.equal(boundedStepsBody.steps.find(s => s.node_id === 'tail_small')?.output_json, undefined);

    const crossTenant = await app.request(`/v1/runs/${runRecordId}/stream`, {
      headers: { authorization: 'Bearer tokenB' },
    });
    assert.equal(crossTenant.status, 404);

    const terminalRes = await app.request(`/v1/runs/${terminalRunId}/stream`, {
      headers: { authorization: 'Bearer tokenA' },
    });
    assert.equal(terminalRes.status, 200);
    assert.match(terminalRes.headers.get('content-type') ?? '', /^text\/event-stream/);
    assert.equal(terminalRes.headers.get('x-accel-buffering'), 'no');
    const terminalEvents = await parseSseEvents(terminalRes);
    assert.equal(terminalEvents[0]?.event, 'snapshot');
    const snapSteps = (terminalEvents[0]!.data as { steps: Array<Record<string, unknown>> }).steps;
    assert.equal(snapSteps.find(s => s.node_id === 'huge_step')?.output_truncated, true);
    assert.equal(snapSteps.find(s => s.node_id === 'huge_step')?.output_json, undefined);
    const snapshotEncodedBytes = new TextEncoder().encode(JSON.stringify(terminalEvents[0]!.data)).byteLength;
    assert.ok(snapshotEncodedBytes < 600 * 1024, `Snapshot exceeded safe SSE frame budget: ${snapshotEncodedBytes}`);
    assert.equal(Object.hasOwn((terminalEvents[0]!.data as { run: Record<string, unknown> }).run, 'trigger_payload_json'), false);
    assert.ok(snapSteps.some(s => String(s.node_id).startsWith('med_') && s.output_truncated === true));
    assert.equal(terminalEvents.at(-1)?.event, 'done');

    const liveRes = await app.request(`/v1/runs/${runRecordId}/stream`, {
      headers: { authorization: 'Bearer tokenA' },
    });
    assert.equal(liveRes.status, 200);

    const globalCapHit = await app.request(`/v1/runs/${orgBRunId}/stream`, {
      headers: { authorization: 'Bearer tokenB' },
    });
    assert.equal(globalCapHit.status, 429);
    assert.equal(globalCapHit.headers.get('retry-after'), '5');

    const poolForUpdates = appPool;
    const updateTimer = setTimeout(async () => {
      await withOrgTx(poolForUpdates, orgA, async client => {
        await client.query(
          "INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,output_json,duration_ms,ledger_receipt_id,started_at,finished_at) VALUES ($1,$2,$3,'step_1',1,'succeeded','{\"ok\":true}',17,'rcpt_live_001',now(),now())",
          [randomUUID(), orgA, runRecordId],
        );
        await client.query(
          "UPDATE fl_runs SET status='succeeded',finished_at=now() WHERE id=$1",
          [runRecordId],
        );
      });
    }, 100);

    const liveEvents = await parseSseEvents(liveRes);
    clearTimeout(updateTimer);

    assert.equal(liveEvents[0]?.event, 'snapshot');
    const stepEvent = liveEvents.find(ev => ev.event === 'step');
    assert.ok(stepEvent, `Expected step SSE event, got: ${JSON.stringify(liveEvents)}`);
    assert.equal((stepEvent.data as Record<string, unknown>).node_id, 'step_1');
    assert.equal((stepEvent.data as Record<string, unknown>).ledger_receipt_id, 'rcpt_live_001');
    assert.deepEqual((stepEvent.data as Record<string, unknown>).output_json, { ok: true });
    assert.ok(liveEvents.some(ev => ev.event === 'status'));
    assert.equal(liveEvents.at(-1)?.event, 'done');

    const afterRelease = await app.request(`/v1/runs/${runRecordId}/stream`, {
      headers: { authorization: 'Bearer tokenA' },
    });
    assert.equal(afterRelease.status, 200);
    await afterRelease.text();

    const perOrgApp = createApp({
      pool: appPool,
      authResolver: createStaticTokenAuthResolver({
        tokenA: { orgId: orgA, actorId: 'user_a', orgRole: 'viewer', scopes: ['flows:read'] },
        tokenB: { orgId: orgB, actorId: 'user_b', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      }),
      ingressResolver: () => null,
      internalAuthSecret: 'secret',
      ssePollIntervalMs: 250,
      sseHeartbeatMs: 500,
      sseMaxDurationMs: 4000,
      sseMaxStreamsPerOrg: 1,
      sseMaxTotalStreams: 5,
      workflowStarter: { async startWorkflow() { throw new Error('unused'); } },
    });

    const orgARun2Id = randomUUID();
    await withOrgTx(appPool, orgA, async client => {
      await client.query(
        "INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json) VALUES ($1,$2,$3,$4,$5,$6,'running','evt_per_org','{}'::jsonb)",
        [orgARun2Id, orgA, flowId, versionId, `${orgA}:sse:perorg`, `run_${orgARun2Id}`],
      );
    });

    const orgACtrl = new AbortController();
    const orgBCtrl = new AbortController();
    const orgAStream1 = await perOrgApp.request(`/v1/runs/${orgARun2Id}/stream`, {
      headers: { authorization: 'Bearer tokenA' },
      signal: orgACtrl.signal,
    });
    assert.equal(orgAStream1.status, 200);

    const orgAStream2 = await perOrgApp.request(`/v1/runs/${orgARun2Id}/stream`, {
      headers: { authorization: 'Bearer tokenA' },
    });
    assert.equal(orgAStream2.status, 429);
    assert.equal(orgAStream2.headers.get('retry-after'), '5');

    const orgBStream1 = await perOrgApp.request(`/v1/runs/${orgBRunId}/stream`, {
      headers: { authorization: 'Bearer tokenB' },
      signal: orgBCtrl.signal,
    });
    assert.equal(orgBStream1.status, 200);

    orgACtrl.abort();
    orgBCtrl.abort();
    await orgAStream1.body?.cancel().catch(() => {});
    await orgBStream1.body?.cancel().catch(() => {});

    // Event-driven SSE wakeup: with a 5s fallback poll timer, writing via /internal/runs/:runId/steps/batch
    // wakes the stream immediately instead of waiting for the 5s poll interval.
    const wakeRunId = randomUUID();
    await withOrgTx(appPool, orgA, async client => {
      await client.query(
        "INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,started_at) VALUES ($1,$2,$3,$4,$5,$6,'running','evt_sse_wake','{}',now())",
        [wakeRunId, orgA, flowId, versionId, `${orgA}:sse:wake`, `run_${wakeRunId}`],
      );
    });
    const wakeApp = createApp({
      pool: appPool,
      authResolver: createStaticTokenAuthResolver({
        tokenA: { orgId: orgA, actorId: 'user_a', orgRole: 'viewer', scopes: ['flows:read'] },
      }),
      ingressResolver: () => null,
      internalAuthSecret: 'secret',
      ssePollIntervalMs: 5_000,
      sseHeartbeatMs: 10_000,
      sseMaxDurationMs: 15_000,
      workflowStarter: { async startWorkflow() { throw new Error('unused'); } },
    });
    const wakeStreamRes = await wakeApp.request(`/v1/runs/${wakeRunId}/stream`, {
      headers: { authorization: 'Bearer tokenA' },
    });
    assert.equal(wakeStreamRes.status, 200);
    const wakeStartedAt = Date.now();
    const wakeWriteTimer = setTimeout(() => {
      const stepPath = `/internal/runs/${wakeRunId}/steps/batch`;
      const payload = JSON.stringify({
        org_id: orgA,
        run_id: wakeRunId,
        steps: [
          {
            node_id: 'step_1',
            attempt: 1,
            status: 'succeeded',
            output_json: { instant: true },
            duration_ms: 4,
            run_status: 'succeeded',
          },
        ],
      });
      void wakeApp.request(stepPath, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-archway-org-id': orgA,
          'x-archway-internal-signature': signInternalRequest('POST', stepPath, payload, 'secret', Math.floor(Date.now() / 1000)),
        },
        body: payload,
      });
    }, 40);
    const wakeEvents = await parseSseEvents(wakeStreamRes);
    clearTimeout(wakeWriteTimer);
    const wakeElapsedMs = Date.now() - wakeStartedAt;
    assert.ok(wakeElapsedMs < 1_500, `Expected event-driven SSE wakeup well under 5s poll timer, took ${wakeElapsedMs}ms`);
    assert.equal(wakeEvents.find(ev => ev.event === 'step')?.event, 'step');
    assert.equal(wakeEvents.at(-1)?.event, 'done');

    const bpRunId = randomUUID();
    await withOrgTx(appPool, orgA, async client => {
      await client.query(
        "INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_event_id,trigger_payload_json,started_at) VALUES ($1,$2,$3,$4,$5,$6,'running','evt_sse_bp','{}',now())",
        [bpRunId, orgA, flowId, versionId, `${orgA}:sse:bp`, `run_${bpRunId}`],
      );
      for (let i = 0; i < 6; i++) {
        await client.query(
          "INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,output_json,started_at,finished_at) VALUES ($1,$2,$3,$4,1,'succeeded',$5::jsonb,now(),now())",
          [randomUUID(), orgA, bpRunId, `seed_${i}`, JSON.stringify({ pad: 'x'.repeat(13_000) })],
        );
      }
    });
    const bpApp = createApp({
      pool: appPool,
      authResolver: createStaticTokenAuthResolver({
        tokenA: { orgId: orgA, actorId: 'user_a', orgRole: 'viewer', scopes: ['flows:read'] },
      }),
      ingressResolver: () => null,
      internalAuthSecret: 'secret',
      ssePollIntervalMs: 5_000,
      sseHeartbeatMs: 10_000,
      sseMaxDurationMs: 2_000,
      workflowStarter: { async startWorkflow() { throw new Error('unused'); } },
    });
    const bpStreamRes = await bpApp.request(`/v1/runs/${bpRunId}/stream`, {
      headers: { authorization: 'Bearer tokenA' },
    });
    assert.equal(bpStreamRes.status, 200);
    await new Promise(r => setTimeout(r, 25));
    const bpStepPath = `/internal/runs/${bpRunId}/steps/batch`;
    const bpPayload = JSON.stringify({
      org_id: orgA,
      run_id: bpRunId,
      steps: [
        {
          node_id: 'finish_bp',
          attempt: 1,
          status: 'succeeded',
          output_json: { ok: true },
          duration_ms: 2,
          run_status: 'succeeded',
        },
      ],
    });
    const bpWriteRes = await bpApp.request(bpStepPath, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-archway-org-id': orgA,
        'x-archway-internal-signature': signInternalRequest('POST', bpStepPath, bpPayload, 'secret', Math.floor(Date.now() / 1000)),
      },
      body: bpPayload,
    });
    assert.equal(bpWriteRes.status, 200);
    await new Promise(r => setTimeout(r, 25));
    const bpEvents = await parseSseEvents(bpStreamRes);
    const bpDone = bpEvents.at(-1);
    assert.ok(
      bpEvents.some(ev => ev.event === 'step' && (ev.data as { node_id?: string }).node_id === 'finish_bp'),
      'draining >64KiB backpressured snapshot must wake and deliver finish_bp step',
    );
    assert.equal(bpDone?.event, 'done');
    assert.equal((bpDone?.data as { reason?: string }).reason, 'terminal');
  } finally {
    if (appPool) await appPool.end();
    await adminPool.end();
  }
});
