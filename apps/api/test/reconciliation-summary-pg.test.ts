import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { applyControlPlaneSchema, createPool, withOrgTx } from '@archwayai/flows-db';
import { createApp, createStaticTokenAuthResolver } from '../dist/index.js';

type Json = Record<string, unknown>;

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
  const url =
    process.env.FLOWS_TEST_DATABASE_URL ??
    process.env.DATABASE_URL ??
    'postgres://flows_admin:flows_dev_password@127.0.0.1:15439/archway_flows_dev';
  const password = process.env.FLOWS_TEST_APP_PASSWORD ?? 'flows_test_app_password_2026';
  const maintenance = createPool(url, {
    connectionTimeoutMillis: process.env.FLOWS_REQUIRE_PG === '1' || process.env.FLOWS_TEST_DATABASE_URL ? 5000 : 1000,
  });
  try {
    await maintenance.query('SELECT 1');
  } catch (error) {
    await maintenance.end();
    if (process.env.FLOWS_REQUIRE_PG === '1' || process.env.FLOWS_TEST_DATABASE_URL) throw error;
    t.skip('Postgres unavailable for reconciliation summary test');
    return null;
  }

  const suffix = randomUUID().replace(/-/g, '').slice(0, 16);
  const dbName = `flows_reconcile_test_${suffix}`;
  const appRole = `flows_reconcile_app_${suffix}`;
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

