import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { applyControlPlaneSchema, createPool, withOrgTx } from '@archwayai/flows-db';
import { canonicalDigest, canonicalizeJson, sha256Hex } from '@archwayai/flows-config';
import { verifyRunProvenanceBundle } from '@archwayai/flows-extensions';
import { createApp, createStaticTokenAuthResolver } from '../dist/index.js';
import { AGENT_CALLBACKS_NAMESPACE, AGENT_CALLBACK_OUTBOX_NAMESPACE, MAX_CALLBACK_ATTEMPTS, buildCallbackKeyring, callbackPayloadSha256, encryptCallbackSecret } from '../dist/agent-callbacks.js';
import { createAgentCallbackDispatcher } from '../dist/agent-callback-dispatcher.js';

type Row = Record<string, any>;

const pinA = `sha256:${'a'.repeat(64)}`;
const pinB = `sha256:${'b'.repeat(64)}`;

const definition = (slug: string): Row => ({
  schema: 'archway.flows.definition.v1',
  slug,
  title: slug,
  tenant: { connectProfileSlug: 'store-primary' },
  trigger: { id: 'start', type: 'manual' },
  nodes: [
    { id: 'lookup', type: 'query', tool: 'shop_getOrder', schemaHash: pinA, args: { orderId: { $expr: 'trigger.order_id' } } },
    { id: 'notify', type: 'connect_tool', tool: 'slack_post', schemaHash: pinB, sideEffects: 'non_idempotent', idempotencyKey: { $expr: "concat('n-', trigger.order_id)" }, args: { text: 'hi' } },
    { id: 'done', type: 'noop' },
  ],
  edges: [
    { from: 'start', port: 'out', to: 'lookup' },
    { from: 'lookup', port: 'out', to: 'notify' },
    { from: 'notify', port: 'out', to: 'done' },
  ],
});

// pool.end() resolves before its connections are closed, and DROP DATABASE ... WITH (FORCE) would cut the open ones.
async function closePool(pool: Pool | null): Promise<void> {
  if (!pool) return;
  let open = pool.totalCount;
  const closed = new Promise<void>(resolve => {
    if (open === 0) resolve();
    pool.on('remove', () => {
      open -= 1;
      if (open === 0) resolve();
    });
  });
  await pool.end();
  await closed;
}

async function openIsolatedPools(t: { skip(reason?: string): void }): Promise<{ admin: Pool; pool: Pool; close(): Promise<void> } | null> {
  const url = process.env.FLOWS_TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://flows_admin:flows_dev_password@127.0.0.1:15439/archway_flows_dev';
  const password = process.env.FLOWS_TEST_APP_PASSWORD ?? 'flows_test_app_password_2026';
  const maintenance = createPool(url, {
    connectionTimeoutMillis: process.env.FLOWS_REQUIRE_PG === '1' || process.env.FLOWS_TEST_DATABASE_URL ? 5000 : 1000,
  });
  try {
    await maintenance.query('SELECT 1');
  } catch (error) {
    await maintenance.end();
    if (process.env.FLOWS_REQUIRE_PG === '1' || process.env.FLOWS_TEST_DATABASE_URL) throw error;
    t.skip('Postgres unavailable');
    return null;
  }
  const suffix = randomUUID().replace(/-/g, '').slice(0, 16);
  const dbName = `flows_prov_test_${suffix}`;
  const appRole = `flows_prov_app_${suffix}`;
  let admin: Pool | null = null;
  let pool: Pool | null = null;
  let createdDb = false;
  const close = async () => {
    await closePool(pool);
    await closePool(admin);
    if (createdDb) {
      await maintenance.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await maintenance.query(`DROP ROLE IF EXISTS "${appRole}"`);
    }
    await maintenance.end();
  };
  try {
    await maintenance.query(`CREATE DATABASE "${dbName}"`);
    createdDb = true;
    const dbUrl = new URL(url);
    dbUrl.pathname = `/${dbName}`;
    admin = createPool(dbUrl.toString());
    await applyControlPlaneSchema(admin, { appRole, appPassword: password });
    const appUrl = new URL(dbUrl.toString());
    appUrl.username = appRole;
    appUrl.password = password;
    pool = createPool(appUrl.toString());
    return { admin, pool, close };
  } catch (error) {
    await close();
    throw error;
  }
}