test('GET /v1/runs and GET /v1/runs/:id expose persisted reconciliation_summary and provenance_mode on Postgres 18 FORCE RLS', async t => {
  const pools = await openIsolatedPools(t);
  if (!pools) return;
  const { pool, close } = pools;

  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const orgA = `reconcile_a_${suffix}`;
  const orgB = `reconcile_b_${suffix}`;
  const flowId = `flow_${suffix}`;
  const verRoutedId = `ver_routed_${suffix}`;
  const verParallelId = `ver_parallel_${suffix}`;

  const routedDefinition: Json = {
    schema: 'archway.flows.definition.v1',
    slug: 'commerce-capture-and-hold',
    title: 'Commerce capture & hold',
    trigger: { id: 'on_order', type: 'webhook', provider: 'shopify' },
    nodes: [
      { id: 'check_total', type: 'branch' },
      { id: 'capture_payment', type: 'connect_tool', tool: 'shopify_capture_payment' },
      { id: 'list_fulfillment_orders', type: 'query', tool: 'shopify_list_fulfillment_orders' },
      { id: 'notify_slack', type: 'connect_tool', tool: 'slack_post_message', onError: { strategy: 'route' } },
      { id: 'hold_order', type: 'connect_tool', tool: 'shopify_hold_fulfillment_order' },
      { id: 'tag_order', type: 'connect_tool', tool: 'shopify_add_order_tag' },
      { id: 'done', type: 'noop' },
    ],
    edges: [
      { from: 'on_order', port: 'out', to: 'check_total' },
      { from: 'check_total', port: 'true', to: 'notify_slack' },
      { from: 'notify_slack', port: 'out', to: 'hold_order' },
      { from: 'notify_slack', port: 'error', to: 'hold_order' },
      { from: 'hold_order', port: 'out', to: 'done' },
    ],
  };

  const parallelDefinition: Json = {
    schema: 'archway.flows.definition.v1',
    slug: 'commerce-capture-and-hold',
    title: 'Commerce capture & hold',
    trigger: { id: 'on_order', type: 'webhook', provider: 'shopify' },
    nodes: [
      { id: 'branch_a_step', type: 'connect_tool', tool: 'slack_post_message' },
      { id: 'branch_b_step', type: 'connect_tool', tool: 'shopify_add_order_tag' },
    ],
    edges: [
      { from: 'on_order', port: 'out', to: 'branch_a_step' },
      { from: 'on_order', port: 'out', to: 'branch_b_step' },
    ],
  };

  const insertRun = async (
    client: PoolClient,
    orgId: string,
    runId: string,
    versionId: string,
    status: string,
    minute: number,
  ) => {
    const ts = new Date(Date.UTC(2027, 0, 15, 12, minute, 0));
    await client.query(
      `INSERT INTO fl_runs (id, org_id, flow_id, flow_version_id, workflow_id, run_id, status, started_at, finished_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)`,
      [runId, orgId, flowId, versionId, `wf_${runId}`, `temporal_${runId}`, status, ts],
    );
  };

  const insertStep = async (
    client: PoolClient,
    orgId: string,
    runId: string,
    nodeId: string,
    status: string,
    output: unknown,
    second: number,
    extra: { attempt?: number; blobRef?: string | null; errorSummary?: string | null } = {},
  ) => {
    const ts = new Date(Date.UTC(2027, 0, 15, 12, 0, second));
    await client.query(
      `INSERT INTO fl_run_steps (id, org_id, run_record_id, node_id, attempt, status, output_json, output_blob_ref, error_summary, started_at, finished_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)`,
      [
        `${runId}_${nodeId}_${extra.attempt ?? 1}`,
        orgId,
        runId,
        nodeId,
        extra.attempt ?? 1,
        status,
        output === undefined || output === null ? null : JSON.stringify(output),
        extra.blobRef ?? null,
        extra.errorSummary ?? null,
        ts,
      ],
    );
  };

  try {
    await withOrgTx(pool, orgA, async client => {
      await client.query(
        `INSERT INTO fl_flows (id, org_id, slug, title, status) VALUES ($1, $2, $3, $4, 'active')`,
        [flowId, orgA, 'commerce-capture-and-hold', 'Commerce capture & hold'],
      );
      await client.query(
        `INSERT INTO fl_flow_versions (id, org_id, flow_id, version_num, definition_json, content_sha256, published_by)
         VALUES ($1, $2, $3, 1, $4, 'sha_v1', 'tester'),
                ($5, $2, $3, 2, $6, 'sha_v2', 'tester')`,
        [verRoutedId, orgA, flowId, JSON.stringify(routedDefinition), verParallelId, JSON.stringify(parallelDefinition)],
      );

      // 1. Succeeded run with payment reconciliation_required + live receipt
      await insertRun(client, orgA, 'run_payment_reconcile', verRoutedId, 'succeeded', 10);
      await insertStep(client, orgA, 'run_payment_reconcile', 'check_total', 'succeeded', { result: true }, 1);
      await insertStep(
        client,
        orgA,
        'run_payment_reconcile',
        'capture_payment',
        'succeeded',
        {
          status: 'reconciliation_required',
          captureId: 'gid://shopify/OrderTransaction/999',
          settlementStatus: 'reconciliation_required',
          captured: false,
        },
        2,
      );

      // 2. Succeeded run with truncated fulfillment orders
      await insertRun(client, orgA, 'run_truncated_fo', verRoutedId, 'succeeded', 9);
      await insertStep(
        client,
        orgA,
        'run_truncated_fo',
        'list_fulfillment_orders',
        'succeeded',
        { fulfillment_orders_truncated: true, fulfillment_orders: [] },
        1,
      );

      // 3. Validated onError routed failure (notify_slack -> hold_order)
      await insertRun(client, orgA, 'run_routed_error', verRoutedId, 'succeeded', 8);
      await insertStep(
        client,
        orgA,
        'run_routed_error',
        'notify_slack',
        'failed',
        null,
        1,
        { errorSummary: 'CONNECT_TRANSPORT' },
      );
      await insertStep(
        client,
        orgA,
        'run_routed_error',
        'hold_order',
        'succeeded',
        { hold_id: 'gid://shopify/FulfillmentHold/77' },
        2,
      );

      // 4. Unvalidated parallel failure (branch_a_step fails, branch_b_step runs, NO onError edge)
      await insertRun(client, orgA, 'run_parallel_unrouted', verParallelId, 'succeeded', 7);
      await insertStep(
        client,
        orgA,
        'run_parallel_unrouted',
        'branch_a_step',
        'failed',
        null,
        1,
        { errorSummary: 'CONNECT_TRANSPORT' },
      );
      await insertStep(
        client,
        orgA,
        'run_parallel_unrouted',
        'branch_b_step',
        'succeeded',
        { tagged: true },
        2,
      );

      // 5. Fully simulated run (KV + _meta.simulated + internal branch)
      await insertRun(client, orgA, 'run_fully_simulated', verRoutedId, 'succeeded', 6);
      await insertStep(client, orgA, 'run_fully_simulated', 'check_total', 'succeeded', { result: true }, 1);
      await insertStep(client, orgA, 'run_fully_simulated', 'hold_order', 'succeeded', { hold_id: 'sim_1' }, 2);
      await insertStep(
        client,
        orgA,
        'run_fully_simulated',
        'tag_order',
        'succeeded',
        { tagged: true, _meta: { simulated: true, runtimeMode: 'demo' } },
        3,
      );
      await client.query(
        `INSERT INTO fl_state_kv (org_id, namespace, key, value_json)
         VALUES ($1, '_simulated_steps', $2, $3)`,
        [orgA, 'run_fully_simulated', JSON.stringify({ step_ids: { hold_order: true } })],
      );

      // 6. Fully live run
      await insertRun(client, orgA, 'run_fully_live', verRoutedId, 'succeeded', 5);
      await insertStep(client, orgA, 'run_fully_live', 'check_total', 'succeeded', { result: true }, 1);
      await insertStep(client, orgA, 'run_fully_live', 'hold_order', 'succeeded', { hold_id: 'live_1' }, 2);
      await insertStep(client, orgA, 'run_fully_live', 'tag_order', 'succeeded', { tagged: true }, 3);

      // 7. Mixed live + simulated run
      await insertRun(client, orgA, 'run_mixed_prov', verRoutedId, 'succeeded', 4);
      await insertStep(
        client,
        orgA,
        'run_mixed_prov',
        'hold_order',
        'succeeded',
        { hold_id: 'sim_hold_2', _meta: { runtimeMode: 'demo' } },
        1,
      );
      await insertStep(
        client,
        orgA,
        'run_mixed_prov',
        'tag_order',
        'succeeded',
        { order_id: '5001', tagged: true },
        2,
      );

      // 8. Unknown provenance run (simulated step + externalized blob step with NULL output_json)
      await insertRun(client, orgA, 'run_unknown_prov', verRoutedId, 'succeeded', 3);
      await insertStep(
        client,
        orgA,
        'run_unknown_prov',
        'hold_order',
        'succeeded',
        { hold_id: 'sim_hold_3', _meta: { simulated: true } },
        1,
      );
      await insertStep(
        client,
        orgA,
        'run_unknown_prov',
        'tag_order',
        'succeeded',
        null,
        2,
        { blobRef: 'blob://sha256/externalized-output' },
      );

      // 9. Internal-only run (provenance_mode = 'none')
      await insertRun(client, orgA, 'run_internal_only', verRoutedId, 'succeeded', 2);
      await insertStep(client, orgA, 'run_internal_only', 'check_total', 'succeeded', { result: false }, 1);
      await insertStep(client, orgA, 'run_internal_only', 'done', 'succeeded', {}, 2);
    });

    const app = createApp({
      pool,
      authResolver: createStaticTokenAuthResolver({
        orgA: { orgId: orgA, actorId: 'op_a', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
        orgB: { orgId: orgB, actorId: 'op_b', orgRole: 'admin', scopes: ['flows:read'] },
      }),
      ingressResolver: () => null,
      ledgerWebhookResolver: () => null,
      internalAuthSecret: 'internal-reconcile-secret',
      workflowStarter: {
        async startWorkflow() {
          throw new Error('unused');
        },
        async signalDecision() {
          throw new Error('unused');
        },
      },
    });

    const listRes = await app.request('/v1/runs?limit=50', {
      headers: { authorization: 'Bearer orgA' },
    });
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as { runs: Json[] };
    const byId = new Map(listBody.runs.map(row => [String(row.id), row]));

    // Cross-org isolation stays enforced under FORCE RLS
    const orgBRes = await app.request('/v1/runs?limit=50', {
      headers: { authorization: 'Bearer orgB' },
    });
    assert.equal(orgBRes.status, 200);
    assert.deepEqual(((await orgBRes.json()) as { runs: Json[] }).runs, []);

    // 1. Succeeded payment reconciliation run surfaces immediately on GET /v1/runs and GET /v1/runs/:id
    const paymentRun = byId.get('run_payment_reconcile')!;
    assert.equal(paymentRun.status, 'succeeded');
    assert.equal(paymentRun.has_simulated_steps, false);
    assert.equal(paymentRun.provenance_mode, 'fully_live');
    assert.deepEqual(paymentRun.reconciliation_summary, {
      payment_reconciliation_count: 1,
      first_payment_step_id: 'capture_payment',
      first_payment_settlement_status: 'reconciliation_required',
      first_payment_receipt_id: 'gid://shopify/OrderTransaction/999',
      truncated_fulfillment_count: 0,
      first_truncated_step_id: null,
      routed_error_count: 0,
      first_routed_error_step_id: null,
      first_routed_error_tool_name: null,
      recorded_step_count: 2,
      simulated_step_count: 0,
      live_step_count: 1,
      unattested_external_step_count: 0,
      provenance_mode: 'fully_live',
    });

    const paymentSingleRes = await app.request('/v1/runs/run_payment_reconcile', {
      headers: { authorization: 'Bearer orgA' },
    });
    assert.equal(paymentSingleRes.status, 200);
    const paymentSingle = (await paymentSingleRes.json()) as Json;
    assert.deepEqual(paymentSingle.reconciliation_summary, paymentRun.reconciliation_summary);
    assert.equal(paymentSingle.provenance_mode, 'fully_live');

    // 2. Truncated fulfillment run
    const truncatedRun = byId.get('run_truncated_fo')!;
    assert.deepEqual(truncatedRun.reconciliation_summary, {
      payment_reconciliation_count: 0,
      first_payment_step_id: null,
      first_payment_settlement_status: null,
      first_payment_receipt_id: null,
      truncated_fulfillment_count: 1,
      first_truncated_step_id: 'list_fulfillment_orders',
      routed_error_count: 0,
      first_routed_error_step_id: null,
      first_routed_error_tool_name: null,
      recorded_step_count: 1,
      simulated_step_count: 0,
      live_step_count: 1,
      unattested_external_step_count: 0,
      provenance_mode: 'fully_live',
    });

    // 3. Graph-validated onError route counts routed_error_count = 1 with exact tool name
    const routedRun = byId.get('run_routed_error')!;
    assert.equal((routedRun.reconciliation_summary as Json).routed_error_count, 1);
    assert.equal((routedRun.reconciliation_summary as Json).first_routed_error_step_id, 'notify_slack');
    assert.equal((routedRun.reconciliation_summary as Json).first_routed_error_tool_name, 'slack_post_message');

    // 4. Parallel/unrouted failure without an onError edge does NOT fabricate routed_error_count
    const parallelRun = byId.get('run_parallel_unrouted')!;
    assert.equal((parallelRun.reconciliation_summary as Json).routed_error_count, 0);
    assert.equal((parallelRun.reconciliation_summary as Json).first_routed_error_step_id, null);

    // 5. Fully simulated run
    const fullySimRun = byId.get('run_fully_simulated')!;
    assert.equal(fullySimRun.has_simulated_steps, true);
    assert.equal(fullySimRun.provenance_mode, 'fully_simulated');
    assert.deepEqual(fullySimRun.reconciliation_summary, {
      payment_reconciliation_count: 0,
      first_payment_step_id: null,
      first_payment_settlement_status: null,
      first_payment_receipt_id: null,
      truncated_fulfillment_count: 0,
      first_truncated_step_id: null,
      routed_error_count: 0,
      first_routed_error_step_id: null,
      first_routed_error_tool_name: null,
      recorded_step_count: 3,
      simulated_step_count: 2,
      live_step_count: 0,
      unattested_external_step_count: 0,
      provenance_mode: 'fully_simulated',
    });

    // 6. Fully live run
    const fullyLiveRun = byId.get('run_fully_live')!;
    assert.equal(fullyLiveRun.has_simulated_steps, false);
    assert.equal(fullyLiveRun.provenance_mode, 'fully_live');
    assert.equal((fullyLiveRun.reconciliation_summary as Json).live_step_count, 2);
    assert.equal((fullyLiveRun.reconciliation_summary as Json).simulated_step_count, 0);

    // 7. Mixed live + simulated run
    const mixedRun = byId.get('run_mixed_prov')!;
    assert.equal(mixedRun.has_simulated_steps, true);
    assert.equal(mixedRun.provenance_mode, 'mixed');
    assert.equal((mixedRun.reconciliation_summary as Json).simulated_step_count, 1);
    assert.equal((mixedRun.reconciliation_summary as Json).live_step_count, 1);
    assert.equal((mixedRun.reconciliation_summary as Json).unattested_external_step_count, 0);

    // 8. Unknown provenance run (simulated + unattested externalized blob output)
    const unknownRun = byId.get('run_unknown_prov')!;
    assert.equal(unknownRun.has_simulated_steps, true);
    assert.equal(unknownRun.provenance_mode, 'unknown');
    assert.equal((unknownRun.reconciliation_summary as Json).simulated_step_count, 1);
    assert.equal((unknownRun.reconciliation_summary as Json).live_step_count, 0);
    assert.equal((unknownRun.reconciliation_summary as Json).unattested_external_step_count, 1);

    // 9. Internal-only run -> provenance_mode = 'none'
    const internalRun = byId.get('run_internal_only')!;
    assert.equal(internalRun.has_simulated_steps, false);
    assert.equal(internalRun.provenance_mode, 'none');
    assert.equal((internalRun.reconciliation_summary as Json).recorded_step_count, 2);
    assert.equal((internalRun.reconciliation_summary as Json).simulated_step_count, 0);
    assert.equal((internalRun.reconciliation_summary as Json).live_step_count, 0);
  } finally {
    await close();
  }
});