test('Postgres provenance bundle and shadow replay enforce byte budgets, windows, embedded exclusion and atomic callback reads', async (t) => {
  const pools = await openIsolatedPools(t);
  if (!pools) return;
  const { admin, pool, close } = pools;
  const org = `prov_${randomUUID().replace(/-/g, '')}`;
  const otherOrg = `prov_${randomUUID().replace(/-/g, '')}`;
  const uniq = randomUUID().replace(/-/g, '').slice(0, 16);
  const R = { big: `run_big_${uniq}`, cb: `run_cb_${uniq}`, child: `run_child_${uniq}`, budget: `run_budget_${uniq}`, compressed: `run_compressed_${uniq}`, cleared: `run_cleared_${uniq}`, many: `run_many_${uniq}`, audited: `run_audited_${uniq}` };
  const orgs = [org, otherOrg];
  try {
    const slug = 'order-router';
    const flowId = `flow_${randomUUID()}`;
    const versionId = `ver_${randomUUID()}`;
    const flowDefinition = definition(slug);
    const contentSha = sha256Hex(canonicalizeJson(flowDefinition));
    const mkRun = async (client: PoolClient, id: string, opts: { day: number; status?: string; trigger?: unknown; embedded?: boolean; workflowId?: string }) => {
      await client.query(
        `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_payload_json,started_at,finished_at,is_embedded_child)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10)`,
        [
          id,
          org,
          flowId,
          versionId,
          opts.workflowId ?? `wf_${id}`,
          `temporal_${id}`,
          opts.status ?? 'succeeded',
          JSON.stringify(opts.trigger ?? { order_id: 'o_1' }),
          new Date(Date.UTC(2026, 11, opts.day, 10, 0, 0)),
          opts.embedded === true,
        ],
      );
    };
    const mkStep = async (
      client: PoolClient,
      runId: string,
      nodeId: string,
      index: number,
      output: unknown,
      extra: { status?: string; blobRef?: string; withDigest?: boolean } = {},
    ) => {
      const outputSha =
        extra.withDigest === true && output !== null && output !== undefined
          ? canonicalDigest('archway.flows.output.v1', output)
          : null;
      await client.query(
        `INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,output_sha256,output_json,output_blob_ref,started_at,finished_at)
         VALUES ($1,$2,$3,$4,1,$5,$6,$7,$8,$9,$9)`,
        [
          `${runId}_${nodeId}`,
          org,
          runId,
          nodeId,
          extra.status ?? 'succeeded',
          outputSha,
          output === null ? null : JSON.stringify(output),
          extra.blobRef ?? null,
          new Date(Date.UTC(2026, 11, 1, 10, 0, index)),
        ],
      );
    };
    const longWorkflowId = `${org}:${slug}:agent:${'k'.repeat(128)}:replay:${'r'.repeat(100)}`;
    await withOrgTx(pool, org, async client => {
      await client.query("INSERT INTO fl_flows (id,org_id,slug,title,status,active_version_id) VALUES ($1,$2,$3,'t','active',NULL)", [flowId, org, slug]);
      await client.query(
        "INSERT INTO fl_flow_versions (id,org_id,flow_id,version_num,definition_json,content_sha256,published_by) VALUES ($1,$2,$3,1,$4,$5,'tester')",
        [versionId, org, flowId, JSON.stringify(flowDefinition), contentSha],
      );
      await mkRun(client, R.big, { day: 1, trigger: { order_id: 'o_big', blob: 'z'.repeat(80_000) }, workflowId: longWorkflowId });
      for (let i = 0; i < 72; i++) await mkStep(client, R.big, `s${String(i).padStart(3, '0')}`, i, { blob: 'x'.repeat(60_000) });
      await mkStep(client, R.big, 'zz_over_cap', 80, { blob: 'y'.repeat(70_000) });
      await mkRun(client, R.many, { day: 0 });
      for (let i = 0; i < 205; i++) await mkStep(client, R.many, `m${String(i).padStart(3, '0')}`, i % 59, { n: i });
      await mkRun(client, R.cb, { day: 2 });
      await mkStep(client, R.cb, 'lookup', 0, { total: 5 }, { withDigest: true });
      await mkRun(client, R.child, { day: 9, embedded: true });
      await mkStep(client, R.child, 'lookup', 0, { total: 5 }, { withDigest: true });
      const delivered = { event: 'run.completed', delivery_id: 'cbdel_sent_1', timestamp: 1_796_000_000, org_id: org, run_id: R.cb, status: 'succeeded' };
      await client.query(
        "INSERT INTO fl_dedupe_keys (org_id,scope,dedupe_key,metadata_json,created_at) VALUES ($1,'_agent_cb_sent',$2,$3,now())",
        [org, `cb_1:v1:${R.cb}:run.completed`, JSON.stringify({ callback_id: 'cb_1', event: 'run.completed', attempts: 1, delivery_id: 'cbdel_sent_1', payload_sha256: callbackPayloadSha256(delivered) })],
      );
      await client.query(
        "INSERT INTO fl_dedupe_keys (org_id,scope,dedupe_key,metadata_json,created_at) VALUES ($1,'_agent_cb_sent',$2,$3,now())",
        [org, `cb_2:v1:${R.cb}:run.failed`, JSON.stringify({ callback_id: 'cb_2', event: 'run.failed', dropped: true, reason: 'snapshot_blocked' })],
      );
      await client.query(
        "INSERT INTO fl_state_kv (org_id,namespace,key,value_json) VALUES ($1,'_agent_cb_outbox',$2,$3)",
        [org, `cb_1:v1:${R.cb}:run.completed`, JSON.stringify({ run_record_id: R.cb, delivery_id: 'cbdel_sent_1', event: 'run.completed', payload_snapshot: { status: 'succeeded' } })],
      );
      await client.query(
        "INSERT INTO fl_state_kv (org_id,namespace,key,value_json) VALUES ($1,'_agent_cb_outbox',$2,$3)",
        [org, `cb_3:v1:${R.cb}:run.failed`, JSON.stringify({ run_record_id: R.cb, delivery_id: 'cbdel_pending_3', event: 'run.failed', payload_snapshot: { status: 'failed' } })],
      );
    });
    await withOrgTx(pool, otherOrg, async client => {
      await client.query(
        "INSERT INTO fl_dedupe_keys (org_id,scope,dedupe_key,metadata_json,created_at) VALUES ($1,'_agent_cb_sent',$2,$3,now())",
        [otherOrg, `cb_9:v1:${R.cb}:run.completed`, JSON.stringify({ callback_id: 'cb_9', event: 'run.completed', delivery_id: 'cbdel_other_org', payload_sha256: callbackPayloadSha256({ x: 1 }) })],
      );
    });

    const app = createApp({
      pool,
      authResolver: createStaticTokenAuthResolver({ owner: { orgId: org, actorId: 'actor_owner' } }),
      ingressResolver: () => null,
      internalAuthSecret: 'provenance-pg-internal-secret',
      workflowStarter: { async startWorkflow() { throw new Error('not expected'); } },
    });
    const headers = { authorization: 'Bearer owner' };
    const post = (body: unknown) => app.request(`/v1/flows/${slug}/shadow-replay`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });

    const bigRes = await app.request(`/v1/runs/${R.big}/bundle`, { headers });
    assert.equal(bigRes.status, 200);
    const big = ((await bigRes.json()) as any).bundle;
    assert.equal(big.workflowId, longWorkflowId);
    assert.equal(verifyRunProvenanceBundle(JSON.parse(JSON.stringify(big))).ok, true);
    const canonicalOf = (output: unknown) => `sha256:${sha256Hex(canonicalizeJson(output))}`;
    const inlineDigest = canonicalOf({ blob: 'x'.repeat(60_000) });
    const inlineSteps = big.steps.filter((step: Row) => step.outputSha256 === inlineDigest);
    assert.equal(inlineSteps.length, 69);
    assert.ok(inlineSteps.every((step: Row) => step.outputDigestEncoding === 'canonical_json'));
    const overCap = big.steps.find((step: Row) => step.nodeId === 'zz_over_cap');
    assert.notEqual(overCap.outputSha256, canonicalOf({ blob: 'y'.repeat(70_000) }));
    assert.match(overCap.outputSha256, /^sha256:[0-9a-f]{64}$/);
    assert.equal(overCap.outputDigestEncoding, 'postgres_jsonb_text');
    const textHash = await admin.query<{ h: string }>("SELECT encode(sha256(convert_to(output_json::text,'UTF8')),'hex') AS h FROM fl_run_steps WHERE id=$1", [`${R.big}_zz_over_cap`]);
    assert.equal(overCap.outputSha256, `sha256:${textHash.rows[0]!.h}`);
    const triggerText = await admin.query<{ h: string }>("SELECT encode(sha256(convert_to(trigger_payload_json::text,'UTF8')),'hex') AS h FROM fl_runs WHERE id=$1", [R.big]);
    assert.equal(big.triggerPayloadSha256, `sha256:${triggerText.rows[0]!.h}`);
    assert.equal(big.triggerPayloadDigestEncoding, 'postgres_jsonb_text');

    const cbRes = await app.request(`/v1/runs/${R.cb}/bundle`, { headers });
    assert.equal(cbRes.status, 200);
    const cb = ((await cbRes.json()) as any).bundle;
    assert.equal(cb.triggerPayloadDigestEncoding, 'canonical_json');
    assert.equal(cb.steps[0].outputSha256, `sha256:${canonicalDigest('archway.flows.output.v1', { total: 5 })}`);
    assert.deepEqual(
      cb.callbacks.map((c: Row) => [c.deliveryId, c.status, c.payloadSha256 !== null]),
      [
        ['cbdel_sent_1', 'delivered', true],
        ['cbdel_pending_3', 'pending', false],
        [`legacy:${sha256Hex(`sent:cb_2:v1:${R.cb}:run.failed`).slice(0, 32)}`, 'dropped', false],
      ],
    );
    const sent = cb.callbacks.find((c: Row) => c.deliveryId === 'cbdel_sent_1');
    assert.equal(sent.payloadSha256, callbackPayloadSha256({ event: 'run.completed', delivery_id: 'cbdel_sent_1', timestamp: 1_796_000_000, org_id: org, run_id: R.cb, status: 'succeeded' }));
    assert.ok(!JSON.stringify(cb).includes('cbdel_other_org'));

    const child = await app.request(`/v1/runs/${R.child}/bundle`, { headers });
    assert.equal(child.status, 409);
    assert.deepEqual(await child.json(), { ok: false, error: 'embedded_child_run_unsupported' });

    const replay = (await (await post({ runIds: [R.many, R.big, R.cb, R.child] })).json()) as any;
    assert.equal(replay.ok, true);
    assert.deepEqual(replay.results.map((r: Row) => r.runId).sort(), [R.big, R.cb, R.many]);
    const bigResult = replay.results.find((r: Row) => r.runId === R.big);
    const manyResult = replay.results.find((r: Row) => r.runId === R.many);
    const cbResult = replay.results.find((r: Row) => r.runId === R.cb);
    assert.equal(bigResult.incompleteHistory, true);
    assert.equal(bigResult.inconclusive, true);
    assert.ok(bigResult.inconclusiveReasons.includes('HISTORY_BYTE_BUDGET_EXCEEDED'));
    assert.equal(manyResult.incompleteHistory, true);
    assert.equal(manyResult.inconclusive, true);
    assert.ok(manyResult.inconclusiveReasons.includes('HISTORY_STEP_LIMIT_EXCEEDED'));
    assert.equal(manyResult.branchRouteDiff.historicalNodes.length, 200);
    assert.equal(cbResult.incompleteHistory, false);
    assert.deepEqual(cbResult.seededReadOnlyNodes, ['lookup']);
    assert.equal(cbResult.inconclusive, true);
    assert.deepEqual(cbResult.inconclusiveReasons, ['SIMULATED_EXTERNAL_RESULT:notify', 'CONNECT_WRITE_PREFLIGHT_NOT_SIMULATED:notify']);
    assert.equal(cbResult.blockedExternalWrites, 1);

    const latest = (await (await post({})).json()) as any;
    assert.deepEqual(latest.results.map((r: Row) => r.runId), [R.cb, R.big, R.many]);

    await withOrgTx(pool, org, async client => {
      await mkRun(client, R.budget, { day: 3, status: 'failed' });
      for (let i = 0; i < 5; i++) await mkStep(client, R.budget, i === 0 ? 'lookup' : `extra${i}`, i, { blob: 'q'.repeat(60_000) });
      await mkRun(client, R.compressed, { day: 4, status: 'failed' });
      await mkStep(client, R.compressed, 'lookup', 0, { blob: 'a'.repeat(300_000) });
      await mkRun(client, R.cleared, { day: 5, status: 'failed' });
      await mkStep(client, R.cleared, 'lookup', 0, null, { blobRef: 'blob://archived' });
    });
    const budget = (await (await post({ runIds: [R.budget, R.compressed, R.cleared] })).json()) as any;
    const byId = (id: string) => budget.results.find((r: Row) => r.runId === id);
    assert.equal(byId(R.budget).incompleteHistory, true);
    assert.ok(byId(R.budget).inconclusiveReasons.includes('HISTORY_BYTE_BUDGET_EXCEEDED'));
    assert.equal(byId(R.budget).statusDiff.resolvedError, false);
    for (const id of [R.compressed, R.cleared]) {
      assert.deepEqual(byId(id).seededReadOnlyNodes, [], id);
      assert.equal(byId(id).inconclusive, true, id);
      assert.ok(byId(id).inconclusiveReasons.includes('UNVERIFIED_READ:lookup'), id);
      assert.equal(byId(id).statusDiff.resolvedError, false, id);
    }
    assert.equal(budget.summary.resolvedErrors, 0);
    assert.equal(budget.summary.inconclusiveRuns, 3);

    const stepRows = await admin.query<{ n: string }>("SELECT count(*)::text AS n FROM fl_run_steps WHERE run_record_id=$1", [R.big]);
    assert.equal(stepRows.rows[0]!.n, '73');
    assert.equal(cbResult.branchRouteDiff.historicalNodes.length, 1);

    const auditedPayload = { event: 'run.completed', delivery_id: 'cbdel_audit_1', timestamp: 1_796_000_100, org_id: org, run_id: R.audited, status: 'succeeded' };
    const auditedSha = callbackPayloadSha256(auditedPayload);
    await withOrgTx(pool, org, async client => {
      await mkRun(client, R.audited, { day: 6 });
      await mkStep(client, R.audited, 'lookup', 0, { total: 9 });
      await client.query(
        "INSERT INTO fl_dedupe_keys (org_id,scope,dedupe_key,metadata_json,created_at) VALUES ($1,'_agent_cb_sent',$2,$3,now())",
        [org, `cb_7:v1:${R.audited}:run.completed`, JSON.stringify({ callback_id: 'cb_7', event: 'run.completed', attempts: 1, delivery_id: 'cbdel_audit_1', payload_sha256: auditedSha })],
      );
      await client.query(
        `INSERT INTO fl_audit_log (id,org_id,actor_id,actor_role,action,resource_type,resource_id,summary,metadata_json)
         VALUES ($1,$2,'agent-callback-dispatcher','system','agent_callback.delivered','run',$3,'Agent callback delivered',$4)`,
        [`aud_${uniq}`, org, R.audited, JSON.stringify({ delivery_id: 'cbdel_audit_1', callback_id: 'cb_7', event: 'run.completed', payload_sha256: auditedSha, delivered_at: '2026-12-06T10:00:00.000Z' })],
      );
    });
    const exportAudited = async () => ((await (await app.request(`/v1/runs/${R.audited}/bundle`, { headers })).json()) as any).bundle;
    const beforeExpiry = await exportAudited();
    assert.deepEqual(beforeExpiry.callbacks.map((c: Row) => [c.deliveryId, c.status, c.payloadSha256]), [['cbdel_audit_1', 'delivered', auditedSha]]);
    await admin.query('DELETE FROM fl_dedupe_keys WHERE org_id = ANY($1::text[])', [orgs]);
    await admin.query('DELETE FROM fl_state_kv WHERE org_id = ANY($1::text[])', [orgs]);
    const afterExpiry = await exportAudited();
    assert.deepEqual(afterExpiry.callbacks.map((c: Row) => [c.deliveryId, c.status, c.payloadSha256, c.deliveredAt]), [['cbdel_audit_1', 'delivered', auditedSha, '2026-12-06T10:00:00.000Z']]);
    assert.equal(verifyRunProvenanceBundle(JSON.parse(JSON.stringify(afterExpiry))).ok, true);

    const gateDefinition = {
      ...definition(slug),
      nodes: [
        { id: 'gate', type: 'approval' },
        { id: 'gate_oversized', type: 'approval' },
        { id: 'lookup', type: 'query', tool: 'shop_getOrder', schemaHash: pinA, args: {} },
        { id: 'shape', type: 'transform', output: {} },
      ],
      edges: [],
    };
    const gateVersionId = `ver_${randomUUID()}`;
    const gateRun = `run_gate_${uniq}`;
    const approved = (id: string) => ({ decision: 'approved', actionId: id, warrant: { warrantId: `war_${id}`, actionId: id } });
    await withOrgTx(pool, org, async client => {
      await client.query(
        "INSERT INTO fl_flow_versions (id,org_id,flow_id,version_num,definition_json,content_sha256,published_by) VALUES ($1,$2,$3,2,$4,$5,'tester')",
        [gateVersionId, org, flowId, JSON.stringify(gateDefinition), sha256Hex(canonicalizeJson(gateDefinition))],
      );
      await client.query(
        "INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_payload_json,started_at,finished_at) VALUES ($1,$2,$3,$4,$5,$6,'succeeded','{}',$7,$7)",
        [gateRun, org, flowId, gateVersionId, `wf_${gateRun}`, `temporal_${gateRun}`, new Date(Date.UTC(2026, 11, 7, 10, 0, 0))],
      );
      let minute = 0;
      for (const [node, action, payload] of [
        ['gate', 'act_gate', approved('act_gate')],
        ['gate_oversized', 'act_big', { decision: 'approved', actionId: 'act_big', warrant: { warrantId: 'war_big_blocked', actionId: 'x'.repeat(300) } }],
        ['lookup', 'act_lookup', { decision: 'approved', actionId: 'y'.repeat(1000), warrant: { warrantId: 'z'.repeat(1000), actionId: 'act_lookup' } }],
        ['shape', 'act_shape', approved('act_shape')],
      ] as const) {
        await client.query(
          `INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,output_json,ledger_action_id,started_at,finished_at)
           VALUES ($1,$2,$3,$4,1,'succeeded',$5,$6,$7,$7)`,
          [`${gateRun}_${node}`, org, gateRun, node, JSON.stringify(payload), action, new Date(Date.UTC(2026, 11, 1, 10, minute++, 0))],
        );
      }
    });
    const gateBundle = ((await (await app.request(`/v1/runs/${gateRun}/bundle`, { headers })).json()) as any).bundle;
    const gateWarrants = Object.fromEntries(gateBundle.steps.map((step: Row) => [step.nodeId, step.warrantId ?? null]));
    assert.deepEqual(gateWarrants, { gate: 'war_act_gate', gate_oversized: null, lookup: null, shape: null });

    const replayRun = `run_rep_${uniq}`;
    const replayEffective = { order_id: 'o_rep_pg', total: 42 };
    const spoofedReplayRun = `run_spoof_${uniq}`;
    const spoofedTrigger = { order_id: 'o_spoof_pg', _replayAudit: { sourceRunId: R.cb, fromNodeId: 'lookup' } };
    await withOrgTx(pool, org, async client => {
      await mkRun(client, replayRun, {
        day: 7,
        trigger: {
          ...replayEffective,
          _replayAudit: { actorId: 'actor_owner', orgRole: 'admin', sourceRunId: R.cb, fromNodeId: 'lookup', overridePolicy: false, blockedNodes: ['notify'] },
        },
      });
      await mkStep(client, replayRun, 'lookup', 0, { total: 42 });
      await client.query(
        `INSERT INTO fl_audit_log (id,org_id,actor_id,actor_role,action,resource_type,resource_id,summary,metadata_json)
         VALUES ($1,$2,'actor_owner','admin','run.replayed','run',$3,'Replayed run',$4)`,
        [`aud_rep_${uniq}`, org, replayRun, JSON.stringify({ source_run_id: R.cb, from_node_id: 'lookup' })],
      );
      await mkRun(client, spoofedReplayRun, { day: 7, trigger: spoofedTrigger });
      await mkStep(client, spoofedReplayRun, 'lookup', 0, { total: 5 });
    });
    const replayBundleRes = await app.request(`/v1/runs/${replayRun}/bundle`, { headers });
    assert.equal(replayBundleRes.status, 200);
    const replayBundle = ((await replayBundleRes.json()) as any).bundle;
    assert.equal(replayBundle.triggerPayloadSha256, `sha256:${sha256Hex(canonicalizeJson(replayEffective))}`);
    assert.deepEqual(replayBundle.replayAudit, {
      actorId: 'actor_owner',
      orgRole: 'admin',
      sourceRunId: R.cb,
      fromNodeId: 'lookup',
      overridePolicy: false,
      blockedNodes: ['notify'],
    });
    assert.equal(verifyRunProvenanceBundle(JSON.parse(JSON.stringify(replayBundle))).ok, true);

    const spoofedBundleRes = await app.request(`/v1/runs/${spoofedReplayRun}/bundle`, { headers });
    assert.equal(spoofedBundleRes.status, 200);
    const spoofedBundle = ((await spoofedBundleRes.json()) as any).bundle;
    assert.equal(spoofedBundle.triggerPayloadSha256, `sha256:${sha256Hex(canonicalizeJson(spoofedTrigger))}`);
    assert.equal(spoofedBundle.replayAudit, undefined);
    assert.equal(verifyRunProvenanceBundle(JSON.parse(JSON.stringify(spoofedBundle))).ok, true);

    const replayShadow = (await (await post({ versionId, runIds: [replayRun, spoofedReplayRun] })).json()) as any;
    const realReplayRes = replayShadow.results.find((r: Row) => r.runId === replayRun);
    const spoofReplayRes = replayShadow.results.find((r: Row) => r.runId === spoofedReplayRun);
    assert.ok(realReplayRes.inconclusiveReasons.includes('HISTORICAL_REPLAY_RUN'));
    assert.equal(realReplayRes.statusDiff.candidateStatus, 'skipped');
    assert.ok(!spoofReplayRes.inconclusiveReasons.includes('HISTORICAL_REPLAY_RUN'));
    assert.equal(spoofReplayRes.statusDiff.candidateStatus, 'succeeded');

    const sanitizedRun = `run_san_${uniq}`;
    await withOrgTx(pool, org, async client => {
      await mkRun(client, sanitizedRun, { day: 8 });
      const original = { total: 5, secret: 'raw' };
      await client.query(
        `INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,attempt,status,output_sha256,output_json,started_at,finished_at)
         VALUES ($1,$2,$3,'lookup',1,'succeeded',$4,$5,$6,$6)`,
        [`${sanitizedRun}_lookup`, org, sanitizedRun, canonicalDigest('archway.flows.output.v1', original), JSON.stringify({ total: 5, secret: '[REDACTED]' }), new Date(Date.UTC(2026, 11, 1, 10, 0, 0))],
      );
    });
    const sanitized = (await (await post({ versionId, runIds: [sanitizedRun] })).json()) as any;
    assert.deepEqual(sanitized.results[0].seededReadOnlyNodes, []);
    assert.ok(sanitized.results[0].inconclusiveReasons.includes('SANITIZED_READ_OUTPUT:lookup'));

    const nonTerminalRun = `run_live_${uniq}`;
    await withOrgTx(pool, org, async client => {
      await mkRun(client, nonTerminalRun, { day: 28, status: 'running' });
      await mkStep(client, nonTerminalRun, 'lookup', 0, { total: 5 });
    });
    const defaultSelection = (await (await post({ limit: 20 })).json()) as any;
    assert.ok(!defaultSelection.results.some((r: Row) => r.runId === nonTerminalRun));
    const explicitLive = (await (await post({ runIds: [nonTerminalRun] })).json()) as any;
    assert.ok(explicitLive.results[0].inconclusiveReasons.includes('NON_TERMINAL_HISTORICAL_RUN'));
    assert.equal(explicitLive.results[0].branchRouteDiff.routesMatch, null);

    const readOnlyDef = {
      ...definition(slug),
      nodes: [
        { id: 'lookup', type: 'query', tool: 'shop_getOrder', schemaHash: pinA, args: { orderId: { $expr: 'trigger.order_id' } } },
        { id: 'done', type: 'noop' },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'lookup' },
        { from: 'lookup', port: 'out', to: 'done' },
      ],
    };
    const readOnlyVerId = `ver_${randomUUID()}`;
    const maskedRun = `run_mask_${uniq}`;
    await withOrgTx(pool, org, async client => {
      await client.query(
        "INSERT INTO fl_flow_versions (id,org_id,flow_id,version_num,definition_json,content_sha256,published_by) VALUES ($1,$2,$3,3,$4,$5,'tester')",
        [readOnlyVerId, org, flowId, JSON.stringify(readOnlyDef), sha256Hex(canonicalizeJson(readOnlyDef))],
      );
      await client.query(
        `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_payload_json,started_at,finished_at,is_embedded_child)
         VALUES ($1,$2,$3,$4,$5,$6,'succeeded',$7,$8,$8,FALSE)`,
        [maskedRun, org, flowId, readOnlyVerId, `wf_${maskedRun}`, `temporal_${maskedRun}`, JSON.stringify({ order_id: 'o_1' }), new Date(Date.UTC(2026, 11, 29, 10, 0, 0))],
      );
      await mkStep(client, maskedRun, 'lookup', 0, { total: 5 });
      await client.query(
        "INSERT INTO fl_state_kv (org_id,namespace,key,value_json) VALUES ($1,'_sync_output_validation',$2,$3)",
        [org, maskedRun, JSON.stringify({ rejected: true })],
      );
    });
    const rejectedSelection = (await (await post({ versionId: readOnlyVerId, limit: 20 })).json()) as any;
    const rejectedResult = rejectedSelection.results.find((r: Row) => r.runId === maskedRun);
    assert.equal(rejectedResult.statusDiff.historicalStatus, 'failed');
    assert.equal(rejectedResult.inconclusive, true);
    assert.ok(rejectedResult.inconclusiveReasons.includes('SYNC_OUTPUT_VALIDATION_NOT_SIMULATED'));
    assert.equal(rejectedResult.statusDiff.resolvedError, false);
    assert.equal(rejectedSelection.summary.resolvedErrors, 0);
    await admin.query("UPDATE fl_state_kv SET value_json=$3 WHERE org_id=$1 AND namespace='_sync_output_validation' AND key=$2", [org, maskedRun, JSON.stringify({ incomplete: true, lease_until: 1 })]);
    const expiredExplicit = (await (await post({ versionId: readOnlyVerId, runIds: [maskedRun] })).json()) as any;
    assert.equal(expiredExplicit.results[0].statusDiff.historicalStatus, 'failed');
    assert.equal(expiredExplicit.results[0].inconclusive, true);
    assert.ok(expiredExplicit.results[0].inconclusiveReasons.includes('SYNC_OUTPUT_VALIDATION_NOT_SIMULATED'));
    assert.equal(expiredExplicit.results[0].statusDiff.resolvedError, false);
    assert.equal(expiredExplicit.summary.resolvedErrors, 0);
    await admin.query("UPDATE fl_state_kv SET value_json=$3 WHERE org_id=$1 AND namespace='_sync_output_validation' AND key=$2", [org, maskedRun, JSON.stringify({ lease_until: 4_102_444_800 })]);
    const leasedSelection = (await (await post({ versionId: readOnlyVerId, limit: 20 })).json()) as any;
    assert.ok(!leasedSelection.results.some((r: Row) => r.runId === maskedRun));
    const leasedExplicit = (await (await post({ versionId: readOnlyVerId, runIds: [maskedRun] })).json()) as any;
    assert.equal(leasedExplicit.results[0].statusDiff.historicalStatus, 'running');
    assert.ok(leasedExplicit.results[0].inconclusiveReasons.includes('NON_TERMINAL_HISTORICAL_RUN'));

    const persistedRejectedRun = `run_prej_${uniq}`;
    await withOrgTx(pool, org, async client => {
      await client.query(
        `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,error_summary,trigger_payload_json,started_at,finished_at,is_embedded_child)
         VALUES ($1,$2,$3,$4,$5,$6,'failed','output_rejected',$7,$8,$8,FALSE)`,
        [persistedRejectedRun, org, flowId, readOnlyVerId, `wf_${persistedRejectedRun}`, `temporal_${persistedRejectedRun}`, JSON.stringify({ order_id: 'o_1' }), new Date(Date.UTC(2026, 11, 30, 10, 0, 0))],
      );
      await mkStep(client, persistedRejectedRun, 'lookup', 0, { total: 5 });
    });
    const persistedRes = (await (await post({ versionId: readOnlyVerId, runIds: [persistedRejectedRun] })).json()) as any;
    assert.equal(persistedRes.results[0].statusDiff.historicalStatus, 'failed');
    assert.equal(persistedRes.results[0].inconclusive, true);
    assert.ok(persistedRes.results[0].inconclusiveReasons.includes('SYNC_OUTPUT_VALIDATION_NOT_SIMULATED'));
    assert.equal(persistedRes.results[0].statusDiff.resolvedError, false);
    assert.equal(persistedRes.summary.resolvedErrors, 0);

    const unicodePollRun = `run_cafe_${uniq}`;
    const unicodeWorkflowId = `${org}:${slug}:poll:café-${uniq}`;
    await withOrgTx(pool, org, async client => {
      await mkRun(client, unicodePollRun, { day: 30, workflowId: unicodeWorkflowId });
      await mkStep(client, unicodePollRun, 'lookup', 0, { total: 7 });
    });
    const unicodeBundleRes = await app.request(`/v1/runs/${unicodePollRun}/bundle`, { headers });
    assert.equal(unicodeBundleRes.status, 200);
    const unicodeBundle = ((await unicodeBundleRes.json()) as any).bundle;
    assert.equal(unicodeBundle.workflowId, unicodeWorkflowId);
    assert.equal(verifyRunProvenanceBundle(JSON.parse(JSON.stringify(unicodeBundle))).ok, true);

    const idxCheck = await admin.query<{ name: string; valid: boolean }>(
      `SELECT c.relname AS name, i.indisvalid AS valid
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid
       WHERE n.nspname = 'public'
         AND c.relname = ANY($1::text[])
       ORDER BY c.relname ASC`,
      [[
        'fl_audit_log_replay_org_resource_idx',
        'fl_audit_log_agent_trigger_org_resource_idx',
        'fl_audit_log_callback_delivered_idx',
        'fl_audit_log_callback_provenance_idx',
        'fl_dedupe_keys_agent_cb_sent_run_idx',
        'fl_state_kv_agent_cb_outbox_run_idx',
      ]],
    );
    assert.deepEqual(idxCheck.rows, [
      { name: 'fl_audit_log_agent_trigger_org_resource_idx', valid: true },
      { name: 'fl_audit_log_callback_delivered_idx', valid: true },
      { name: 'fl_audit_log_callback_provenance_idx', valid: true },
      { name: 'fl_audit_log_replay_org_resource_idx', valid: true },
      { name: 'fl_dedupe_keys_agent_cb_sent_run_idx', valid: true },
      { name: 'fl_state_kv_agent_cb_outbox_run_idx', valid: true },
    ]);

    const blockedRun = `run_sblk_${uniq}`;
    const blockedError = ['sk', 'live', '0'.repeat(32)].join('_');
    const dispatcher = createAgentCallbackDispatcher({
      pool,
      keyring: buildCallbackKeyring('provenance-pg-internal-secret'),
      isTenantOrgId: () => true,
      syncValidationNamespace: '_sync_output_validation',
      markValidationIncomplete: async () => undefined,
      callbackRetryBaseMs: 1000,
      callbackSweepIntervalMs: 60_000,
    });
    const blockedAtMs = Date.UTC(2026, 11, 30, 12, 0, 0);
    await withOrgTx(pool, org, async client => {
      await client.query(
        'INSERT INTO fl_state_kv (org_id,namespace,key,value_json) VALUES ($1,$2,$3,$4)',
        [
          org,
          AGENT_CALLBACKS_NAMESPACE,
          'cb_sblk',
          JSON.stringify({
            id: 'cb_sblk',
            version: 'v1',
            url: 'https://hooks.example.test/blocked',
            events: ['run.failed'],
            flow_slug: null,
            created_at: new Date(blockedAtMs - 60_000).toISOString(),
            created_at_ms: blockedAtMs - 60_000,
            created_by: 'actor_owner',
            secret_iv: 'aa',
            secret_tag: 'bb',
            secret_ct: 'cc',
          }),
        ],
      );
      await client.query(
        `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,error_summary,trigger_payload_json,started_at,finished_at,is_embedded_child)
         VALUES ($1,$2,$3,$4,$5,$6,'failed',$7,'{}'::jsonb,$8,$8,FALSE)`,
        [blockedRun, org, flowId, versionId, `wf_${blockedRun}`, `temporal_${blockedRun}`, blockedError, new Date(blockedAtMs)],
      );
      await dispatcher.safeEnqueueInTx(client, org, [blockedRun], Math.floor(blockedAtMs / 1000));
    });
    const expectedBlockedDedupeKey = `cb_sblk:v1:${blockedRun}:run.failed:term`;
    const expectedBlockedDeliveryId = `cbdel_${sha256Hex(expectedBlockedDedupeKey).slice(0, 32)}`;
    const blockedDedupe = await admin.query<{ metadata_json: Row }>(
      "SELECT metadata_json FROM fl_dedupe_keys WHERE org_id=$1 AND scope='_agent_cb_sent' AND dedupe_key=$2",
      [org, expectedBlockedDedupeKey],
    );
    assert.equal(blockedDedupe.rows[0]?.metadata_json?.delivery_id, expectedBlockedDeliveryId);
    assert.equal(blockedDedupe.rows[0]?.metadata_json?.run_record_id, blockedRun);
    assert.equal(blockedDedupe.rows[0]?.metadata_json?.reason, 'snapshot_blocked');
    const blockedBundleRes = await app.request(`/v1/runs/${blockedRun}/bundle`, { headers });
    assert.equal(blockedBundleRes.status, 200);
    const blockedBundle = ((await blockedBundleRes.json()) as any).bundle;
    assert.deepEqual(
      blockedBundle.callbacks.map((c: Row) => [c.deliveryId, c.status, c.eventType]),
      [[expectedBlockedDeliveryId, 'dropped', 'run.failed']],
    );
    assert.equal(verifyRunProvenanceBundle(JSON.parse(JSON.stringify(blockedBundle))).ok, true);

    const legacyDelRun = `run_legdel_${uniq}`;
    await withOrgTx(pool, org, async client => {
      await mkRun(client, legacyDelRun, { day: 30 });
      await mkStep(client, legacyDelRun, 'lookup', 0, { total: 3 });
      await client.query(
        "INSERT INTO fl_dedupe_keys (org_id,scope,dedupe_key,metadata_json,created_at) VALUES ($1,'_agent_cb_sent',$2,$3,$4)",
        [
          org,
          `cb_leg:v1:${legacyDelRun}:run.completed`,
          JSON.stringify({ callback_id: 'cb_leg', event: 'run.completed', attempts: 1, delivery_id: 'cbdel_pg_legacy' }),
          new Date(Date.UTC(2026, 11, 30, 13, 0, 0)),
        ],
      );
    });
    const legacyDelRes = await app.request(`/v1/runs/${legacyDelRun}/bundle`, { headers });
    assert.equal(legacyDelRes.status, 200);
    const legacyDelBundle = ((await legacyDelRes.json()) as any).bundle;
    assert.deepEqual(legacyDelBundle.callbacks, [
      {
        deliveryId: 'cbdel_pg_legacy',
        eventType: 'run.completed',
        status: 'delivered',
        payloadSha256: null,
        payloadHashUnavailable: true,
        deliveredAt: '2026-12-30T13:00:00.000Z',
      },
    ]);
    assert.equal(verifyRunProvenanceBundle(JSON.parse(JSON.stringify(legacyDelBundle))).ok, true);

    const errHandlerFlowId = `flow_eh_${randomUUID()}`;
    const errHandlerVerId = `ver_eh_${randomUUID()}`;
    const errHandlerRunId = `run_eh_${uniq}`;
    const errHandlerDef = {
      schema: 'archway.flows.definition.v1',
      slug: 'pg-err-handler',
      title: 'PG error handler',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
      nodes: [{ id: 'shape', type: 'transform', output: { failedSlug: { $expr: 'trigger.failedFlowSlug' } } }],
      edges: [{ from: 'start', port: 'out', to: 'shape' }],
    };
    await withOrgTx(pool, org, async client => {
      await client.query(
        "INSERT INTO fl_flows (id,org_id,slug,title,status,active_version_id) VALUES ($1,$2,'pg-err-handler','PG error handler','active',NULL)",
        [errHandlerFlowId, org],
      );
      await client.query(
        "INSERT INTO fl_flow_versions (id,org_id,flow_id,version_num,definition_json,content_sha256,published_by) VALUES ($1,$2,$3,1,$4,$5,'tester')",
        [errHandlerVerId, org, errHandlerFlowId, JSON.stringify(errHandlerDef), sha256Hex(canonicalizeJson(errHandlerDef))],
      );
      await client.query(
        `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_payload_json,is_error_handler,is_embedded_child,started_at,finished_at)
         VALUES ($1,$2,$3,$4,$5,$6,'succeeded',$7,TRUE,FALSE,$8,$8)`,
        [
          errHandlerRunId,
          org,
          errHandlerFlowId,
          errHandlerVerId,
          `${org}:pg-err-handler:error:${R.cb}`,
          `temporal_${errHandlerRunId}`,
          JSON.stringify({ failedRunId: `temporal_${R.cb}`, failedWorkflowId: `wf_${R.cb}`, failedFlowSlug: slug, failedNodeId: 'lookup', errorSummary: 'BOOM' }),
          new Date(Date.UTC(2026, 11, 30, 14, 0, 0)),
        ],
      );
      await mkStep(client, errHandlerRunId, 'shape', 0, { failedSlug: slug });
    });
    const errHandlerReplayRes = await app.request('/v1/flows/pg-err-handler/shadow-replay', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ runIds: [errHandlerRunId] }),
    });
    assert.equal(errHandlerReplayRes.status, 200);
    const errHandlerReplay = (await errHandlerReplayRes.json()) as any;
    assert.equal(errHandlerReplay.results[0].triggerFilteredOut, false);
    assert.equal(errHandlerReplay.results[0].statusDiff.candidateStatus, 'succeeded');
    assert.equal(errHandlerReplay.results[0].branchRouteDiff.routesMatch, true);

    const mcpFlowId = `flow_mcp_${randomUUID()}`;
    const mcpVerId = `ver_mcp_${randomUUID()}`;
    const mcpSyncRun = `run_mcpsync_${uniq}`;
    const mcpAsyncRun = `run_mcpasync_${uniq}`;
    const mcpDef = {
      schema: 'archway.flows.definition.v1',
      slug: 'pg-mcp-mode',
      title: 'PG MCP mode',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: {
        id: 'start',
        type: 'mcp_tool',
        toolName: 'flow_pg_mcp_mode',
        inputSchema: { type: 'object', properties: { orderId: { type: 'string' } }, additionalProperties: false },
        outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, requiredProp: { type: 'string' } }, required: ['ok', 'requiredProp'] },
      },
      nodes: [{ id: 'shape', type: 'transform', output: { ok: true } }],
      edges: [{ from: 'start', port: 'out', to: 'shape' }],
    };
    await withOrgTx(pool, org, async client => {
      await client.query(
        "INSERT INTO fl_flows (id,org_id,slug,title,status,active_version_id) VALUES ($1,$2,'pg-mcp-mode','PG MCP mode','active',NULL)",
        [mcpFlowId, org],
      );
      await client.query(
        "INSERT INTO fl_flow_versions (id,org_id,flow_id,version_num,definition_json,content_sha256,published_by) VALUES ($1,$2,$3,1,$4,$5,'tester')",
        [mcpVerId, org, mcpFlowId, JSON.stringify(mcpDef), sha256Hex(canonicalizeJson(mcpDef))],
      );
      for (const [id, mode, sec] of [
        [mcpSyncRun, 'sync', 0],
        [mcpAsyncRun, 'async', 1],
      ] as const) {
        await client.query(
          `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_payload_json,is_embedded_child,started_at,finished_at)
           VALUES ($1,$2,$3,$4,$5,$6,'succeeded',$7,FALSE,$8,$8)`,
          [
            id,
            org,
            mcpFlowId,
            mcpVerId,
            `${org}:pg-mcp-mode:mcp:${id}`,
            `temporal_${id}`,
            JSON.stringify({ trigger: 'mcp_tool', toolName: 'flow_pg_mcp_mode', arguments: { orderId: 'o_1' } }),
            new Date(Date.UTC(2026, 11, 30, 15, 0, sec)),
          ],
        );
        await mkStep(client, id, 'shape', 0, { ok: true });
        await client.query(
          `INSERT INTO fl_audit_log (id,org_id,actor_id,actor_role,action,resource_type,resource_id,summary,metadata_json)
           VALUES ($1,$2,'actor_owner','admin','run.triggered_by_agent','run',$3,'Triggered via MCP',$4)`,
          [`aud_${id}`, org, id, JSON.stringify({ flow_slug: 'pg-mcp-mode', mode })],
        );
      }
    });
    const mcpModeReplayRes = await app.request('/v1/flows/pg-mcp-mode/shadow-replay', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ runIds: [mcpSyncRun, mcpAsyncRun] }),
    });
    assert.equal(mcpModeReplayRes.status, 200);
    const mcpModeReplay = (await mcpModeReplayRes.json()) as any;
    const syncRes = mcpModeReplay.results.find((r: Row) => r.runId === mcpSyncRun);
    const asyncRes = mcpModeReplay.results.find((r: Row) => r.runId === mcpAsyncRun);
    assert.equal(syncRes.statusDiff.candidateStatus, 'failed');
    assert.equal(syncRes.statusDiff.newError, true);
    assert.equal(asyncRes.statusDiff.candidateStatus, 'succeeded');
    assert.equal(asyncRes.statusDiff.newError, false);
    assert.equal(asyncRes.inconclusive, false);

    const retryReplayRun = `run_repretry_${uniq}`;
    const retryEffective = { order_id: 'o_pg_retry' };
    await withOrgTx(pool, org, async client => {
      await mkRun(client, retryReplayRun, {
        day: 30,
        trigger: {
          ...retryEffective,
          _replayAudit: { actorId: 'alice', orgRole: 'editor', sourceRunId: R.cb, fromNodeId: 'lookup', overridePolicy: false, blockedNodes: ['notify'] },
        },
      });
      await mkStep(client, retryReplayRun, 'lookup', 0, { total: 8 });
    });
    await admin.query(
      `INSERT INTO fl_audit_log (id,org_id,actor_id,actor_role,action,resource_type,resource_id,summary,metadata_json,created_at)
       VALUES ($1,$2,'alice','editor','run.replayed','run',$3,'Replayed attempt 1',$4,$5),
              ($6,$2,'bob','admin','run.replayed','run',$3,'Replayed attempt 2',$7,$8)`,
      [
        `aud_rr1_${uniq}`,
        org,
        retryReplayRun,
        JSON.stringify({ source_run_id: R.cb, from_node_id: 'lookup', override_policy: false, blocked_nodes: ['notify'] }),
        new Date(Date.UTC(2026, 11, 30, 16, 0, 0)),
        `aud_rr2_${uniq}`,
        JSON.stringify({
          source_run_id: R.cb,
          from_node_id: 'lookup',
          override_policy: true,
          blocked_nodes: ['notify'],
          captured_steps: { lookup: { blob: 'c'.repeat(12_000) } },
        }),
        new Date(Date.UTC(2026, 11, 30, 16, 5, 0)),
      ],
    );
    const retryBundleRes = await app.request(`/v1/runs/${retryReplayRun}/bundle`, { headers });
    assert.equal(retryBundleRes.status, 200);
    const retryBundle = ((await retryBundleRes.json()) as any).bundle;
    assert.equal(retryBundle.triggerPayloadSha256, `sha256:${sha256Hex(canonicalizeJson(retryEffective))}`);
    assert.equal(retryBundle.replayAudit.sourceRunId, R.cb);
    assert.equal(retryBundle.replayAudit.fromNodeId, 'lookup');
    assert.equal(retryBundle.replayAudit.actorId, 'bob');
    assert.equal(retryBundle.replayAudit.orgRole, 'admin');
    assert.equal(retryBundle.replayAudit.overridePolicy, true);
    assert.deepEqual(retryBundle.replayAudit.blockedNodes, ['notify']);
    assert.equal(retryBundle.replayAudit.seededStepsSha256, undefined);
    assert.equal(retryBundle.replayAudit.seededStepsDigestEncoding, undefined);
    assert.equal(verifyRunProvenanceBundle(JSON.parse(JSON.stringify(retryBundle))).ok, true);

    const directMcpFlowId = `flow_dmcp_${randomUUID()}`;
    const directMcpVerId = `ver_dmcp_${randomUUID()}`;
    const directMcpDef = {
      schema: 'archway.flows.definition.v1',
      slug: 'pg-direct-mcp',
      title: 'PG direct MCP',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: {
        id: 'start',
        type: 'mcp_tool',
        toolName: 'flow_pg_direct_mcp',
        inputSchema: { type: 'object', properties: { orderId: { type: 'string' } }, additionalProperties: false },
        outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      },
      nodes: [{ id: 'shape', type: 'transform', output: { ok: true } }],
      edges: [{ from: 'start', port: 'out', to: 'shape' }],
    };
    await withOrgTx(pool, org, async client => {
      await client.query(
        "INSERT INTO fl_flows (id,org_id,slug,title,status,active_version_id) VALUES ($1,$2,'pg-direct-mcp','PG direct MCP','active',NULL)",
        [directMcpFlowId, org],
      );
      await client.query(
        "INSERT INTO fl_flow_versions (id,org_id,flow_id,version_num,definition_json,content_sha256,published_by) VALUES ($1,$2,$3,1,$4,$5,'tester')",
        [directMcpVerId, org, directMcpFlowId, JSON.stringify(directMcpDef), sha256Hex(canonicalizeJson(directMcpDef))],
      );
      await client.query('UPDATE fl_flows SET active_version_id=$2 WHERE id=$1', [directMcpFlowId, directMcpVerId]);
      await client.query(
        "INSERT INTO fl_trigger_subscriptions (id,org_id,flow_id,flow_version_id,trigger_kind,enabled) VALUES ($1,$2,$3,$4,'mcp_tool',TRUE)",
        [`sub_dmcp_${uniq}`, org, directMcpFlowId, directMcpVerId],
      );
    });
    const directApp = createApp({
      pool,
      authResolver: createStaticTokenAuthResolver({ owner: { orgId: org, actorId: 'actor_owner' } }),
      ingressResolver: () => null,
      internalAuthSecret: 'provenance-pg-internal-secret',
      workflowStarter: {
        async startWorkflow() {
          throw new Error('sync expected');
        },
        async startSyncWebhook(req) {
          return { workflowId: req.workflowId, runId: `temporal_sync_${req.runRecordId}`, runStatus: 'succeeded', status: 200, headers: {}, body: { ok: true }, output: { ok: true } };
        },
      },
    });
    const invokeRes = await directApp.request('/v1/mcp/agent', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'flow_pg_direct_mcp', arguments: { orderId: 'o_direct' } } }),
    });
    assert.equal(invokeRes.status, 200);
    const directRunRows = await admin.query<{ id: string }>(
      'SELECT id FROM fl_runs WHERE org_id=$1 AND flow_id=$2',
      [org, directMcpFlowId],
    );
    assert.equal(directRunRows.rows.length, 1);
    const directRunId = directRunRows.rows[0]!.id;
    await withOrgTx(pool, org, async client => {
      await mkStep(client, directRunId, 'shape', 0, { ok: true });
    });
    const stricterDirectDef = {
      ...directMcpDef,
      trigger: {
        ...directMcpDef.trigger,
        outputSchema: {
          type: 'object',
          properties: { ok: { type: 'boolean' }, summary: { type: 'string' } },
          required: ['ok', 'summary'],
        },
      },
    };
    const directReplayRes = await directApp.request('/v1/flows/pg-direct-mcp/shadow-replay', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ definition: stricterDirectDef, runIds: [directRunId] }),
    });
    assert.equal(directReplayRes.status, 200);
    const directReplay = (await directReplayRes.json()) as any;
    assert.equal(directReplay.results[0].inconclusive, false);
    assert.equal(directReplay.results[0].statusDiff.candidateStatus, 'failed');
    assert.deepEqual(directReplay.results[0].statusDiff.candidateErrors, [{ nodeId: null, code: 'output_rejected' }]);
    assert.equal(directReplay.results[0].statusDiff.newError, true);

    const legacyNullShaRun = `run_nullsha_${uniq}`;
    await withOrgTx(pool, org, async client => {
      await mkRun(client, legacyNullShaRun, { day: 30, status: 'failed' });
      await mkStep(client, legacyNullShaRun, 'lookup', 0, { total: 5 });
    });
    const nullShaReplay = (await (await post({ versionId: readOnlyVerId, runIds: [legacyNullShaRun] })).json()) as any;
    assert.deepEqual(nullShaReplay.results[0].seededReadOnlyNodes, []);
    assert.equal(nullShaReplay.results[0].inconclusive, true);
    assert.ok(nullShaReplay.results[0].inconclusiveReasons.includes('UNVERIFIED_READ:lookup'));
    assert.equal(nullShaReplay.results[0].statusDiff.resolvedError, false);

    const extChildRun = `run_extchild_${uniq}`;
    await withOrgTx(pool, org, async client => {
      await mkRun(client, extChildRun, { day: 30, trigger: { order_id: 'o_child' } });
      await mkStep(client, extChildRun, 'lookup', 0, { total: 4 }, { withDigest: true });
      await client.query(
        "INSERT INTO fl_state_kv (org_id,namespace,key,value_json) VALUES ($1,'_child_subflow_run',$2,$3)",
        [org, extChildRun, JSON.stringify({ parent_run_record_id: R.cb, workflow_id: `wf_${R.cb}:child:subflow` })],
      );
    });
    const childBundleRes = await app.request(`/v1/runs/${extChildRun}/bundle`, { headers });
    assert.equal(childBundleRes.status, 200);
    const childBundle = ((await childBundleRes.json()) as any).bundle;
    assert.equal(childBundle.triggerPayloadSanitized, true);
    assert.equal(childBundle.triggerHashUnavailable, true);
    assert.equal(verifyRunProvenanceBundle(JSON.parse(JSON.stringify(childBundle))).ok, true);
    const childShadow = (await (await post({ versionId: readOnlyVerId, runIds: [extChildRun] })).json()) as any;
    assert.equal(childShadow.results[0].inconclusive, true);
    assert.ok(childShadow.results[0].inconclusiveReasons.includes('CHILD_TRIGGER_INPUT_SANITIZED'));
    assert.equal(childShadow.results[0].statusDiff.candidateStatus, 'skipped');
    assert.equal(childShadow.results[0].statusDiff.newError, false);
    assert.equal(childShadow.results[0].statusDiff.resolvedError, false);

    const snapReplayRun = `run_snaprep_${uniq}`;
    const snapSeededSteps = { lookup: { output: { total: 99 } } };
    const expectedSnapDigest = `sha256:${sha256Hex(canonicalizeJson(snapSeededSteps))}`;
    await withOrgTx(pool, org, async client => {
      await mkRun(client, snapReplayRun, {
        day: 30,
        trigger: { order_id: 'o_snap', _replayAudit: { sourceRunId: R.cb, fromNodeId: 'lookup', actorId: 'actor_owner', orgRole: 'admin', overridePolicy: false } },
      });
      await client.query(
        "INSERT INTO fl_state_kv (org_id,namespace,key,value_json) VALUES ($1,'_replay_seeds',$2,$3)",
        [org, snapReplayRun, JSON.stringify(snapSeededSteps)],
      );
    });
    await admin.query(
      "INSERT INTO fl_audit_log (id,org_id,actor_id,actor_role,action,resource_type,resource_id,summary,metadata_json,created_at) VALUES ($1,$2,'actor_owner','admin','run.replayed','run',$3,'snap replay',$4,$5)",
      [
        `aud_snap_${uniq}`,
        org,
        snapReplayRun,
        JSON.stringify({
          source_run_id: R.cb,
          from_node_id: 'lookup',
          override_policy: false,
          snapshot_cutoff_iso: '2026-12-30T14:59:59.123456Z',
          seeded_steps_sha256: expectedSnapDigest,
          seeded_steps_digest_encoding: 'canonical_json',
          captured_steps: { lookup: 1 },
        }),
        new Date(Date.UTC(2026, 11, 30, 15, 0, 0)),
      ],
    );
    const snapBundleRes = await app.request(`/v1/runs/${snapReplayRun}/bundle`, { headers });
    assert.equal(snapBundleRes.status, 200);
    const snapBundle = ((await snapBundleRes.json()) as any).bundle;
    assert.equal(snapBundle.replayAudit.snapshotCutoffIso, '2026-12-30T14:59:59.123456Z');
    assert.equal(snapBundle.replayAudit.seededStepsSha256, expectedSnapDigest);
    assert.equal(snapBundle.replayAudit.seededStepsDigestEncoding, 'canonical_json');
    assert.deepEqual(snapBundle.replayAudit.capturedStepAttempts, { lookup: 1 });
    assert.equal(verifyRunProvenanceBundle(JSON.parse(JSON.stringify(snapBundle))).ok, true);

    const legacyCapReplayRun = `run_legcap_${uniq}`;
    await withOrgTx(pool, org, async client => {
      await mkRun(client, legacyCapReplayRun, {
        day: 30,
        trigger: { order_id: 'o_legcap', _replayAudit: { sourceRunId: R.cb, fromNodeId: 'lookup', actorId: 'actor_owner', orgRole: 'admin', overridePolicy: false } },
      });
    });
    await admin.query(
      "INSERT INTO fl_audit_log (id,org_id,actor_id,actor_role,action,resource_type,resource_id,summary,metadata_json,created_at) VALUES ($1,$2,'actor_owner','admin','run.replayed','run',$3,'legacy big cap',$4,$5)",
      [
        `aud_legcap_${uniq}`,
        org,
        legacyCapReplayRun,
        JSON.stringify({
          source_run_id: R.cb,
          from_node_id: 'lookup',
          override_policy: false,
          snapshot_cutoff_iso: '2026-12-30T15:59:59.654321Z',
          captured_steps: Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`node_${String(i).padStart(4, '0')}`, 1])),
        }),
        new Date(Date.UTC(2026, 11, 30, 16, 0, 0)),
      ],
    );
    const legCapBundleRes = await app.request(`/v1/runs/${legacyCapReplayRun}/bundle`, { headers });
    assert.equal(legCapBundleRes.status, 200);
    const legCapBundle = ((await legCapBundleRes.json()) as any).bundle;
    assert.equal(legCapBundle.replayAudit.snapshotCutoffIso, '2026-12-30T15:59:59.654321Z');
    assert.equal(legCapBundle.replayAudit.seededStepsSha256, undefined);
    assert.equal(legCapBundle.replayAudit.seededStepsDigestEncoding, undefined);
    assert.equal(verifyRunProvenanceBundle(JSON.parse(JSON.stringify(legCapBundle))).ok, true);

    const manyValFlowId = `flow_mv_${randomUUID()}`;
    const manyValVerId = `ver_mv_${randomUUID()}`;
    const manyValSrcRun = `run_mv_src_${uniq}`;
    const manyValDef = {
      schema: 'archway.flows.definition.v1',
      slug: 'pg-many-values-replay',
      title: 'PG many values replay',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        { id: 's1', type: 'transform', output: {} },
        { id: 's2', type: 'transform', output: {} },
        { id: 's3', type: 'transform', output: {} },
        { id: 's4', type: 'transform', output: {} },
        { id: 's5', type: 'transform', output: {} },
        { id: 'tail', type: 'noop' },
      ],
      edges: [
        { from: 'start', port: 'out', to: 's1' },
        { from: 's1', port: 'out', to: 's2' },
        { from: 's2', port: 'out', to: 's3' },
        { from: 's3', port: 'out', to: 's4' },
        { from: 's4', port: 'out', to: 's5' },
        { from: 's5', port: 'out', to: 'tail' },
      ],
    };
    await withOrgTx(pool, org, async client => {
      await client.query(
        "INSERT INTO fl_flows (id,org_id,slug,title,status,active_version_id) VALUES ($1,$2,'pg-many-values-replay','PG many values replay','active',NULL)",
        [manyValFlowId, org],
      );
      await client.query(
        "INSERT INTO fl_flow_versions (id,org_id,flow_id,version_num,definition_json,content_sha256,published_by) VALUES ($1,$2,$3,1,$4,$5,'tester')",
        [manyValVerId, org, manyValFlowId, JSON.stringify(manyValDef), sha256Hex(canonicalizeJson(manyValDef))],
      );
      await client.query(
        `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_payload_json,is_embedded_child,started_at,finished_at)
         VALUES ($1,$2,$3,$4,$5,$6,'failed','{}'::jsonb,FALSE,$7,$7)`,
        [manyValSrcRun, org, manyValFlowId, manyValVerId, `wf_${manyValSrcRun}`, `temporal_${manyValSrcRun}`, new Date(Date.UTC(2026, 11, 30, 17, 0, 0))],
      );
      const chunk = Array.from({ length: 21_000 }, () => 1);
      for (const [idx, nodeId] of ['s1', 's2', 's3', 's4', 's5'].entries()) {
        await mkStep(client, manyValSrcRun, nodeId, idx, { items: chunk });
      }
      await mkStep(client, manyValSrcRun, 'tail', 5, null, { status: 'failed' });
    });
    const replayApp = createApp({
      pool,
      authResolver: createStaticTokenAuthResolver({ owner: { orgId: org, actorId: 'actor_owner', orgRole: 'admin' } }),
      ingressResolver: () => null,
      internalAuthSecret: 'provenance-pg-internal-secret',
      workflowStarter: {
        async startWorkflow(req) {
          return { workflowId: req.workflowId, runId: `temporal_rep_${req.runRecordId}` };
        },
      },
    });
    const mvReplayRes = await replayApp.request(`/v1/runs/${manyValSrcRun}/replay`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ fromNodeId: 'tail' }),
    });
    assert.equal(mvReplayRes.status, 201);
    const mvReplayBody = (await mvReplayRes.json()) as any;
    const mvBundleRes = await replayApp.request(`/v1/runs/${mvReplayBody.run_record_id}/bundle`, { headers });
    assert.equal(mvBundleRes.status, 200);
    const mvBundle = ((await mvBundleRes.json()) as any).bundle;
    assert.match(mvBundle.replayAudit.seededStepsSha256, /^sha256:[0-9a-f]{64}$/);
    assert.equal(mvBundle.replayAudit.seededStepsDigestEncoding, 'per_step_canonical_sha256');
    assert.match(mvBundle.replayAudit.snapshotCutoffIso, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    assert.deepEqual(mvBundle.replayAudit.capturedStepAttempts, { s1: 1, s2: 1, s3: 1, s4: 1, s5: 1 });
    assert.equal(verifyRunProvenanceBundle(JSON.parse(JSON.stringify(mvBundle))).ok, true);
  } finally {
    await close();
  }
});

test('Postgres run bundles retain terminal callback failures after dedupe expiry without resending', async t => {
  const pools = await openIsolatedPools(t);
  if (!pools) return;
  const { pool, close } = pools;
  const org = 'callback_history';
  const slug = 'history';
  const runs = ['final_attempt', 'lease_exhausted', 'outbox_expired', 'successful'];
  const secret = randomUUID();
  const keyring = buildCallbackKeyring(secret);
  const sent: string[] = [];
  const controller = new AbortController();
  try {
    const dispatcher = createAgentCallbackDispatcher({
      pool, keyring, isTenantOrgId: id => id === org, syncValidationNamespace: '_sync_output_validation',
      markValidationIncomplete: async () => undefined, callbackRetryBaseMs: 1000, callbackSweepIntervalMs: 0,
      shutdownSignal: controller.signal,
      callbackSender: async delivery => {
        const run = String(delivery.payload.run_record_id);
        sent.push(run);
        if (run === 'final_attempt') throw new Error('synthetic delivery failure with private details');
      },
    });
    const now = Math.floor(Date.now() / 1000);
    const created = new Date((now - 120) * 1000);
    const flow = definition(slug);
    await withOrgTx(pool, org, async client => {
      await client.query("INSERT INTO fl_flows (id,org_id,slug,title,status) VALUES ('f',$1,$2,'History','active')", [org, slug]);
      await client.query(
        "INSERT INTO fl_flow_versions (id,org_id,flow_id,version_num,definition_json,content_sha256,published_by) VALUES ('v',$1,'f',1,$2,$3,'tester')",
        [org, flow, sha256Hex(canonicalizeJson(flow))],
      );
      await client.query('INSERT INTO fl_state_kv (org_id,namespace,key,value_json) VALUES ($1,$2,$3,$4)', [
        org, AGENT_CALLBACKS_NAMESPACE, 'cb_history', {
          id: 'cb_history', version: 'v1', url: 'https://callbacks.example.test/receive', events: ['run.completed'],
          flow_slug: slug, created_at: created.toISOString(), created_at_ms: created.getTime(), created_by: 'tester',
          ...encryptCallbackSecret(randomUUID(), keyring, org, 'cb_history'),
        },
      ]);
      for (const id of runs) {
        await client.query(
          `INSERT INTO fl_runs (id,org_id,flow_id,flow_version_id,workflow_id,run_id,status,trigger_payload_json,started_at,finished_at)
           VALUES ($1,$2,'f','v',$3,$4,'succeeded','{}',now(),now())`,
          [id, org, 'workflow_' + id, 'run_' + id],
        );
      }
      assert.equal(await dispatcher.safeEnqueueInTx(client, org, runs, now), runs.length);
      await client.query(
        `UPDATE fl_state_kv SET value_json = jsonb_set(value_json, '{attempts}', to_jsonb(
           CASE value_json->>'run_record_id' WHEN 'final_attempt' THEN $2::int - 1 WHEN 'lease_exhausted' THEN $2::int ELSE 0 END)),
           expires_at = CASE WHEN value_json->>'run_record_id' = 'outbox_expired' THEN now() - interval '1 second' ELSE expires_at END
         WHERE namespace = $1`,
        [AGENT_CALLBACK_OUTBOX_NAMESPACE, MAX_CALLBACK_ATTEMPTS],
      );
    });
    dispatcher.triggerDrain(org);
    assert.equal(await dispatcher.drainInFlight(), true);
    assert.deepEqual(sent.sort(), ['final_attempt', 'successful']);
    const app = createApp({
      pool, internalAuthSecret: secret,
      authResolver: createStaticTokenAuthResolver({ owner: { orgId: org, actorId: 'tester' } }),
      ingressResolver: () => null, callbackSweepIntervalMs: 0, shutdownSignal: controller.signal,
      workflowStarter: { async startWorkflow() { throw new Error('unexpected dispatch'); } },
    });
    const callbacks = async (id: string) => {
      const res = await app.request('/v1/runs/' + id + '/bundle', { headers: { authorization: 'Bearer owner' } });
      assert.equal(res.status, 200);
      const { bundle } = await res.json() as { bundle: { callbacks: Row[] } };
      assert.equal(verifyRunProvenanceBundle(bundle).ok, true);
      return bundle.callbacks;
    };
    const before = await Promise.all(runs.map(callbacks));
    assert.deepEqual(before.map(items => items.map(item => item.status)), [['failed'], ['failed'], ['failed'], ['delivered']]);
    await withOrgTx(pool, org, async client => {
      const expired = await client.query("DELETE FROM fl_dedupe_keys WHERE scope='_agent_cb_sent'");
      assert.equal(expired.rowCount, runs.length);
    });
    assert.deepEqual(await Promise.all(runs.map(callbacks)), before);
    const failures = (tenant: string) => withOrgTx(pool, tenant, client => client.query(
      "SELECT resource_id,metadata_json FROM fl_audit_log WHERE action='agent_callback.failed' ORDER BY resource_id",
    ));
    assert.equal((await failures('other_org')).rowCount, 0);
    const audit = (await failures(org)).rows;
    assert.deepEqual(audit.map(row => row.resource_id), runs.slice(0, 3));
    for (const [i, row] of audit.entries()) {
      assert.deepEqual(row.metadata_json, {
        event: 'run.completed', delivery_id: before[i]![0]!.deliveryId,
        attempts: i === 2 ? 0 : MAX_CALLBACK_ATTEMPTS,
      });
    }
    assert.deepEqual(sent.sort(), ['final_attempt', 'successful']);
  } finally {
    controller.abort();
    await close();
  }
});
