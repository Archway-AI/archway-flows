import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { applyControlPlaneSchema, createPool, withOrgTx } from '@archwayai/flows-db';
import {
  classifyPersistedStepProvenance,
  runHasReconciliationAttention,
  createApp,
  createStaticTokenAuthResolver,
  signInternalOrgRequest,
  signInternalRequest,
  summarizeRunReconciliation,
} from '../dist/index.js';
import {
  isLiveStepOutput,
  isSimulatedStepOutput,
  liveStepOutputSql,
  simulatedStepOutputSql,
} from '../dist/reconciliation.js';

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
      { id: 'tag_unrouted_high_value_review', type: 'connect_tool', tool: 'shopify_add_order_tag' },
      { id: 'approve_hold', type: 'approval', ledgerAction: 'shopify.fulfillment_order.hold' },
      { id: 'tag_declined', type: 'connect_tool', tool: 'shopify_add_order_tag' },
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

      // 5. Legacy node_id fallback fixture (only used when no row matched by s.id)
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
        [orgA, 'run_fully_simulated', JSON.stringify({ step_ids: { hold_order: true, tag_order: true } })],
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
      await client.query(
        `INSERT INTO fl_state_kv (org_id, namespace, key, value_json)
         VALUES ($1, '_simulated_steps', $2, $3)`,
        [orgA, 'run_mixed_prov', JSON.stringify({ step_ids: { hold_order: true } })],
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
      await client.query(
        `INSERT INTO fl_state_kv (org_id, namespace, key, value_json)
         VALUES ($1, '_simulated_steps', $2, $3)`,
        [orgA, 'run_unknown_prov', JSON.stringify({ step_ids: { hold_order: true } })],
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

      // 10. Unrouted manual-review tag run (NO fulfillment truncation!)
      await insertRun(client, orgA, 'run_manual_review_tag', verRoutedId, 'succeeded', 11);
      await insertStep(
        client,
        orgA,
        'run_manual_review_tag',
        'list_fulfillment_orders',
        'succeeded',
        { fulfillment_orders_truncated: false, fulfillment_orders: [] },
        1,
      );
      await insertStep(
        client,
        orgA,
        'run_manual_review_tag',
        'tag_unrouted_high_value_review',
        'succeeded',
        { applied: true, tag: 'high-value-routing-manual-review' },
        2,
      );

      // 11. Succeeded run with expired approval + fallback declined tag (must classify expired, not declined)
      await insertRun(client, orgA, 'run_expired_approval', verRoutedId, 'succeeded', 12);
      await insertStep(
        client,
        orgA,
        'run_expired_approval',
        'approve_hold',
        'succeeded',
        { decision: 'expired', actionId: 'act_exp_1' },
        1,
      );
      await insertStep(
        client,
        orgA,
        'run_expired_approval',
        'tag_declined',
        'succeeded',
        { applied: true, tag: 'hold-not-approved' },
        2,
      );

      // 12. Succeeded run with rejected/declined approval
      await insertRun(client, orgA, 'run_declined_approval', verRoutedId, 'succeeded', 13);
      await insertStep(
        client,
        orgA,
        'run_declined_approval',
        'approve_hold',
        'succeeded',
        { decision: 'rejected', actionId: 'act_rej_1' },
        1,
      );

      // 13-15. Runs whose steps will be persisted via the REAL worker callback endpoints
      await insertRun(client, orgA, 'run_cb_single_sim', verRoutedId, 'running', 14);
      await insertRun(client, orgA, 'run_cb_mixed', verRoutedId, 'running', 15);
      await insertRun(client, orgA, 'run_cb_live', verRoutedId, 'running', 16);
      await insertRun(client, orgA, 'run_cb_unattested', verRoutedId, 'running', 17);
    });

    const internalSecret = 'internal-reconcile-secret';
    const fixedNowSec = Math.floor(Date.now() / 1000);
    const app = createApp({
      pool,
      authResolver: createStaticTokenAuthResolver({
        orgA: { orgId: orgA, actorId: 'op_a', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
        orgB: { orgId: orgB, actorId: 'op_b', orgRole: 'admin', scopes: ['flows:read'] },
      }),
      ingressResolver: () => null,
      ledgerWebhookResolver: () => null,
      internalAuthSecret: internalSecret,
      nowSec: () => fixedNowSec,
      workflowStarter: {
        async startWorkflow() {
          throw new Error('unused');
        },
        async signalDecision() {
          throw new Error('unused');
        },
      },
    });

    const postCallback = async (path: string, payload: unknown) => {
      const raw = JSON.stringify(payload);
      const res = await app.request(path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-archway-org-id': orgA,
          'x-archway-internal-signature': signInternalRequest('POST', path, raw, internalSecret, fixedNowSec),
        },
        body: raw,
      });
      assert.equal(res.status, 200, `${path} failed: ${await res.clone().text()}`);
      return (await res.json()) as Json;
    };

    // Real worker callback path #1: single simulated demo step with ordinary output ({ ok: true }, NO _meta.simulated)
    await postCallback('/internal/runs/run_cb_single_sim/steps/batch', {
      org_id: orgA,
      run_id: 'run_cb_single_sim',
      steps: [
        { node_id: 'check_total', status: 'succeeded', output_json: { result: true } },
        { node_id: 'hold_order', status: 'succeeded', simulated: true, output_json: { ok: true }, run_status: 'succeeded' },
      ],
    });

    // Real worker callback path #2: mixed run (one simulated step + one live step)
    await postCallback('/internal/runs/run_cb_mixed/steps', {
      org_id: orgA,
      run_id: 'run_cb_mixed',
      node_id: 'hold_order',
      status: 'succeeded',
      simulated: true,
      output_json: { ok: true },
    });
    await postCallback('/internal/runs/run_cb_mixed/steps', {
      org_id: orgA,
      run_id: 'run_cb_mixed',
      node_id: 'tag_order',
      status: 'succeeded',
      simulated: false,
      output_json: { order_id: '5001', tagged: true },
      run_status: 'succeeded',
    });

    // Real worker callback path #3: fully live run
    await postCallback('/internal/runs/run_cb_live/steps/batch', {
      org_id: orgA,
      run_id: 'run_cb_live',
      steps: [
        { node_id: 'check_total', status: 'succeeded', output_json: { result: true } },
        { node_id: 'hold_order', status: 'succeeded', output_json: { hold_id: 'live_cb_1' } },
        { node_id: 'tag_order', status: 'succeeded', output_json: { tagged: true }, run_status: 'succeeded' },
      ],
    });

    // Real worker callback path #4: simulated step + unattested externalized blob step + skipped + waiting_approval
    await postCallback('/internal/runs/run_cb_unattested/steps/batch', {
      org_id: orgA,
      run_id: 'run_cb_unattested',
      steps: [
        { node_id: 'hold_order', status: 'succeeded', simulated: true, output_json: { ok: true } },
        { node_id: 'tag_order', status: 'succeeded', output_json: null, output_blob_ref: 'blob://sha256/ext-1' },
        { node_id: 'notify_slack', status: 'skipped', output_json: null },
        { node_id: 'approve_hold', status: 'waiting_approval', output_json: null, ledger_action_id: 'act_w_1' },
      ],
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

    // Verify count invariant across every single run returned by GET /v1/runs
    for (const row of listBody.runs) {
      const s = row.reconciliation_summary as {
        simulated_step_count: number;
        live_step_count: number;
        unattested_external_step_count: number;
        recorded_step_count: number;
      };
      assert.ok(
        s.simulated_step_count + s.live_step_count + s.unattested_external_step_count <= s.recorded_step_count,
        `Run ${String(row.id)} violated step provenance count invariant: ${JSON.stringify(s)}`,
      );
    }

    // 1. Succeeded payment reconciliation run surfaces immediately on GET /v1/runs and GET /v1/runs/:id
    const paymentRun = byId.get('run_payment_reconcile')!;
    assert.equal(paymentRun.status, 'succeeded');
    assert.equal(paymentRun.has_simulated_steps, false);
    assert.equal(paymentRun.provenance_mode, 'fully_live');
    const paymentSummary = paymentRun.reconciliation_summary as Json;
    assert.equal(paymentSummary.payment_reconciliation_count, 1);
    assert.equal(paymentSummary.first_payment_step_id, 'capture_payment');
    assert.equal(paymentSummary.first_payment_settlement_status, 'reconciliation_required');
    assert.equal(paymentSummary.first_payment_receipt_id, 'gid://shopify/OrderTransaction/999');
    assert.equal(paymentSummary.recorded_step_count, 2);
    assert.equal(paymentSummary.simulated_step_count, 0);
    assert.equal(paymentSummary.live_step_count, 1);
    assert.equal(paymentSummary.unattested_external_step_count, 0);
    assert.equal(paymentSummary.provenance_mode, 'fully_live');
    assert.equal(paymentSummary.resolved, false);
    assert.equal(paymentSummary.unresolved_count, 1);
    assert.equal(paymentSummary.resolved_count, 0);
    const paymentItems = paymentSummary.unresolved_items as Json[];
    assert.equal(paymentItems.length, 1);
    assert.equal(paymentItems[0]?.category, 'capture_reconciliation');
    assert.equal(paymentItems[0]?.step_id, 'capture_payment');
    assert.equal(paymentItems[0]?.node_id, 'capture_payment');
    assert.equal(paymentItems[0]?.receipt_id, 'gid://shopify/OrderTransaction/999');
    assert.equal(paymentItems[0]?.resolved, false);
    assert.match(String(paymentItems[0]?.evidence_digest), /^[0-9a-f]{16}$/);
    assert.equal(
      paymentItems[0]?.issue_key,
      `capture_reconciliation:capture_payment:${String(paymentItems[0]?.evidence_digest)}`,
    );

    const paymentSingleRes = await app.request('/v1/runs/run_payment_reconcile', {
      headers: { authorization: 'Bearer orgA' },
    });
    assert.equal(paymentSingleRes.status, 200);
    const paymentSingle = (await paymentSingleRes.json()) as Json;
    assert.deepEqual(paymentSingle.reconciliation_summary, paymentRun.reconciliation_summary);
    assert.equal(paymentSingle.provenance_mode, 'fully_live');

    // 2. Truncated fulfillment run (genuine truncation only)
    const truncatedRun = byId.get('run_truncated_fo')!;
    const truncatedSummary = truncatedRun.reconciliation_summary as Json;
    assert.equal(truncatedSummary.payment_reconciliation_count, 0);
    assert.equal(truncatedSummary.truncated_fulfillment_count, 1);
    assert.equal(truncatedSummary.first_truncated_step_id, 'list_fulfillment_orders');
    assert.equal(truncatedSummary.manual_review_routing_count, 0);
    assert.equal(truncatedSummary.recorded_step_count, 1);
    assert.equal(truncatedSummary.live_step_count, 1);
    assert.equal(truncatedSummary.provenance_mode, 'fully_live');
    assert.equal(truncatedSummary.unresolved_count, 1);
    assert.equal((truncatedSummary.unresolved_items as Json[])[0]?.category, 'truncated_fulfillment');
    assert.equal((truncatedSummary.unresolved_items as Json[])[0]?.detail_kind, 'truncated_fulfillment');

    // 3. Graph-validated onError route counts routed_error_count = 1 with exact tool name
    const routedRun = byId.get('run_routed_error')!;
    assert.equal((routedRun.reconciliation_summary as Json).routed_error_count, 1);
    assert.equal((routedRun.reconciliation_summary as Json).first_routed_error_step_id, 'notify_slack');
    assert.equal((routedRun.reconciliation_summary as Json).first_routed_error_tool_name, 'slack_post_message');

    // 4. Parallel/unrouted failure without an onError edge does NOT fabricate routed_error_count
    const parallelRun = byId.get('run_parallel_unrouted')!;
    assert.equal((parallelRun.reconciliation_summary as Json).routed_error_count, 0);
    assert.equal((parallelRun.reconciliation_summary as Json).first_routed_error_step_id, null);

    // 5. Legacy node_id fallback fixture
    const fullySimRun = byId.get('run_fully_simulated')!;
    assert.equal(fullySimRun.has_simulated_steps, true);
    assert.equal(fullySimRun.provenance_mode, 'fully_simulated');
    const fullySimSummary = fullySimRun.reconciliation_summary as Json;
    assert.equal(fullySimSummary.recorded_step_count, 3);
    assert.equal(fullySimSummary.simulated_step_count, 2);
    assert.equal(fullySimSummary.live_step_count, 0);
    assert.equal(fullySimSummary.unattested_external_step_count, 0);
    assert.equal(fullySimSummary.provenance_mode, 'fully_simulated');
    assert.equal(fullySimSummary.resolved, false);
    assert.equal((fullySimSummary.items as Json[])[0]?.category, 'simulated_demo_run');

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

    // 10. Unrouted manual-review tag is separated from truncated_fulfillment_count
    const manualReviewRun = byId.get('run_manual_review_tag')!;
    assert.equal((manualReviewRun.reconciliation_summary as Json).truncated_fulfillment_count, 0);
    assert.equal((manualReviewRun.reconciliation_summary as Json).first_truncated_step_id, null);
    assert.equal((manualReviewRun.reconciliation_summary as Json).manual_review_routing_count, 1);
    assert.equal(
      (manualReviewRun.reconciliation_summary as Json).first_manual_review_routing_step_id,
      'tag_unrouted_high_value_review',
    );

    // 11. Expired approval parity (and fallback tag does not double-count as declined)
    const expiredApprovalRun = byId.get('run_expired_approval')!;
    assert.equal((expiredApprovalRun.reconciliation_summary as Json).expired_approval_count, 1);
    assert.equal((expiredApprovalRun.reconciliation_summary as Json).first_expired_approval_step_id, 'approve_hold');
    assert.equal((expiredApprovalRun.reconciliation_summary as Json).declined_approval_count, 0);
    assert.equal((expiredApprovalRun.reconciliation_summary as Json).first_declined_approval_step_id, null);

    // 12. Declined/rejected approval parity
    const declinedApprovalRun = byId.get('run_declined_approval')!;
    assert.equal((declinedApprovalRun.reconciliation_summary as Json).declined_approval_count, 1);
    assert.equal((declinedApprovalRun.reconciliation_summary as Json).first_declined_approval_step_id, 'approve_hold');
    assert.equal((declinedApprovalRun.reconciliation_summary as Json).expired_approval_count, 0);

    // 13. Real worker callback path #1: single simulated demo step with ordinary output ({ ok: true })
    //     MUST classify as fully_simulated (1 simulated, 0 live) on GET /v1/runs, GET /v1/runs/:id, and /steps!
    const cbSingleSim = byId.get('run_cb_single_sim')!;
    assert.equal(cbSingleSim.provenance_mode, 'fully_simulated');
    assert.equal((cbSingleSim.reconciliation_summary as Json).simulated_step_count, 1);
    assert.equal((cbSingleSim.reconciliation_summary as Json).live_step_count, 0);
    assert.equal((cbSingleSim.reconciliation_summary as Json).unattested_external_step_count, 0);
    assert.equal((cbSingleSim.reconciliation_summary as Json).recorded_step_count, 2);

    const cbSingleSimDetail = (await (await app.request('/v1/runs/run_cb_single_sim', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal(cbSingleSimDetail.provenance_mode, 'fully_simulated');
    assert.deepEqual(cbSingleSimDetail.reconciliation_summary, cbSingleSim.reconciliation_summary);

    const cbSingleSimSteps = ((await (await app.request('/v1/runs/run_cb_single_sim/steps', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { steps: Json[] }).steps;
    const cbHoldStep = cbSingleSimSteps.find(s => s.node_id === 'hold_order');
    assert.equal(cbHoldStep?.simulated, true);
    assert.equal(cbHoldStep?.type, 'connect_tool');
    assert.equal(cbSingleSimSteps.find(s => s.node_id === 'check_total')?.type, 'branch');
    assert.equal(
      cbSingleSimSteps.find(s => s.node_id === 'check_total')?.simulated,
      undefined,
      'internal branch step must not emit simulated: false as affirmative live proof',
    );
    // Confirm the real callback persisted the DB step-row ID (`s.id`), NOT `node_id`
    const storedSimKv = await withOrgTx(pool, orgA, client =>
      client.query<{ value_json: { step_ids?: Record<string, boolean> } }>(
        `SELECT value_json FROM fl_state_kv WHERE namespace = '_simulated_steps' AND key = 'run_cb_single_sim'`,
      ),
    );
    const storedStepIds = storedSimKv.rows[0]?.value_json?.step_ids ?? {};
    assert.equal(storedStepIds[String(cbHoldStep?.id)], true);
    assert.equal(storedStepIds.hold_order, undefined);

    // 14. Real worker callback path #2: mixed run (one simulated callback + one live callback)
    const cbMixed = byId.get('run_cb_mixed')!;
    assert.equal(cbMixed.provenance_mode, 'mixed');
    assert.equal((cbMixed.reconciliation_summary as Json).simulated_step_count, 1);
    assert.equal((cbMixed.reconciliation_summary as Json).live_step_count, 1);
    assert.equal((cbMixed.reconciliation_summary as Json).recorded_step_count, 2);

    const cbMixedSteps = ((await (await app.request('/v1/runs/run_cb_mixed/steps', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { steps: Json[] }).steps;
    assert.equal(cbMixedSteps.find(s => s.node_id === 'hold_order')?.simulated, true);
    assert.equal(cbMixedSteps.find(s => s.node_id === 'tag_order')?.simulated, false);

    // 15. Real worker callback path #3: fully live run
    const cbLive = byId.get('run_cb_live')!;
    assert.equal(cbLive.provenance_mode, 'fully_live');
    assert.equal((cbLive.reconciliation_summary as Json).simulated_step_count, 0);
    assert.equal((cbLive.reconciliation_summary as Json).live_step_count, 2);
    const cbLiveSteps = ((await (await app.request('/v1/runs/run_cb_live/steps', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { steps: Json[] }).steps;
    assert.equal(cbLiveSteps.find(s => s.node_id === 'check_total')?.simulated, undefined);
    assert.equal(cbLiveSteps.find(s => s.node_id === 'hold_order')?.simulated, false);
    assert.equal(cbLiveSteps.find(s => s.node_id === 'tag_order')?.simulated, false);

    // 16. Real worker callback path #4: normalizeStepRow NEVER emits simulated: false on unattested/skipped/waiting steps
    const cbUnattested = byId.get('run_cb_unattested')!;
    assert.equal(cbUnattested.provenance_mode, 'unknown');
    assert.equal((cbUnattested.reconciliation_summary as Json).simulated_step_count, 1);
    assert.equal((cbUnattested.reconciliation_summary as Json).live_step_count, 0);
    assert.equal((cbUnattested.reconciliation_summary as Json).unattested_external_step_count, 1);
    const cbUnattestedSteps = ((await (await app.request('/v1/runs/run_cb_unattested/steps', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { steps: Json[] }).steps;
    assert.equal(cbUnattestedSteps.find(s => s.node_id === 'hold_order')?.simulated, true);
    assert.equal(cbUnattestedSteps.find(s => s.node_id === 'tag_order')?.simulated, undefined);
    assert.equal(cbUnattestedSteps.find(s => s.node_id === 'notify_slack')?.simulated, undefined);
    assert.equal(cbUnattestedSteps.find(s => s.node_id === 'approve_hold')?.simulated, undefined);
  } finally {
    await close();
  }
});

test('GET /v1/runs/reconciliation discovers unresolved runs beyond the 50-run window and POST /v1/runs/:id/reconciliation/resolve persists durable resolution on Postgres 18 FORCE RLS', async t => {
  const pools = await openIsolatedPools(t);
  if (!pools) return;
  const { pool, close } = pools;

  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const orgA = `recon_win_a_${suffix}`;
  const orgB = `recon_win_b_${suffix}`;
  const flowId = `flow_win_${suffix}`;
  const versionId = `ver_win_${suffix}`;
  const internalSecret = 'internal-window-secret';
  const fixedNowSec = 1_800_000_000;

  const definition: Json = {
    schema: 'archway.flows.definition.v1',
    slug: 'commerce-capture-window',
    title: 'Commerce capture window',
    trigger: { id: 'on_order', type: 'webhook', provider: 'shopify' },
    nodes: [
      { id: 'capture_payment', type: 'connect_tool', tool: 'shopify_capture_payment' },
      { id: 'done', type: 'noop' },
    ],
    edges: [
      { from: 'on_order', port: 'out', to: 'capture_payment' },
      { from: 'capture_payment', port: 'out', to: 'done' },
    ],
  };

  try {
    await withOrgTx(pool, orgA, async client => {
      await client.query(
        `INSERT INTO fl_flows (id, org_id, slug, title, status) VALUES ($1, $2, $3, $4, 'active')`,
        [flowId, orgA, 'commerce-capture-window', 'Commerce capture window'],
      );
      await client.query(
        `INSERT INTO fl_flow_versions (id, org_id, flow_id, version_num, definition_json, content_sha256, published_by)
         VALUES ($1, $2, $3, 1, $4, 'sha_win_v1', 'tester')`,
        [versionId, orgA, flowId, JSON.stringify(definition)],
      );

      // Older unresolved payment reconciliation run at T+0s
      const oldTs = new Date(Date.UTC(2027, 1, 1, 10, 0, 0));
      await client.query(
        `INSERT INTO fl_runs (id, org_id, flow_id, flow_version_id, workflow_id, run_id, status, started_at, finished_at)
         VALUES ('run_old_unresolved_capture', $1, $2, $3, 'wf_old_cap', 'temporal_old_cap', 'succeeded', $4, $4)`,
        [orgA, flowId, versionId, oldTs],
      );
      await client.query(
        `INSERT INTO fl_run_steps (id, org_id, run_record_id, node_id, attempt, status, output_json, started_at, finished_at)
         VALUES ($1, $2, 'run_old_unresolved_capture', 'capture_payment', 1, 'succeeded', $3, $4, $4)`,
        [
          randomUUID(),
          orgA,
          JSON.stringify({
            status: 'reconciliation_required',
            transaction_id: 'gid://shopify/OrderTransaction/55501',
            captured: false,
            amount: '149.00',
            currency: 'USD',
          }),
          oldTs,
        ],
      );

      // 55 newer succeeded healthy runs pushing the unresolved capture out of GET /v1/runs?limit=50
      for (let i = 1; i <= 55; i += 1) {
        const ts = new Date(Date.UTC(2027, 1, 1, 10, 0, i));
        const runId = `run_healthy_${String(i).padStart(3, '0')}`;
        await client.query(
          `INSERT INTO fl_runs (id, org_id, flow_id, flow_version_id, workflow_id, run_id, status, started_at, finished_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'succeeded', $7, $7)`,
          [runId, orgA, flowId, versionId, `wf_${runId}`, `temporal_${runId}`, ts],
        );
        await client.query(
          `INSERT INTO fl_run_steps (id, org_id, run_record_id, node_id, attempt, status, output_json, started_at, finished_at)
           VALUES ($1, $2, $3, 'capture_payment', 1, 'succeeded', $4, $5, $5)`,
          [
            randomUUID(),
            orgA,
            runId,
            JSON.stringify({ status: 'success', captured: true, transaction_id: `tx_ok_${i}` }),
            ts,
          ],
        );
      }
    });

    const app = createApp({
      pool,
      authResolver: createStaticTokenAuthResolver({
        orgA: { orgId: orgA, actorId: 'op_admin_a', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
        viewerA: { orgId: orgA, actorId: 'op_viewer_a', orgRole: 'viewer', scopes: ['flows:read'] },
        orgB: { orgId: orgB, actorId: 'op_admin_b', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      }),
      ingressResolver: () => null,
      ledgerWebhookResolver: () => null,
      internalAuthSecret: internalSecret,
      nowSec: () => fixedNowSec,
      workflowStarter: {
        async startWorkflow() {
          throw new Error('unused');
        },
        async signalDecision() {
          throw new Error('unused');
        },
      },
    });

    // 1. Recent 50-run window does NOT contain the older unresolved capture
    const recentRes = await app.request('/v1/runs?limit=50', {
      headers: { authorization: 'Bearer orgA' },
    });
    assert.equal(recentRes.status, 200);
    const recentRuns = ((await recentRes.json()) as { runs: Json[] }).runs;
    assert.equal(recentRuns.length, 50);
    assert.equal(
      recentRuns.some(run => run.id === 'run_old_unresolved_capture'),
      false,
      'older unresolved capture should fall outside GET /v1/runs?limit=50',
    );

    // 2. Server-side reconciliation discovery STILL returns the older unresolved capture
    const reconRes = await app.request('/v1/runs/reconciliation', {
      headers: { authorization: 'Bearer orgA' },
    });
    assert.equal(reconRes.status, 200);
    const reconBody = (await reconRes.json()) as { runs: Json[]; include_resolved: boolean };
    assert.equal(reconBody.include_resolved, false);
    assert.deepEqual(
      reconBody.runs.map(run => run.id),
      ['run_old_unresolved_capture'],
    );
    assert.equal(
      (reconBody.runs[0]!.reconciliation_summary as Json).payment_reconciliation_count,
      1,
    );
    assert.equal((reconBody.runs[0]!.reconciliation_summary as Json).resolved, false);

    // Also works via GET /v1/runs?attention_only=true
    const attentionRes = await app.request('/v1/runs?attention_only=true', {
      headers: { authorization: 'Bearer orgA' },
    });
    assert.equal(attentionRes.status, 200);
    assert.deepEqual(
      (((await attentionRes.json()) as { runs: Json[] }).runs).map(run => run.id),
      ['run_old_unresolved_capture'],
    );

    // 3. Cross-org FORCE RLS isolation & RBAC checks
    const orgBReconRes = await app.request('/v1/runs/reconciliation', {
      headers: { authorization: 'Bearer orgB' },
    });
    assert.equal(orgBReconRes.status, 200);
    assert.deepEqual(((await orgBReconRes.json()) as { runs: Json[] }).runs, []);

    const orgBResolveRes = await app.request('/v1/runs/run_old_unresolved_capture/reconciliation/resolve', {
      method: 'POST',
      headers: { authorization: 'Bearer orgB', 'content-type': 'application/json' },
      body: JSON.stringify({
        note: 'cross-org attempt',
        stepId: 'capture_payment',
        category: 'capture_reconciliation',
      }),
    });
    assert.equal(orgBResolveRes.status, 404);

    const viewerResolveRes = await app.request('/v1/runs/run_old_unresolved_capture/reconciliation/resolve', {
      method: 'POST',
      headers: { authorization: 'Bearer viewerA', 'content-type': 'application/json' },
      body: JSON.stringify({
        note: 'viewer attempt',
        stepId: 'capture_payment',
        category: 'capture_reconciliation',
      }),
    });
    assert.equal(viewerResolveRes.status, 403);

    // Missing category or step_id fails closed with HTTP 400
    const missingFieldsRes = await app.request('/v1/runs/run_old_unresolved_capture/reconciliation/resolve', {
      method: 'POST',
      headers: { authorization: 'Bearer orgA', 'content-type': 'application/json' },
      body: JSON.stringify({ note: 'missing identity' }),
    });
    assert.equal(missingFieldsRes.status, 400);

    // Non-existent issue on a healthy run fails closed with HTTP 404 (cannot pre-suppress future issues!)
    const fabricatedIssueRes = await app.request('/v1/runs/run_healthy_001/reconciliation/resolve', {
      method: 'POST',
      headers: { authorization: 'Bearer orgA', 'content-type': 'application/json' },
      body: JSON.stringify({
        stepId: 'capture_payment',
        category: 'capture_reconciliation',
        note: 'pre-suppress attempt',
      }),
    });
    assert.equal(fabricatedIssueRes.status, 404);

    // Internal state KV route must block tampering with _reconciliation_resolutions
    const tamperPath = `/internal/state/${orgA}/_reconciliation_resolutions/run_old_unresolved_capture`;
    const tamperRaw = JSON.stringify({ value: { resolvedBy: 'spoofed' } });
    const tamperRes = await app.request(tamperPath, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'x-archway-org-id': orgA,
        'x-archway-internal-signature': signInternalRequest('PUT', tamperPath, tamperRaw, internalSecret, fixedNowSec),
      },
      body: tamperRaw,
    });
    assert.equal(tamperRes.status, 403);

    // 4. Operator resolves the run durably via POST /v1/runs/:id/reconciliation/resolve
    const activeCaptureItem = ((reconBody.runs[0]!.reconciliation_summary as Json).unresolved_items as Json[])[0]!;
    const resolveRes = await app.request('/v1/runs/run_old_unresolved_capture/reconciliation/resolve', {
      method: 'POST',
      headers: { authorization: 'Bearer orgA', 'content-type': 'application/json' },
      body: JSON.stringify({
        note: 'Verified capture in Shopify Admin #55501',
        stepId: 'capture_payment',
        category: 'capture_reconciliation',
        evidenceDigest: activeCaptureItem.evidence_digest,
      }),
    });
    assert.equal(resolveRes.status, 200);
    const resolveBody = (await resolveRes.json()) as Json;
    const expectedResolvedAt = new Date(fixedNowSec * 1000).toISOString();
    assert.equal(resolveBody.ok, true);
    assert.equal(resolveBody.run_id, 'run_old_unresolved_capture');
    assert.equal(resolveBody.resolved, true);
    assert.equal(resolveBody.already_resolved, false);
    assert.equal(resolveBody.issue_key, activeCaptureItem.issue_key);
    assert.equal(resolveBody.evidence_digest, activeCaptureItem.evidence_digest);
    assert.equal(resolveBody.resolved_by, 'op_admin_a');
    assert.equal(resolveBody.resolved_at, expectedResolvedAt);
    assert.equal(resolveBody.note, 'Verified capture in Shopify Admin #55501');

    // Verify durable v2 per-issue storage in RLS-protected fl_state_kv + audit log row in fl_audit_log
    const storedKv = await withOrgTx(pool, orgA, client =>
      client.query<{ value_json: Json }>(
        `SELECT value_json FROM fl_state_kv WHERE namespace = '_reconciliation_resolutions' AND key = 'run_old_unresolved_capture'`,
      ),
    );
    assert.deepEqual(storedKv.rows[0]?.value_json, {
      version: 2,
      items: {
        [String(activeCaptureItem.issue_key)]: {
          issue_key: activeCaptureItem.issue_key,
          category: 'capture_reconciliation',
          step_id: 'capture_payment',
          evidence_digest: activeCaptureItem.evidence_digest,
          resolved_at: expectedResolvedAt,
          resolved_by: 'op_admin_a',
          note: 'Verified capture in Shopify Admin #55501',
        },
      },
    });

    const auditRowsAfterFirst = await withOrgTx(pool, orgA, client =>
      client.query<{ action: string; resource_id: string; metadata_json: Json }>(
        `SELECT action, resource_id, metadata_json FROM fl_audit_log
         WHERE resource_type = 'run' AND resource_id = 'run_old_unresolved_capture' AND action = 'run.reconciliation_resolved'`,
      ),
    );
    assert.equal(auditRowsAfterFirst.rows.length, 1);
    assert.equal(auditRowsAfterFirst.rows[0]?.metadata_json.issue_key, activeCaptureItem.issue_key);
    assert.equal(auditRowsAfterFirst.rows[0]?.metadata_json.evidence_digest, activeCaptureItem.evidence_digest);

    // Resolving the exact same item a second time is idempotent (already_resolved: true, zero duplicate audit rows)
    const idempotentRes = await app.request('/v1/runs/run_old_unresolved_capture/reconciliation/resolve', {
      method: 'POST',
      headers: { authorization: 'Bearer orgA', 'content-type': 'application/json' },
      body: JSON.stringify({
        note: 'Duplicate click should not duplicate audit log',
        stepId: 'capture_payment',
        category: 'capture_reconciliation',
        evidenceDigest: activeCaptureItem.evidence_digest,
      }),
    });
    assert.equal(idempotentRes.status, 200);
    const idempotentBody = (await idempotentRes.json()) as Json;
    assert.equal(idempotentBody.already_resolved, true);
    assert.equal(idempotentBody.issue_key, activeCaptureItem.issue_key);
    const auditRowsAfterSecond = await withOrgTx(pool, orgA, client =>
      client.query<{ id: string }>(
        `SELECT id FROM fl_audit_log
         WHERE resource_type = 'run' AND resource_id = 'run_old_unresolved_capture' AND action = 'run.reconciliation_resolved'`,
      ),
    );
    assert.equal(auditRowsAfterSecond.rows.length, 1, 'idempotent resolution must not duplicate fl_audit_log rows');

    // 5. Resolved run leaves the active unresolved queue by default
    const afterResolveRes = await app.request('/v1/runs/reconciliation', {
      headers: { authorization: 'Bearer orgA' },
    });
    assert.equal(afterResolveRes.status, 200);
    assert.deepEqual(((await afterResolveRes.json()) as { runs: Json[] }).runs, []);

    // 6. Resolved run remains retrievable with audit evidence via include_resolved=true and GET /v1/runs/:id
    const includeResolvedRes = await app.request('/v1/runs/reconciliation?include_resolved=true', {
      headers: { authorization: 'Bearer orgA' },
    });
    assert.equal(includeResolvedRes.status, 200);
    const includeResolvedBody = (await includeResolvedRes.json()) as { runs: Json[]; include_resolved: boolean };
    assert.equal(includeResolvedBody.include_resolved, true);
    assert.deepEqual(includeResolvedBody.runs.map(run => run.id), ['run_old_unresolved_capture']);
    const resolvedSummary = includeResolvedBody.runs[0]!.reconciliation_summary as Json;
    assert.equal(resolvedSummary.resolved, true);
    assert.equal(resolvedSummary.resolved_at, expectedResolvedAt);
    assert.equal(resolvedSummary.resolved_by, 'op_admin_a');
    assert.equal(resolvedSummary.resolution_note, 'Verified capture in Shopify Admin #55501');
    assert.deepEqual(includeResolvedBody.runs[0]!.reconciliation_resolution, {
      issue_key: activeCaptureItem.issue_key,
      evidence_digest: activeCaptureItem.evidence_digest,
      resolved_at: expectedResolvedAt,
      resolved_by: 'op_admin_a',
      note: 'Verified capture in Shopify Admin #55501',
      step_id: 'capture_payment',
      category: 'capture_reconciliation',
    });

    const singleResolved = (await (await app.request('/v1/runs/run_old_unresolved_capture', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal((singleResolved.reconciliation_summary as Json).resolved, true);
    assert.equal((singleResolved.reconciliation_summary as Json).resolved_by, 'op_admin_a');
    assert.equal(
      (singleResolved.reconciliation_summary as Json).resolution_note,
      'Verified capture in Shopify Admin #55501',
    );
  } finally {
    await close();
  }
});

test('P1-14-01, P1-14-02, P1-14-03, P2-14-01, P2-14-03: per-issue resolution identity, multi-item for_each approvals, historical provenance, cursor pagination, and pre-truncation step provenance on Postgres 18 FORCE RLS', async t => {
  const pools = await openIsolatedPools(t);
  if (!pools) return;
  const { pool, close } = pools;

  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const orgA = `recon_v14_${suffix}`;
  const flowMultiId = `flow_multi_${suffix}`;
  const verMultiId = `ver_multi_${suffix}`;
  const flowHoldId = `flow_hold_${suffix}`;
  const verHoldId = `ver_hold_${suffix}`;
  const internalSecret = 'internal-v14-secret';
  const fixedNowSec = 1_800_100_000;

  const multiIssueDef: Json = {
    schema: 'archway.flows.definition.v1',
    slug: 'commerce-v14-multi',
    title: 'Commerce v14 multi-issue',
    trigger: { id: 'on_order', type: 'webhook', provider: 'shopify' },
    nodes: [
      { id: 'check_total', type: 'branch' },
      { id: 'approve_hold', type: 'approval', ledgerAction: 'shopify.fulfillment_order.hold' },
      { id: 'capture_payment', type: 'connect_tool', tool: 'shopify_capture_payment' },
      { id: 'hold_order', type: 'connect_tool', tool: 'shopify_hold_fulfillment_order' },
      { id: 'fetch_large_order', type: 'connect_tool', tool: 'shopify_get_order' },
    ],
    edges: [
      { from: 'on_order', port: 'out', to: 'check_total' },
      { from: 'check_total', port: 'true', to: 'approve_hold' },
    ],
  };

  // Load the REAL shipped standalone workflow with for_each -> approve_hold
  const realHoldWorkflowDef = JSON.parse(
    readFileSync(
      new URL('../../../examples/standalone/shopify-webhook-high-value-hold-slack.flow.json', import.meta.url),
      'utf8',
    ),
  ) as Json;

  const insertRun = async (
    client: PoolClient,
    runId: string,
    flowId: string,
    versionId: string,
    status: string,
    secondOffset: number,
  ) => {
    const ts = new Date(Date.UTC(2027, 2, 1, 10, 0, secondOffset));
    await client.query(
      `INSERT INTO fl_runs (id, org_id, flow_id, flow_version_id, workflow_id, run_id, status, started_at, finished_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)`,
      [runId, orgA, flowId, versionId, `wf_${runId}`, `temporal_${runId}`, status, ts],
    );
  };

  try {
    await withOrgTx(pool, orgA, async client => {
      await client.query(
        `INSERT INTO fl_flows (id, org_id, slug, title, status)
         VALUES ($1, $2, 'commerce-v14-multi', 'Commerce v14 multi-issue', 'active'),
                ($3, $2, 'shopify-webhook-high-value-hold-slack', 'Shopify High-Value Hold', 'active')`,
        [flowMultiId, orgA, flowHoldId],
      );
      await client.query(
        `INSERT INTO fl_flow_versions (id, org_id, flow_id, version_num, definition_json, content_sha256, published_by)
         VALUES ($1, $2, $3, 1, $4, 'sha_v14_1', 'tester'),
                ($5, $2, $6, 1, $7, 'sha_v14_hold_1', 'tester')`,
        [
          verMultiId,
          orgA,
          flowMultiId,
          JSON.stringify(multiIssueDef),
          verHoldId,
          flowHoldId,
          JSON.stringify(realHoldWorkflowDef),
        ],
      );

      // P1-14-01: Run with BOTH unresolved payment capture AND declined approval
      await insertRun(client, 'run_p1_dual', flowMultiId, verMultiId, 'succeeded', 10);
      await client.query(
        `INSERT INTO fl_run_steps (id, org_id, run_record_id, node_id, attempt, status, ledger_action_id, output_json, started_at, finished_at)
         VALUES ($1, $2, 'run_p1_dual', 'approve_hold', 1, 'succeeded', 'act_dual_1', $3, now(), now()),
                ($4, $2, 'run_p1_dual', 'capture_payment', 1, 'succeeded', NULL, $5, now(), now())`,
        [
          'step_dual_approve',
          orgA,
          JSON.stringify({ decision: 'rejected', actionId: 'act_dual_1' }),
          'step_dual_capture',
          JSON.stringify({
            status: 'reconciliation_required',
            captureId: 'tx_dual_capture_99',
            captured: false,
          }),
        ],
      );

      // P1-14-02: ALL 4 exact counterexamples on real shopify-webhook-high-value-hold-slack.flow.json
      const approvalScenarios: Array<{ id: string; first: string; second: string; sec: number }> = [
        { id: 'run_fo_rej_app', first: 'rejected', second: 'approved', sec: 20 },
        { id: 'run_fo_exp_app', first: 'expired', second: 'approved', sec: 21 },
        { id: 'run_fo_exp_rej', first: 'expired', second: 'rejected', sec: 22 },
        { id: 'run_fo_app_exp', first: 'approved', second: 'expired', sec: 23 },
      ];
      for (const sc of approvalScenarios) {
        await insertRun(client, sc.id, flowHoldId, verHoldId, 'succeeded', sc.sec);
        const ts1 = new Date(Date.UTC(2027, 2, 1, 10, 0, sc.sec));
        const ts2 = new Date(Date.UTC(2027, 2, 1, 10, 0, sc.sec + 1));
        await client.query(
          `INSERT INTO fl_run_steps (id, org_id, run_record_id, node_id, attempt, status, ledger_action_id, output_json, started_at, finished_at)
           VALUES ($1, $2, $3, 'approve_hold', 1, 'succeeded', $4, $5, $6, $6),
                  ($7, $2, $3, 'approve_hold', 2, 'succeeded', $8, $9, $10, $10)`,
          [
            `${sc.id}_s1`,
            orgA,
            sc.id,
            `act_${sc.id}_1`,
            JSON.stringify({ decision: sc.first, actionId: `act_${sc.id}_1` }),
            ts1,
            `${sc.id}_s2`,
            `act_${sc.id}_2`,
            JSON.stringify({ decision: sc.second, actionId: `act_${sc.id}_2` }),
            ts2,
          ],
        );
      }

      // P1-14-03: Historical external attempts (callbacks will populate both)
      await insertRun(client, 'run_hist_live_then_sim', flowMultiId, verMultiId, 'running', 30);
      await insertRun(client, 'run_hist_unattested_then_sim', flowMultiId, verMultiId, 'running', 31);

      // P2-14-03: Ledger-action-only receipt (output_json NULL) AND oversized truncated output (> 256 KiB)
      await insertRun(client, 'run_prov_ledger_only', flowMultiId, verMultiId, 'running', 32);
      await insertRun(client, 'run_prov_truncated_live', flowMultiId, verMultiId, 'running', 33);
    });

    const app = createApp({
      pool,
      authResolver: createStaticTokenAuthResolver({
        orgA: { orgId: orgA, actorId: 'op_v14', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      }),
      ingressResolver: () => null,
      ledgerWebhookResolver: () => null,
      internalAuthSecret: internalSecret,
      nowSec: () => fixedNowSec,
      workflowStarter: {
        async startWorkflow() {
          throw new Error('unused');
        },
        async signalDecision() {
          throw new Error('unused');
        },
      },
    });

    const postCallback = async (path: string, payload: unknown) => {
      const raw = JSON.stringify(payload);
      const res = await app.request(path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-archway-org-id': orgA,
          'x-archway-internal-signature': signInternalRequest('POST', path, raw, internalSecret, fixedNowSec),
        },
        body: raw,
      });
      assert.equal(res.status, 200, `${path} failed: ${await res.clone().text()}`);
      return (await res.json()) as Json;
    };

    // P1-14-03 Counterexample 1: Earlier live success (attempt 1) + later simulated success (attempt 2)
    await postCallback('/internal/runs/run_hist_live_then_sim/steps', {
      org_id: orgA,
      run_id: 'run_hist_live_then_sim',
      node_id: 'hold_order',
      attempt: 1,
      status: 'succeeded',
      simulated: false,
      output_json: { hold_id: 'live_hold_1' },
    });
    await postCallback('/internal/runs/run_hist_live_then_sim/steps', {
      org_id: orgA,
      run_id: 'run_hist_live_then_sim',
      node_id: 'hold_order',
      attempt: 2,
      status: 'succeeded',
      simulated: true,
      output_json: { hold_id: 'sim_hold_2', _meta: { simulated: true } },
      run_status: 'succeeded',
    });

    // P1-14-03 Counterexample 2: Earlier unattested failure (attempt 1) + later simulated success (attempt 2)
    await postCallback('/internal/runs/run_hist_unattested_then_sim/steps', {
      org_id: orgA,
      run_id: 'run_hist_unattested_then_sim',
      node_id: 'hold_order',
      attempt: 1,
      status: 'failed',
      output_json: null,
      error_summary: 'CONNECT_TIMEOUT',
    });
    await postCallback('/internal/runs/run_hist_unattested_then_sim/steps', {
      org_id: orgA,
      run_id: 'run_hist_unattested_then_sim',
      node_id: 'hold_order',
      attempt: 2,
      status: 'succeeded',
      simulated: true,
      output_json: { hold_id: 'sim_hold_retry', _meta: { simulated: true } },
      run_status: 'succeeded',
    });

    // P2-14-03 Counterexample 1: Completed external step with ONLY ledger_action_id receipt (output_json null)
    await postCallback('/internal/runs/run_prov_ledger_only/steps', {
      org_id: orgA,
      run_id: 'run_prov_ledger_only',
      node_id: 'hold_order',
      attempt: 1,
      status: 'succeeded',
      ledger_action_id: 'act_confirmed_live_1',
      output_json: null,
      run_status: 'succeeded',
    });

    // P2-14-03 Counterexample 2: Completed external step with oversized (> 256 KiB) inline output_json
    await postCallback('/internal/runs/run_prov_truncated_live/steps', {
      org_id: orgA,
      run_id: 'run_prov_truncated_live',
      node_id: 'fetch_large_order',
      attempt: 1,
      status: 'succeeded',
      output_json: { order_id: '99001', payload_pad: 'x'.repeat(300_000) },
      run_status: 'succeeded',
    });

    // === Verify P1-14-01: Per-issue resolution preserves unrelated payment capture and reopens on new evidence ===
    const dualBefore = (await (await app.request('/v1/runs/run_p1_dual', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    const dualBeforeSummary = dualBefore.reconciliation_summary as Json;
    assert.equal(dualBeforeSummary.payment_reconciliation_count, 1);
    assert.equal(dualBeforeSummary.declined_approval_count, 1);
    assert.equal(dualBeforeSummary.unresolved_count, 2);
    const dualApprovalItem = (dualBeforeSummary.unresolved_items as Json[]).find(
      item => item.category === 'approval_attention',
    )!;
    const dualCaptureItem = (dualBeforeSummary.unresolved_items as Json[]).find(
      item => item.category === 'capture_reconciliation',
    )!;
    assert.ok(dualApprovalItem);
    assert.ok(dualCaptureItem);

    // Resolve ONLY the declined approval
    const resolveApprovalRes = await app.request('/v1/runs/run_p1_dual/reconciliation/resolve', {
      method: 'POST',
      headers: { authorization: 'Bearer orgA', 'content-type': 'application/json' },
      body: JSON.stringify({
        category: 'approval_attention',
        stepId: dualApprovalItem.step_id,
        evidenceDigest: dualApprovalItem.evidence_digest,
        note: 'Declined approval reviewed',
      }),
    });
    assert.equal(resolveApprovalRes.status, 200);
    assert.equal(((await resolveApprovalRes.json()) as Json).already_resolved, false);

    // Payment capture MUST remain active in GET /v1/runs/reconciliation AND GET /v1/runs
    const reconAfterPartial = (await (await app.request('/v1/runs/reconciliation?flow=commerce-v14-multi', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { runs: Json[] };
    const dualInRecon = reconAfterPartial.runs.find(r => r.id === 'run_p1_dual');
    assert.ok(dualInRecon, 'resolving declined approval must NOT hide unresolved payment capture from /v1/runs/reconciliation');
    const dualAfterPartialSummary = dualInRecon!.reconciliation_summary as Json;
    assert.equal(dualAfterPartialSummary.resolved, false);
    assert.equal(dualAfterPartialSummary.unresolved_count, 1);
    assert.equal(dualAfterPartialSummary.resolved_count, 1);
    assert.equal((dualAfterPartialSummary.unresolved_items as Json[])[0]?.category, 'capture_reconciliation');
    assert.equal((dualAfterPartialSummary.resolved_items as Json[])[0]?.category, 'approval_attention');

    // Resolve the payment capture too -> now run leaves active queue
    const resolveCaptureRes = await app.request('/v1/runs/run_p1_dual/reconciliation/resolve', {
      method: 'POST',
      headers: { authorization: 'Bearer orgA', 'content-type': 'application/json' },
      body: JSON.stringify({
        category: 'capture_reconciliation',
        stepId: dualCaptureItem.step_id,
        evidenceDigest: dualCaptureItem.evidence_digest,
        note: 'Verified capture in Shopify Admin',
      }),
    });
    assert.equal(resolveCaptureRes.status, 200);
    const reconAfterBoth = (await (await app.request('/v1/runs/reconciliation?flow=commerce-v14-multi', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { runs: Json[] };
    assert.equal(
      reconAfterBoth.runs.some(r => r.id === 'run_p1_dual'),
      false,
      'run should leave active queue once EVERY issue on the run is resolved',
    );

    // Direct audit log check: 2 distinct audit entries (1 for approval, 1 for capture)
    const dualAuditRows = await withOrgTx(pool, orgA, client =>
      client.query<{ metadata_json: Json }>(
        `SELECT metadata_json FROM fl_audit_log
         WHERE resource_type = 'run' AND resource_id = 'run_p1_dual' AND action = 'run.reconciliation_resolved'
         ORDER BY created_at ASC`,
      ),
    );
    assert.equal(dualAuditRows.rows.length, 2);

    // Insert NEW unresolved evidence on run_p1_dual (new attempt on capture_payment) -> MUST reopen!
    await withOrgTx(pool, orgA, async client => {
      await client.query(
        `INSERT INTO fl_run_steps (id, org_id, run_record_id, node_id, attempt, status, output_json, started_at, finished_at)
         VALUES ('step_dual_capture_attempt2', $1, 'run_p1_dual', 'capture_payment', 2, 'succeeded', $2, now(), now())`,
        [
          orgA,
          JSON.stringify({
            status: 'reconciliation_required',
            captureId: 'tx_dual_capture_100',
            captured: false,
          }),
        ],
      );
    });
    const reconAfterNewEvidence = (await (await app.request('/v1/runs/reconciliation?flow=commerce-v14-multi', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { runs: Json[] };
    const reopenedDual = reconAfterNewEvidence.runs.find(r => r.id === 'run_p1_dual');
    assert.ok(reopenedDual, 'new unresolved evidence on the same run must automatically reopen attention');
    assert.equal((reopenedDual!.reconciliation_summary as Json).resolved, false);
    assert.equal((reopenedDual!.reconciliation_summary as Json).unresolved_count, 1);

    // === Verify P1-14-02: ALL 4 for_each multi-approval counterexamples on real workflow ===
    const holdReconBody = (await (await app.request('/v1/runs/reconciliation?flow=shopify-webhook-high-value-hold-slack', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { runs: Json[] };
    const holdById = new Map(holdReconBody.runs.map(r => [String(r.id), r]));
    assert.equal(holdById.size, 4, 'all 4 multi-approval counterexample runs must appear in /v1/runs/reconciliation');

    // [rejected, approved] -> declined=1, expired=0
    const sRejApp = holdById.get('run_fo_rej_app')!.reconciliation_summary as Json;
    assert.equal(sRejApp.declined_approval_count, 1);
    assert.equal(sRejApp.expired_approval_count, 0);
    assert.equal(sRejApp.unresolved_count, 1);
    assert.equal((sRejApp.unresolved_items as Json[])[0]?.ledger_action_id, 'act_run_fo_rej_app_1');

    // [expired, approved] -> expired=1, declined=0
    const sExpApp = holdById.get('run_fo_exp_app')!.reconciliation_summary as Json;
    assert.equal(sExpApp.expired_approval_count, 1);
    assert.equal(sExpApp.declined_approval_count, 0);
    assert.equal(sExpApp.unresolved_count, 1);
    assert.equal((sExpApp.unresolved_items as Json[])[0]?.ledger_action_id, 'act_run_fo_exp_app_1');

    // [expired, rejected] -> expired=1, declined=1, TWO distinct unresolved items!
    const sExpRej = holdById.get('run_fo_exp_rej')!.reconciliation_summary as Json;
    assert.equal(sExpRej.expired_approval_count, 1);
    assert.equal(sExpRej.declined_approval_count, 1);
    assert.equal(sExpRej.unresolved_count, 2);
    const expRejItems = sExpRej.unresolved_items as Json[];
    assert.deepEqual(
      expRejItems.map(i => [i.node_id, i.ledger_action_id, i.detail_kind]),
      [
        ['approve_hold', 'act_run_fo_exp_rej_1', 'expired_approval'],
        ['approve_hold', 'act_run_fo_exp_rej_2', 'declined_approval'],
      ],
    );
    // Ambiguous resolution by bare node_id without evidence_digest fails closed with HTTP 409!
    const ambiguousRes = await app.request('/v1/runs/run_fo_exp_rej/reconciliation/resolve', {
      method: 'POST',
      headers: { authorization: 'Bearer orgA', 'content-type': 'application/json' },
      body: JSON.stringify({ category: 'approval_attention', stepId: 'approve_hold' }),
    });
    assert.equal(ambiguousRes.status, 409);

    // [approved, expired] -> expired=1, declined=0
    const sAppExp = holdById.get('run_fo_app_exp')!.reconciliation_summary as Json;
    assert.equal(sAppExp.expired_approval_count, 1);
    assert.equal(sAppExp.declined_approval_count, 0);
    assert.equal(sAppExp.unresolved_count, 1);
    assert.equal((sAppExp.unresolved_items as Json[])[0]?.ledger_action_id, 'act_run_fo_app_exp_2');

    // === Verify P1-14-03: Historical external attempts preserved in provenance ===
    const histLiveSim = (await (await app.request('/v1/runs/run_hist_live_then_sim', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal(histLiveSim.provenance_mode, 'mixed');
    assert.equal((histLiveSim.reconciliation_summary as Json).live_step_count, 1);
    assert.equal((histLiveSim.reconciliation_summary as Json).simulated_step_count, 1);

    const histUnattestedSim = (await (await app.request('/v1/runs/run_hist_unattested_then_sim', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal(histUnattestedSim.provenance_mode, 'unknown');
    assert.equal((histUnattestedSim.reconciliation_summary as Json).unattested_external_step_count, 1);
    assert.equal((histUnattestedSim.reconciliation_summary as Json).simulated_step_count, 1);

    // === Verify P2-14-03: Canonical pre-truncation step provenance across summary & /steps ===
    const ledgerOnlyRun = (await (await app.request('/v1/runs/run_prov_ledger_only', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal(ledgerOnlyRun.provenance_mode, 'fully_live');
    assert.equal((ledgerOnlyRun.reconciliation_summary as Json).live_step_count, 1);
    const ledgerOnlySteps = ((await (await app.request('/v1/runs/run_prov_ledger_only/steps', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { steps: Json[] }).steps;
    assert.equal(ledgerOnlySteps[0]?.provenance, 'live');
    assert.equal(ledgerOnlySteps[0]?.simulated, false);
    assert.equal(
      classifyPersistedStepProvenance({
        status: 'succeeded',
        isInternalOnly: false,
        isSimulated: false,
        hasLiveMarker: false,
        hasNonNullOutputJson: false,
        hasOutputBlobRef: false,
        hasLedgerReceiptId: false,
        hasLedgerActionId: true,
      }),
      'live',
    );

    const truncatedLiveRun = (await (await app.request('/v1/runs/run_prov_truncated_live', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal(truncatedLiveRun.provenance_mode, 'fully_live');
    const truncatedLiveSteps = ((await (await app.request('/v1/runs/run_prov_truncated_live/steps', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { steps: Json[] }).steps;
    assert.equal(truncatedLiveSteps[0]?.output_truncated, true);
    assert.equal(truncatedLiveSteps[0]?.output_json, undefined);
    assert.equal(truncatedLiveSteps[0]?.provenance, 'live');
    assert.equal(truncatedLiveSteps[0]?.simulated, false);

    // === Verify P2-14-01: Stable keyset cursor pagination + financial priority ordering ===
    // Currently there are 7 unresolved runs in orgA:
    //   Financial (priority_rank=0): run_p1_dual (oldest timestamp sec=10!)
    //   Non-financial (priority_rank=1): 4 for_each approval runs + 2 historical provenance runs
    // Let's paginate with limit=2 across ALL unresolved runs of shopify-webhook-high-value-hold-slack + run_p1_dual (5 runs)!
    // First test financial priority ordering across all orgA runs: run_p1_dual MUST come FIRST despite being oldest!
    const financialFirst = (await (await app.request('/v1/runs/reconciliation?limit=2&priority=financial', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { runs: Json[]; has_more: boolean; next_cursor: string | null; priority: string };
    assert.equal(financialFirst.priority, 'financial');
    assert.equal(financialFirst.runs[0]?.id, 'run_p1_dual', 'financial priority must surface payment capture ahead of newer non-financial runs');
    assert.equal(financialFirst.has_more, true);
    assert.ok(financialFirst.next_cursor);

    // Invalid cursor or priority mismatch fails closed with HTTP 400
    assert.equal(
      (await app.request('/v1/runs/reconciliation?cursor=not-valid-base64!!!', {
        headers: { authorization: 'Bearer orgA' },
      })).status,
      400,
    );
    assert.equal(
      (await app.request(`/v1/runs/reconciliation?priority=recent&cursor=${encodeURIComponent(financialFirst.next_cursor!)}`, {
        headers: { authorization: 'Bearer orgA' },
      })).status,
      400,
    );

    // Paginate cleanly over 5 exact runs (4 for_each approval runs + 1 newly inserted 5th run on the same flow) with limit=2 -> 2 + 2 + 1 = 5
    await withOrgTx(pool, orgA, async client => {
      await insertRun(client, 'run_fo_page_5', flowHoldId, verHoldId, 'succeeded', 24);
      await client.query(
        `INSERT INTO fl_run_steps (id, org_id, run_record_id, node_id, attempt, status, ledger_action_id, output_json, started_at, finished_at)
         VALUES ('run_fo_page_5_s1', $1, 'run_fo_page_5', 'approve_hold', 1, 'succeeded', 'act_page_5', $2, now(), now())`,
        [orgA, JSON.stringify({ decision: 'expired', actionId: 'act_page_5' })],
      );
    });

    const collectedIds: string[] = [];
    const hasMoreFlags: boolean[] = [];
    let cursor: string | null = null;
    for (let pageIdx = 0; pageIdx < 10; pageIdx += 1) {
      const url = `/v1/runs/reconciliation?flow=shopify-webhook-high-value-hold-slack&limit=2${
        cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''
      }`;
      const pageRes = await app.request(url, { headers: { authorization: 'Bearer orgA' } });
      assert.equal(pageRes.status, 200);
      const pageBody = (await pageRes.json()) as {
        runs: Json[];
        has_more: boolean;
        scan_truncated: boolean;
        next_cursor: string | null;
      };
      collectedIds.push(...pageBody.runs.map(r => String(r.id)));
      hasMoreFlags.push(pageBody.has_more);
      assert.equal(pageBody.scan_truncated, false);
      cursor = pageBody.next_cursor;
      if (!pageBody.has_more) {
        assert.equal(cursor, null);
        break;
      }
      assert.ok(cursor, 'next_cursor must be present when has_more is true');
    }
    assert.deepEqual(hasMoreFlags, [true, true, false]);
    assert.equal(collectedIds.length, 5);
    assert.equal(new Set(collectedIds).size, 5, 'cursor pagination must return zero duplicate runs');
    assert.deepEqual(
      [...collectedIds].sort(),
      ['run_fo_app_exp', 'run_fo_exp_app', 'run_fo_exp_rej', 'run_fo_page_5', 'run_fo_rej_app'],
    );
  } finally {
    await close();
  }
});

test('Astra v15 P1-14-01 Residuals A & B, P1-15-02, and P2-14-01/P2-15-04: legacy v1 suppression bounds, immutable resolution retries, active financial priority ranking, equal-microsecond cursors, and bounded scan truncation on Postgres 18 FORCE RLS', async t => {
  const opened = await openIsolatedPools(t);
  if (!opened) return;
  const { pool, close } = opened;

  try {
    const orgA = `org_v15_a_${randomUUID().slice(0, 8)}`;
    const fixedNowSec = 1_800_005_000;
    const baseAppDeps = {
      pool,
      authResolver: createStaticTokenAuthResolver({
        orgA: { orgId: orgA, actorId: 'op_admin_v15', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      }),
      ingressResolver: () => null,
      ledgerWebhookResolver: () => null,
      internalAuthSecret: `v15_secret_${randomUUID()}`,
      nowSec: () => fixedNowSec,
      workflowStarter: {
        async startWorkflow() {
          throw new Error('unused');
        },
        async signalDecision() {
          throw new Error('unused');
        },
      },
    };
    const app = createApp(baseAppDeps);

    const holdFlowDef = JSON.parse(
      readFileSync(
        new URL('../../../examples/standalone/shopify-webhook-high-value-hold-slack.flow.json', import.meta.url),
        'utf8',
      ),
    ) as Json;
    const paymentAndApprovalDef = {
      schemaVersion: '1.0',
      slug: 'commerce-v15-recon',
      title: 'Commerce v15 Reconciliation',
      trigger: { id: 'trig', type: 'webhook' },
      nodes: [
        { id: 'approve_hold', type: 'approval', tool: 'shopify.hold_order' },
        { id: 'capture_payment', type: 'connect_tool', tool: 'shopify_capture_order_payment' },
      ],
      edges: [
        { from: 'trig', to: 'approve_hold' },
        { from: 'approve_hold', to: 'capture_payment' },
      ],
    };

    const flowHoldId = `flow_v15_hold_${randomUUID().slice(0, 8)}`;
    const verHoldId = `ver_v15_hold_${randomUUID().slice(0, 8)}`;
    const flowPayId = `flow_v15_pay_${randomUUID().slice(0, 8)}`;
    const verPayId = `ver_v15_pay_${randomUUID().slice(0, 8)}`;
    const flowTieId = `flow_v15_tie_${randomUUID().slice(0, 8)}`;
    const verTieId = `ver_v15_tie_${randomUUID().slice(0, 8)}`;
    const flowTruncId = `flow_v15_trunc_${randomUUID().slice(0, 8)}`;
    const verTruncId = `ver_v15_trunc_${randomUUID().slice(0, 8)}`;

    await withOrgTx(pool, orgA, async client => {
      const pairs = [
        [flowHoldId, verHoldId, 'v15-hold-multi', 'v15 Hold Multi', holdFlowDef],
        [flowPayId, verPayId, 'v15-pay-rank', 'v15 Pay Rank', paymentAndApprovalDef],
        [flowTieId, verTieId, 'v15-tie-micros', 'v15 Tie Micros', paymentAndApprovalDef],
        [flowTruncId, verTruncId, 'v15-bounded-scan', 'v15 Bounded Scan', paymentAndApprovalDef],
      ] as const;
      for (const [fId, vId, slug, title, def] of pairs) {
        await client.query(
          `INSERT INTO fl_flows (id, org_id, slug, title, status) VALUES ($1, $2, $3, $4, 'active')`,
          [fId, orgA, slug, title],
        );
        await client.query(
          `INSERT INTO fl_flow_versions (id, org_id, flow_id, version_num, definition_json, content_sha256, published_by)
           VALUES ($1, $2, $3, 1, $4::jsonb, $5, 'tester')`,
          [vId, orgA, fId, JSON.stringify(def), `sha_${vId}`],
        );
      }
    });

    const insertRunAt = async (
      client: PoolClient,
      id: string,
      flowId: string,
      verId: string,
      status: string,
      startedAtIso: string,
      finishedAtIso: string | null = startedAtIso,
    ) => {
      await client.query(
        `INSERT INTO fl_runs (id, org_id, flow_id, flow_version_id, workflow_id, run_id, status, started_at, finished_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9::timestamptz)`,
        [id, orgA, flowId, verId, `wf_${id}`, `tr_${id}`, status, startedAtIso, finishedAtIso],
      );
    };

    // =========================================================================
    // 1. P1-14-01 Residual A — Legacy v1 acknowledgements MUST NOT suppress new
    //    evidence (tx_2 after tx_1), missing timestamps, or multi-approval runs
    // =========================================================================
    const legacyResolvedAt = '2027-01-15T12:00:00.000000Z';

    // Direct behavioral check: digest-less legacy v1 without step timestamps NEVER suppresses
    const missingTsProbe = summarizeRunReconciliation({
      flow_definition_json: paymentAndApprovalDef,
      reconciliation_resolution_json: {
        category: 'capture_reconciliation',
        step_id: 'capture_payment',
        resolved_at: legacyResolvedAt,
        resolved_by: 'legacy_op',
      },
      step_facts: [
        {
          id: 'step_no_ts',
          node_id: 'capture_payment',
          attempt: 1,
          status: 'succeeded',
          has_output_json: true,
          out_status: 'reconciliation_required',
          out_receipt_id: 'tx_no_ts',
        },
      ],
    });
    assert.equal(missingTsProbe.summary.resolved, false);
    assert.equal(missingTsProbe.summary.unresolved_count, 1);
    assert.equal(missingTsProbe.summary.unresolved_items[0]?.category, 'capture_reconciliation');

    // PG18 check 1A: Legacy v1 on capture_payment (tx_1 at 11:55 <= 12:00) binds ONLY while tx_1 is sole attempt,
    // then new capture attempt tx_2 at 12:05 (> 12:00) MUST stay UNRESOLVED and active!
    await withOrgTx(pool, orgA, async client => {
      await insertRunAt(client, 'run_v15_legacy_cap', flowPayId, verPayId, 'succeeded', '2027-01-15T11:54:00.000000Z', '2027-01-15T11:55:00.000000Z');
      await client.query(
        `INSERT INTO fl_run_steps (id, org_id, run_record_id, node_id, attempt, status, output_json, started_at, finished_at)
         VALUES ('step_v15_tx1', $1, 'run_v15_legacy_cap', 'capture_payment', 1, 'succeeded', $2::jsonb, '2027-01-15T11:54:30.000000Z'::timestamptz, '2027-01-15T11:55:00.000000Z'::timestamptz)`,
        [orgA, JSON.stringify({ status: 'reconciliation_required', captureId: 'tx_1', captured: false })],
      );
      await client.query(
        `INSERT INTO fl_state_kv (org_id, namespace, key, value_json)
         VALUES ($1, '_reconciliation_resolutions', 'run_v15_legacy_cap', $2::jsonb)`,
        [
          orgA,
          JSON.stringify({
            category: 'capture_reconciliation',
            step_id: 'capture_payment',
            resolved_at: legacyResolvedAt,
            resolved_by: 'legacy_op',
            note: 'Legacy v1 ack of tx_1',
          }),
        ],
      );
    });

    // While tx_1 is the sole attempt and finished_at <= legacy.resolved_at, legacy v1 binds cleanly
    const legacyBeforeTx2 = (await (await app.request('/v1/runs/run_v15_legacy_cap', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal((legacyBeforeTx2.reconciliation_summary as Json).resolved, true);
    assert.equal((legacyBeforeTx2.reconciliation_summary as Json).unresolved_count, 0);

    // Now insert new capture attempt tx_2 after legacy.resolved_at -> tx_2 MUST stay UNRESOLVED and active!
    await withOrgTx(pool, orgA, async client => {
      await client.query(
        `INSERT INTO fl_run_steps (id, org_id, run_record_id, node_id, attempt, status, output_json, started_at, finished_at)
         VALUES ('step_v15_tx2', $1, 'run_v15_legacy_cap', 'capture_payment', 2, 'succeeded', $2::jsonb, '2027-01-15T12:04:30.000000Z'::timestamptz, '2027-01-15T12:05:00.000000Z'::timestamptz)`,
        [orgA, JSON.stringify({ status: 'reconciliation_required', captureId: 'tx_2', captured: false })],
      );
    });

    const legacyAfterTx2 = (await (await app.request('/v1/runs/run_v15_legacy_cap', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    const legacyAfterTx2Summary = legacyAfterTx2.reconciliation_summary as Json;
    assert.equal(legacyAfterTx2Summary.resolved, false, 'legacy v1 ack must NEVER suppress newer tx_2 attempt');
    assert.equal(legacyAfterTx2Summary.unresolved_count, 1);
    assert.equal((legacyAfterTx2Summary.unresolved_items as Json[])[0]?.receipt_id, 'tx_2');

    const reconWithTx2 = (await (await app.request('/v1/runs/reconciliation?flow=v15-pay-rank', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { runs: Json[] };
    assert.equal(
      reconWithTx2.runs.some(r => r.id === 'run_v15_legacy_cap'),
      true,
      'run with tx_2 after legacy v1 ack must appear active in /v1/runs/reconciliation',
    );

    // PG18 check 1B: Legacy v1 resolution on approve_hold with 2 independent approval decisions -> NEITHER suppressed!
    await withOrgTx(pool, orgA, async client => {
      await insertRunAt(client, 'run_v15_legacy_multi_app', flowHoldId, verHoldId, 'succeeded', '2027-01-15T11:50:00.000000Z', '2027-01-15T11:52:00.000000Z');
      await client.query(
        `INSERT INTO fl_run_steps (id, org_id, run_record_id, node_id, attempt, status, ledger_action_id, output_json, started_at, finished_at)
         VALUES
           ('step_v15_la_1', $1, 'run_v15_legacy_multi_app', 'approve_hold', 1, 'succeeded', 'act_legacy_1', $2::jsonb, '2027-01-15T11:50:30.000000Z'::timestamptz, '2027-01-15T11:51:00.000000Z'::timestamptz),
           ('step_v15_la_2', $1, 'run_v15_legacy_multi_app', 'approve_hold', 2, 'succeeded', 'act_legacy_2', $3::jsonb, '2027-01-15T11:51:10.000000Z'::timestamptz, '2027-01-15T11:51:30.000000Z'::timestamptz)`,
        [
          orgA,
          JSON.stringify({ decision: 'expired', actionId: 'act_legacy_1' }),
          JSON.stringify({ decision: 'rejected', actionId: 'act_legacy_2' }),
        ],
      );
      await client.query(
        `INSERT INTO fl_state_kv (org_id, namespace, key, value_json)
         VALUES ($1, '_reconciliation_resolutions', 'run_v15_legacy_multi_app', $2::jsonb)`,
        [
          orgA,
          JSON.stringify({
            category: 'approval_attention',
            step_id: 'approve_hold',
            resolved_at: legacyResolvedAt,
            resolved_by: 'legacy_op',
            note: 'Legacy v1 ack on shared approve_hold alias',
          }),
        ],
      );
    });

    const legacyMultiApp = (await (await app.request('/v1/runs/run_v15_legacy_multi_app', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    const legacyMultiAppSummary = legacyMultiApp.reconciliation_summary as Json;
    assert.equal(legacyMultiAppSummary.resolved, false);
    assert.equal(
      legacyMultiAppSummary.unresolved_count,
      2,
      'legacy v1 ack on shared approve_hold must suppress NEITHER of 2 independent approvals',
    );
    assert.equal(legacyMultiAppSummary.resolved_count, 0);

    // =========================================================================
    // 2. P1-14-01 Residual B / P1-15-02 — Immutable issue identity on retries:
    //    Issue A resolved + Issue B unresolved sharing node_id = approve_hold
    // =========================================================================
    const multiAppItems = legacyMultiAppSummary.unresolved_items as Json[];
    const issueA = multiAppItems.find(i => i.ledger_action_id === 'act_legacy_1')!;
    const issueB = multiAppItems.find(i => i.ledger_action_id === 'act_legacy_2')!;
    assert.ok(issueA && issueB);

    // Resolve Issue A explicitly by evidence_digest
    const resolveARes = await app.request('/v1/runs/run_v15_legacy_multi_app/reconciliation/resolve', {
      method: 'POST',
      headers: { authorization: 'Bearer orgA', 'content-type': 'application/json' },
      body: JSON.stringify({
        category: 'approval_attention',
        stepId: 'approve_hold',
        evidenceDigest: issueA.evidence_digest,
        note: 'Resolved Issue A only',
      }),
    });
    assert.equal(resolveARes.status, 200);
    assert.equal(((await resolveARes.json()) as Json).already_resolved, false);

    // Bare retry WITHOUT evidence_digest or issue_key MUST fail closed with HTTP 409 AMBIGUOUS_RECONCILIATION_ISSUE
    // and MUST NOT resolve Issue B!
    const bareRetryRes = await app.request('/v1/runs/run_v15_legacy_multi_app/reconciliation/resolve', {
      method: 'POST',
      headers: { authorization: 'Bearer orgA', 'content-type': 'application/json' },
      body: JSON.stringify({
        category: 'approval_attention',
        stepId: 'approve_hold',
        note: 'Bare retry of Issue A must not hit Issue B',
      }),
    });
    assert.equal(bareRetryRes.status, 409);
    const bareRetryBody = (await bareRetryRes.json()) as Json;
    assert.equal(bareRetryBody.error, 'AMBIGUOUS_RECONCILIATION_ISSUE');
    assert.equal(bareRetryBody.code, 'AMBIGUOUS_RECONCILIATION_ISSUE');

    // Verify Issue B is STILL unresolved!
    const afterBareRetry = (await (await app.request('/v1/runs/run_v15_legacy_multi_app', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    const afterBareRetrySummary = afterBareRetry.reconciliation_summary as Json;
    assert.equal(afterBareRetrySummary.unresolved_count, 1);
    assert.equal((afterBareRetrySummary.unresolved_items as Json[])[0]?.ledger_action_id, 'act_legacy_2');

    // Retry WITH Issue A's evidence_digest -> HTTP 200 already_resolved: true, Issue B STILL unresolved!
    const digestRetryRes = await app.request('/v1/runs/run_v15_legacy_multi_app/reconciliation/resolve', {
      method: 'POST',
      headers: { authorization: 'Bearer orgA', 'content-type': 'application/json' },
      body: JSON.stringify({
        category: 'approval_attention',
        stepId: 'approve_hold',
        evidenceDigest: issueA.evidence_digest,
      }),
    });
    assert.equal(digestRetryRes.status, 200);
    const digestRetryBody = (await digestRetryRes.json()) as Json;
    assert.equal(digestRetryBody.already_resolved, true);
    assert.equal(digestRetryBody.issue_key, issueA.issue_key);

    // Retry WITH Issue A's explicit issue_key alone -> HTTP 200 already_resolved: true, Issue B STILL unresolved!
    const issueKeyRetryRes = await app.request('/v1/runs/run_v15_legacy_multi_app/reconciliation/resolve', {
      method: 'POST',
      headers: { authorization: 'Bearer orgA', 'content-type': 'application/json' },
      body: JSON.stringify({
        issue_key: issueA.issue_key,
      }),
    });
    assert.equal(issueKeyRetryRes.status, 200);
    assert.equal(((await issueKeyRetryRes.json()) as Json).already_resolved, true);

    const afterDigestRetries = (await (await app.request('/v1/runs/run_v15_legacy_multi_app', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal((afterDigestRetries.reconciliation_summary as Json).unresolved_count, 1);
    assert.equal(
      ((afterDigestRetries.reconciliation_summary as Json).unresolved_items as Json[])[0]?.ledger_action_id,
      'act_legacy_2',
    );

    // =========================================================================
    // 3. P2-14-01 / P2-15-04 — Active unresolved financial issues rank strictly
    //    ahead of newer runs with RESOLVED financial history + active approval
    // =========================================================================
    // Clean up run_v15_legacy_cap on flow v15-pay-rank first by resolving tx_2 so v15-pay-rank only has our 3 ranking runs
    const tx2Item = (legacyAfterTx2Summary.unresolved_items as Json[])[0]!;
    const clearLegacyCapRes = await app.request('/v1/runs/run_v15_legacy_cap/reconciliation/resolve', {
      method: 'POST',
      headers: { authorization: 'Bearer orgA', 'content-type': 'application/json' },
      body: JSON.stringify({ issue_key: tx2Item.issue_key }),
    });
    assert.equal(clearLegacyCapRes.status, 200);

    await withOrgTx(pool, orgA, async client => {
      // Newer Run A (T=12:30): payment capture RESOLVED + declined approval ACTIVE
      await insertRunAt(client, 'run_v15_rank_A_resolved_pay', flowPayId, verPayId, 'succeeded', '2027-01-15T12:30:00.000000Z');
      await client.query(
        `INSERT INTO fl_run_steps (id, org_id, run_record_id, node_id, attempt, status, ledger_action_id, output_json, started_at, finished_at)
         VALUES
           ('step_rankA_cap', $1, 'run_v15_rank_A_resolved_pay', 'capture_payment', 1, 'succeeded', NULL, $2::jsonb, '2027-01-15T12:30:01Z'::timestamptz, '2027-01-15T12:30:02Z'::timestamptz),
           ('step_rankA_app', $1, 'run_v15_rank_A_resolved_pay', 'approve_hold', 1, 'succeeded', 'act_rankA', $3::jsonb, '2027-01-15T12:30:03Z'::timestamptz, '2027-01-15T12:30:04Z'::timestamptz)`,
        [
          orgA,
          JSON.stringify({ status: 'reconciliation_required', captureId: 'tx_rankA', captured: false }),
          JSON.stringify({ decision: 'rejected', actionId: 'act_rankA' }),
        ],
      );

      // Middle Run C (T=12:20): pure non-financial declined approval ACTIVE
      await insertRunAt(client, 'run_v15_rank_C_nonfin', flowPayId, verPayId, 'succeeded', '2027-01-15T12:20:00.000000Z');
      await client.query(
        `INSERT INTO fl_run_steps (id, org_id, run_record_id, node_id, attempt, status, ledger_action_id, output_json, started_at, finished_at)
         VALUES ('step_rankC_app', $1, 'run_v15_rank_C_nonfin', 'approve_hold', 1, 'succeeded', 'act_rankC', $2::jsonb, '2027-01-15T12:20:01Z'::timestamptz, '2027-01-15T12:20:02Z'::timestamptz)`,
        [orgA, JSON.stringify({ decision: 'rejected', actionId: 'act_rankC' })],
      );

      // Older Run B (T=12:10): payment capture ACTIVE UNRESOLVED!
      await insertRunAt(client, 'run_v15_rank_B_active_pay', flowPayId, verPayId, 'succeeded', '2027-01-15T12:10:00.000000Z');
      await client.query(
        `INSERT INTO fl_run_steps (id, org_id, run_record_id, node_id, attempt, status, output_json, started_at, finished_at)
         VALUES ('step_rankB_cap', $1, 'run_v15_rank_B_active_pay', 'capture_payment', 1, 'succeeded', $2::jsonb, '2027-01-15T12:10:01Z'::timestamptz, '2027-01-15T12:10:02Z'::timestamptz)`,
        [orgA, JSON.stringify({ status: 'reconciliation_required', captureId: 'tx_rankB', captured: false })],
      );
    });

    // Resolve ONLY the payment capture on Run A (leaving its declined approval active)
    const runABefore = (await (await app.request('/v1/runs/run_v15_rank_A_resolved_pay', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    const runACaptureItem = ((runABefore.reconciliation_summary as Json).unresolved_items as Json[]).find(
      item => item.category === 'capture_reconciliation',
    )!;
    assert.ok(runACaptureItem);
    const resolveRunACap = await app.request('/v1/runs/run_v15_rank_A_resolved_pay/reconciliation/resolve', {
      method: 'POST',
      headers: { authorization: 'Bearer orgA', 'content-type': 'application/json' },
      body: JSON.stringify({
        category: 'capture_reconciliation',
        stepId: 'capture_payment',
        evidenceDigest: runACaptureItem.evidence_digest,
        note: 'Capture verified, approval still pending review',
      }),
    });
    assert.equal(resolveRunACap.status, 200);

    // Full page under priority=financial MUST rank:
    //   1. run_v15_rank_B_active_pay (oldest, ACTIVE unresolved payment capture -> rank 0)
    //   2. run_v15_rank_A_resolved_pay (newest, RESOLVED payment + active approval -> rank 1, T=12:30)
    //   3. run_v15_rank_C_nonfin (middle, active approval -> rank 1, T=12:20)
    const rankedFull = (await (await app.request('/v1/runs/reconciliation?flow=v15-pay-rank&priority=financial&limit=10', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { runs: Json[]; has_more: boolean; next_cursor: string | null };
    assert.deepEqual(
      rankedFull.runs.map(r => r.id),
      ['run_v15_rank_B_active_pay', 'run_v15_rank_A_resolved_pay', 'run_v15_rank_C_nonfin'],
      'older Run B with ACTIVE unresolved payment capture must rank strictly ahead of newer Run A with resolved payment history',
    );
    assert.equal(rankedFull.has_more, false);
    assert.equal(rankedFull.next_cursor, null);

    // Paginate limit=1 across the exact same 3 runs -> preserves exact rank order with zero duplicates/drops
    const pagedRankOrder: string[] = [];
    let rankCursor: string | null = null;
    for (let i = 0; i < 6; i += 1) {
      const res = await app.request(
        `/v1/runs/reconciliation?flow=v15-pay-rank&priority=financial&limit=1${
          rankCursor ? `&cursor=${encodeURIComponent(rankCursor)}` : ''
        }`,
        { headers: { authorization: 'Bearer orgA' } },
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as { runs: Json[]; has_more: boolean; scan_truncated: boolean; next_cursor: string | null };
      assert.equal(body.scan_truncated, false);
      pagedRankOrder.push(...body.runs.map(r => String(r.id)));
      rankCursor = body.next_cursor;
      if (!body.has_more) break;
      assert.ok(rankCursor);
    }
    assert.deepEqual(pagedRankOrder, [
      'run_v15_rank_B_active_pay',
      'run_v15_rank_A_resolved_pay',
      'run_v15_rank_C_nonfin',
    ]);

    // =========================================================================
    // 4. Equal-microsecond timestamp cursor traversal -> zero duplicates / gaps
    // =========================================================================
    const sharedMicrosTs = '2027-01-15T14:00:00.123456Z';
    const tieRunIds = ['run_tie_01', 'run_tie_02', 'run_tie_03', 'run_tie_04', 'run_tie_05'];
    await withOrgTx(pool, orgA, async client => {
      for (const id of tieRunIds) {
        await insertRunAt(client, id, flowTieId, verTieId, 'failed', sharedMicrosTs, sharedMicrosTs);
        await client.query(
          `UPDATE fl_runs SET error_summary = 'TIE_FAILURE' WHERE id = $1`,
          [id],
        );
      }
    });

    const tieCollected: string[] = [];
    let tieCursor: string | null = null;
    for (let page = 0; page < 10; page += 1) {
      const res = await app.request(
        `/v1/runs/reconciliation?flow=v15-tie-micros&priority=financial&limit=2${
          tieCursor ? `&cursor=${encodeURIComponent(tieCursor)}` : ''
        }`,
        { headers: { authorization: 'Bearer orgA' } },
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as { runs: Json[]; has_more: boolean; scan_truncated: boolean; next_cursor: string | null };
      assert.equal(body.scan_truncated, false);
      tieCollected.push(...body.runs.map(r => String(r.id)));
      tieCursor = body.next_cursor;
      if (!body.has_more) {
        assert.equal(tieCursor, null);
        break;
      }
      assert.ok(tieCursor);
    }
    assert.deepEqual(
      tieCollected,
      ['run_tie_05', 'run_tie_04', 'run_tie_03', 'run_tie_02', 'run_tie_01'],
      'equal-microsecond timestamps must traverse deterministically by id DESC with zero duplicates or gaps',
    );

    // =========================================================================
    // 5. Bounded incomplete scan test -> scan_truncated: true, has_more: true,
    //    valid next_cursor, and continuation reaches older unresolved runs!
    // =========================================================================
    await withOrgTx(pool, orgA, async client => {
      for (let i = 1; i <= 10; i += 1) {
        const id = `run_trunc_${String(i).padStart(2, '0')}`;
        const ts = `2027-01-15T15:00:${String(i).padStart(2, '0')}.000000Z`;
        await insertRunAt(client, id, flowTruncId, verTruncId, 'failed', ts, ts);
        await client.query(`UPDATE fl_runs SET error_summary = 'TRUNC_ERR' WHERE id = $1`, [id]);
      }
    });

    // Resolve the newest 8 runs (03..10), leaving ONLY the oldest 2 runs (01, 02) unresolved
    for (let i = 3; i <= 10; i += 1) {
      const id = `run_trunc_${String(i).padStart(2, '0')}`;
      const r = await app.request(`/v1/runs/${id}/reconciliation/resolve`, {
        method: 'POST',
        headers: { authorization: 'Bearer orgA', 'content-type': 'application/json' },
        body: JSON.stringify({ category: 'failed_run', stepId: '__run__' }),
      });
      assert.equal(r.status, 200);
    }

    // Bounded scan app: batchSize=3, maxBatches=2 -> scans 6 resolved runs and stops with scan_truncated=true!
    const boundedApp = createApp({
      ...baseAppDeps,
      reconciliationScanBatchSize: 3,
      reconciliationScanMaxBatches: 2,
    });

    const page1Res = await boundedApp.request('/v1/runs/reconciliation?flow=v15-bounded-scan&priority=financial&limit=5', {
      headers: { authorization: 'Bearer orgA' },
    });
    assert.equal(page1Res.status, 200);
    const page1 = (await page1Res.json()) as {
      runs: Json[];
      has_more: boolean;
      scan_truncated: boolean;
      next_cursor: string | null;
    };
    assert.equal(page1.runs.length, 0);
    assert.equal(page1.scan_truncated, true, 'exhausted scan batch budget must report scan_truncated: true');
    assert.equal(page1.has_more, true, 'truncated scan must report has_more: true');
    assert.ok(
      typeof page1.next_cursor === 'string' && page1.next_cursor.length > 0,
      'truncated scan must emit a valid non-empty next_cursor',
    );

    // Resuming from next_cursor finishes the scan and returns the 2 remaining unresolved runs!
    const page2Res = await boundedApp.request(
      `/v1/runs/reconciliation?flow=v15-bounded-scan&priority=financial&limit=5&cursor=${encodeURIComponent(page1.next_cursor!)}`,
      { headers: { authorization: 'Bearer orgA' } },
    );
    assert.equal(page2Res.status, 200);
    const page2 = (await page2Res.json()) as {
      runs: Json[];
      has_more: boolean;
      scan_truncated: boolean;
      next_cursor: string | null;
    };
    assert.deepEqual(
      page2.runs.map(r => r.id),
      ['run_trunc_02', 'run_trunc_01'],
    );
    assert.equal(page2.scan_truncated, false);
    assert.equal(page2.has_more, false);
    assert.equal(page2.next_cursor, null);

    // =========================================================================
    // 6. P2-16-02 — Preserve PostgreSQL microsecond precision on run-level
    //    legacy v1 timestamps in BOTH read (describeRuns) and resolve paths
    // =========================================================================
    await withOrgTx(pool, orgA, async client => {
      await insertRunAt(
        client,
        'run_v16_micros_unresolved',
        flowPayId,
        verPayId,
        'succeeded',
        '2027-01-01T12:00:00.000000Z',
        '2027-01-01T12:00:00.123600Z',
      );
      await client.query(
        `UPDATE fl_runs SET error_summary = 'reconciliation_required: capture unconfirmed' WHERE id = 'run_v16_micros_unresolved'`,
      );
      await client.query(
        `INSERT INTO fl_state_kv (org_id, namespace, key, value_json)
         VALUES ($1, '_reconciliation_resolutions', 'run_v16_micros_unresolved', $2::jsonb)`,
        [
          orgA,
          JSON.stringify({
            category: 'capture_reconciliation',
            step_id: '__run__',
            resolved_at: '2027-01-01T12:00:00.123000Z',
            resolved_by: 'legacy_micros_op',
            note: 'Legacy v1 ack 600 microseconds earlier',
          }),
        ],
      );

      // Companion boundary check: exact equal microsecond timestamp IS safely bound
      await insertRunAt(
        client,
        'run_v16_micros_exact_bound',
        flowPayId,
        verPayId,
        'succeeded',
        '2027-01-01T12:00:00.000000Z',
        '2027-01-01T12:00:00.123000Z',
      );
      await client.query(
        `UPDATE fl_runs SET error_summary = 'reconciliation_required: capture unconfirmed' WHERE id = 'run_v16_micros_exact_bound'`,
      );
      await client.query(
        `INSERT INTO fl_state_kv (org_id, namespace, key, value_json)
         VALUES ($1, '_reconciliation_resolutions', 'run_v16_micros_exact_bound', $2::jsonb)`,
        [
          orgA,
          JSON.stringify({
            category: 'capture_reconciliation',
            step_id: '__run__',
            resolved_at: '2027-01-01T12:00:00.123000Z',
            resolved_by: 'legacy_micros_op',
            note: 'Legacy v1 ack at exact completion microsecond',
          }),
        ],
      );
    });

    const microsRead = (await (await app.request('/v1/runs/run_v16_micros_unresolved', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    const microsSummary = microsRead.reconciliation_summary as Json;
    assert.equal(
      microsSummary.resolved,
      false,
      'run-level capture at .123600Z must NOT be suppressed by legacy v1 ack at .123000Z',
    );
    assert.equal(microsSummary.unresolved_count, 1);
    assert.equal((microsSummary.unresolved_items as Json[])[0]?.category, 'capture_reconciliation');

    const microsRecon = (await (await app.request('/v1/runs/reconciliation?flow=v15-pay-rank', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { runs: Json[] };
    assert.equal(
      microsRecon.runs.some(r => r.id === 'run_v16_micros_unresolved'),
      true,
      '600us-newer run-level capture must remain active in /v1/runs/reconciliation',
    );
    assert.equal(
      microsRecon.runs.some(r => r.id === 'run_v16_micros_exact_bound'),
      false,
      'exact-microsecond bound legacy ack should remain resolved',
    );

    // Resolve path MUST also see the 600us gap (already_resolved: false, NOT suppressed by legacy ack)
    const microsResolveRes = await app.request('/v1/runs/run_v16_micros_unresolved/reconciliation/resolve', {
      method: 'POST',
      headers: { authorization: 'Bearer orgA', 'content-type': 'application/json' },
      body: JSON.stringify({
        category: 'capture_reconciliation',
        stepId: '__run__',
        note: 'Explicit v2 resolution after 600us gap',
      }),
    });
    assert.equal(microsResolveRes.status, 200);
    const microsResolveBody = (await microsResolveRes.json()) as Json;
    assert.equal(
      microsResolveBody.already_resolved,
      false,
      'resolve endpoint must preserve microsecond precision and not treat .123600Z as already resolved by .123000Z ack',
    );

    // =========================================================================
    // 7. P2-16-03 — Preserve safely bound legacy v1 acknowledgements when
    //    migrating to v2 map on sibling issue resolution (and NEVER promote
    //    ambiguous or out-of-window legacy acknowledgements)
    // =========================================================================
    await withOrgTx(pool, orgA, async client => {
      // Safely bound Capture A + unresolved Failed-Run Issue B
      await insertRunAt(
        client,
        'run_v16_legacy_migrate',
        flowPayId,
        verPayId,
        'failed',
        '2027-01-01T11:54:00.000000Z',
        '2027-01-01T11:56:00.000000Z',
      );
      await client.query(
        `UPDATE fl_runs SET error_summary = 'DOWNSTREAM_ERROR' WHERE id = 'run_v16_legacy_migrate'`,
      );
      await client.query(
        `INSERT INTO fl_run_steps (id, org_id, run_record_id, node_id, attempt, status, output_json, started_at, finished_at)
         VALUES ('step_v16_mig_cap', $1, 'run_v16_legacy_migrate', 'capture_payment', 1, 'succeeded', $2::jsonb, '2027-01-01T11:54:30.000000Z'::timestamptz, '2027-01-01T11:55:00.000000Z'::timestamptz)`,
        [orgA, JSON.stringify({ status: 'reconciliation_required', captureId: 'tx_mig_A', captured: false })],
      );
      await client.query(
        `INSERT INTO fl_state_kv (org_id, namespace, key, value_json)
         VALUES ($1, '_reconciliation_resolutions', 'run_v16_legacy_migrate', $2::jsonb)`,
        [
          orgA,
          JSON.stringify({
            category: 'capture_reconciliation',
            step_id: 'capture_payment',
            resolved_at: '2027-01-01T12:00:00.000000Z',
            resolved_by: 'legacy_finance_op',
            note: 'Verified Capture A in Shopify Admin (v1)',
          }),
        ],
      );

      // Out-of-window Capture A (finished AFTER legacy ack) + unresolved Failed-Run Issue B
      await insertRunAt(
        client,
        'run_v16_legacy_oow_no_promote',
        flowPayId,
        verPayId,
        'failed',
        '2027-01-01T12:04:00.000000Z',
        '2027-01-01T12:06:00.000000Z',
      );
      await client.query(
        `UPDATE fl_runs SET error_summary = 'DOWNSTREAM_OOW_ERROR' WHERE id = 'run_v16_legacy_oow_no_promote'`,
      );
      await client.query(
        `INSERT INTO fl_run_steps (id, org_id, run_record_id, node_id, attempt, status, output_json, started_at, finished_at)
         VALUES ('step_v16_oow_cap', $1, 'run_v16_legacy_oow_no_promote', 'capture_payment', 1, 'succeeded', $2::jsonb, '2027-01-01T12:04:30.000000Z'::timestamptz, '2027-01-01T12:05:00.000000Z'::timestamptz)`,
        [orgA, JSON.stringify({ status: 'reconciliation_required', captureId: 'tx_oow_A', captured: false })],
      );
      await client.query(
        `INSERT INTO fl_state_kv (org_id, namespace, key, value_json)
         VALUES ($1, '_reconciliation_resolutions', 'run_v16_legacy_oow_no_promote', $2::jsonb)`,
        [
          orgA,
          JSON.stringify({
            category: 'capture_reconciliation',
            step_id: 'capture_payment',
            resolved_at: '2027-01-01T12:00:00.000000Z',
            resolved_by: 'legacy_finance_op',
            note: 'Out-of-window v1 ack must never be promoted',
          }),
        ],
      );
    });

    // Before resolving B: Capture A is resolved, Failed-Run Issue B is unresolved
    const migBefore = (await (await app.request('/v1/runs/run_v16_legacy_migrate', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    const migBeforeSummary = migBefore.reconciliation_summary as Json;
    assert.equal(migBeforeSummary.resolved_count, 1);
    assert.equal(migBeforeSummary.unresolved_count, 1);
    const migCaptureA = (migBeforeSummary.resolved_items as Json[])[0]!;
    const migFailedB = (migBeforeSummary.unresolved_items as Json[])[0]!;
    assert.equal(migCaptureA.category, 'capture_reconciliation');
    assert.equal(migFailedB.category, 'failed_run');

    // Retry Capture A by issue_key -> idempotent already_resolved: true
    const retryCaptureA = await app.request('/v1/runs/run_v16_legacy_migrate/reconciliation/resolve', {
      method: 'POST',
      headers: { authorization: 'Bearer orgA', 'content-type': 'application/json' },
      body: JSON.stringify({ issue_key: migCaptureA.issue_key }),
    });
    assert.equal(retryCaptureA.status, 200);
    assert.equal(((await retryCaptureA.json()) as Json).already_resolved, true);

    // Resolve sibling Failed-Run Issue B -> writes v2 map, MUST preserve Capture A!
    const resolveFailedB = await app.request('/v1/runs/run_v16_legacy_migrate/reconciliation/resolve', {
      method: 'POST',
      headers: { authorization: 'Bearer orgA', 'content-type': 'application/json' },
      body: JSON.stringify({
        issue_key: migFailedB.issue_key,
        note: 'Resolved failed run issue B',
      }),
    });
    assert.equal(resolveFailedB.status, 200);
    assert.equal(((await resolveFailedB.json()) as Json).already_resolved, false);

    // Reload via GET /v1/runs AND GET /v1/runs/reconciliation -> BOTH Capture A (original metadata!) and Issue B stay resolved!
    const runsListAfterMig = (await (await app.request('/v1/runs?flow=v15-pay-rank', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { runs: Json[] };
    const migFromRuns = runsListAfterMig.runs.find(r => r.id === 'run_v16_legacy_migrate')!;
    assert.ok(migFromRuns);
    const migFromRunsSummary = migFromRuns.reconciliation_summary as Json;
    assert.equal(migFromRunsSummary.resolved, true, 'Capture A must stay resolved after resolving sibling Issue B');
    assert.equal(migFromRunsSummary.unresolved_count, 0);
    assert.equal(migFromRunsSummary.resolved_count, 2);
    const preservedCaptureA = (migFromRunsSummary.resolved_items as Json[]).find(
      item => item.issue_key === migCaptureA.issue_key,
    )!;
    assert.ok(preservedCaptureA, 'Capture A must be present in resolved_items');
    assert.deepEqual(preservedCaptureA.resolution, {
      resolved_at: '2027-01-01T12:00:00.000000Z',
      resolved_by: 'legacy_finance_op',
      note: 'Verified Capture A in Shopify Admin (v1)',
    });

    const reconDefaultAfterMig = (await (await app.request('/v1/runs/reconciliation?flow=v15-pay-rank', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { runs: Json[] };
    assert.equal(
      reconDefaultAfterMig.runs.some(r => r.id === 'run_v16_legacy_migrate'),
      false,
      'fully resolved run after legacy-to-v2 migration must not reappear as unresolved',
    );

    const reconAllAfterMig = (await (await app.request('/v1/runs/reconciliation?flow=v15-pay-rank&include_resolved=true', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { runs: Json[] };
    const migFromRecon = reconAllAfterMig.runs.find(r => r.id === 'run_v16_legacy_migrate')!;
    assert.ok(migFromRecon);
    assert.equal((migFromRecon.reconciliation_summary as Json).resolved_count, 2);
    assert.equal((migFromRecon.reconciliation_summary as Json).unresolved_count, 0);

    // Negative check: resolving failed_run on run_v16_legacy_oow_no_promote MUST NEVER promote the out-of-window capture!
    const resolveOowFailed = await app.request('/v1/runs/run_v16_legacy_oow_no_promote/reconciliation/resolve', {
      method: 'POST',
      headers: { authorization: 'Bearer orgA', 'content-type': 'application/json' },
      body: JSON.stringify({
        category: 'failed_run',
        stepId: '__run__',
        note: 'Resolved failed run only',
      }),
    });
    assert.equal(resolveOowFailed.status, 200);
    const oowAfter = (await (await app.request('/v1/runs/run_v16_legacy_oow_no_promote', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    const oowAfterSummary = oowAfter.reconciliation_summary as Json;
    assert.equal(oowAfterSummary.resolved, false);
    assert.equal(oowAfterSummary.unresolved_count, 1);
    assert.equal((oowAfterSummary.unresolved_items as Json[])[0]?.category, 'capture_reconciliation');
  } finally {
    await close();
  }
});

test('P1-13: loop and subflow child provenance safety across /internal/runs/:id/steps, /v1/runs, /v1/runs/:id/steps, and /v1/runs/reconciliation on Postgres 18 FORCE RLS', async t => {
  const pools = await openIsolatedPools(t);
  if (!pools) return;
  const { pool, close } = pools;

  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const orgA = `p113_a_${suffix}`;
  const flowLoopId = `flow_p113_loop_${suffix}`;
  const verLoopId = `ver_p113_loop_${suffix}`;
  const flowSubId = `flow_p113_sub_${suffix}`;
  const verSubId = `ver_p113_sub_${suffix}`;
  const internalSecret = 'test-internal-secret-p113';
  const fixedNowSec = Math.floor(Date.UTC(2027, 3, 1, 10, 5, 0) / 1000);

  const loopDef: Json = {
    schema: 'archway.flows.definition.v1',
    slug: 'p113-loop-writes',
    title: 'P1-13 Loop Writes',
    trigger: { id: 'on_order', type: 'webhook', provider: 'shopify' },
    nodes: [
      { id: 'lookup', type: 'query', tool: 'shopify_get_order' },
      {
        id: 'sync_each',
        type: 'for_each',
        items: { $expr: 'steps.lookup.output.items' },
        body: {
          nodes: [
            { id: 'post_erp', type: 'http_request', method: 'POST', url: 'https://erp.example.test/sync' },
          ],
        },
      },
    ],
    edges: [
      { from: 'on_order', port: 'out', to: 'lookup' },
      { from: 'lookup', port: 'out', to: 'sync_each' },
    ],
  };

  const subflowDef: Json = {
    schema: 'archway.flows.definition.v1',
    slug: 'p113-subflow-writes',
    title: 'P1-13 Subflow Writes',
    trigger: { id: 'on_order', type: 'webhook', provider: 'shopify' },
    nodes: [
      { id: 'lookup', type: 'query', tool: 'shopify_get_order' },
      { id: 'invoke_writer', type: 'subflow', flowSlug: 'external-writer', flowVersionId: 'ver_ext_1' },
    ],
    edges: [
      { from: 'on_order', port: 'out', to: 'lookup' },
      { from: 'lookup', port: 'out', to: 'invoke_writer' },
    ],
  };

  try {
    await withOrgTx(pool, orgA, async client => {
      await client.query(
        `INSERT INTO fl_flows (id, org_id, slug, title, status)
         VALUES ($1, $2, 'p113-loop-writes', 'P1-13 Loop Writes', 'active'),
                ($3, $2, 'p113-subflow-writes', 'P1-13 Subflow Writes', 'active')`,
        [flowLoopId, orgA, flowSubId],
      );
      await client.query(
        `INSERT INTO fl_flow_versions (id, org_id, flow_id, version_num, definition_json, content_sha256, published_by)
         VALUES ($1, $2, $3, 1, $4, 'sha_p113_loop', 'tester'),
                ($5, $2, $6, 1, $7, 'sha_p113_sub', 'tester')`,
        [verLoopId, orgA, flowLoopId, JSON.stringify(loopDef), verSubId, flowSubId, JSON.stringify(subflowDef)],
      );

      for (const [runId, fId, vId, sec] of [
        ['run_p113_legacy_loop', flowLoopId, verLoopId, 10],
        ['run_p113_sim_loop', flowLoopId, verLoopId, 11],
        ['run_p113_live_loop', flowLoopId, verLoopId, 12],
        ['run_p113_mixed_loop', flowLoopId, verLoopId, 13],
        ['run_p113_subflow', flowSubId, verSubId, 14],
      ] as const) {
        const ts = new Date(Date.UTC(2027, 3, 1, 10, 0, sec));
        await client.query(
          `INSERT INTO fl_runs (id, org_id, flow_id, flow_version_id, workflow_id, run_id, status, started_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'running', $7)`,
          [runId, orgA, fId, vId, `wf_${runId}`, `temporal_${runId}`, ts],
        );
      }
    });

    const app = createApp({
      pool,
      authResolver: createStaticTokenAuthResolver({
        orgA: { orgId: orgA, actorId: 'op_p113', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      }),
      ingressResolver: () => null,
      ledgerWebhookResolver: () => null,
      internalAuthSecret: internalSecret,
      nowSec: () => fixedNowSec,
      workflowStarter: {
        async startWorkflow() {
          throw new Error('unused');
        },
        async signalDecision() {
          throw new Error('unused');
        },
      },
    });

    const postStep = async (runId: string, body: Json) => {
      const path = `/internal/runs/${runId}/steps`;
      const raw = JSON.stringify({ org_id: orgA, run_id: runId, ...body });
      const res = await app.request(path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-archway-org-id': orgA,
          'x-archway-internal-signature': signInternalRequest('POST', path, raw, internalSecret, fixedNowSec),
        },
        body: raw,
      });
      assert.equal(res.status, 200, `POST ${path} failed: ${await res.clone().text()}`);
      return (await res.json()) as Json;
    };

    // 1. Legacy run: simulated top-level query + for_each without child_provenance -> MUST be unknown/unattested!
    await postStep('run_p113_legacy_loop', {
      node_id: 'lookup',
      status: 'succeeded',
      run_status: 'running',
      simulated: true,
      output_json: { items: [{ id: 'a' }], _meta: { simulated: true } },
    });
    await postStep('run_p113_legacy_loop', {
      node_id: 'sync_each',
      status: 'succeeded',
      run_status: 'succeeded',
      output_json: [{ synced: true }],
    });

    const legacyRun = (await (await app.request('/v1/runs/run_p113_legacy_loop', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal(legacyRun.provenance_mode, 'unknown');
    assert.equal((legacyRun.reconciliation_summary as Json).unattested_external_step_count, 1);
    const legacySteps = ((await (await app.request('/v1/runs/run_p113_legacy_loop/steps', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { steps: Json[] }).steps;
    const legacyLoopStep = legacySteps.find(s => s.node_id === 'sync_each')!;
    assert.equal(legacyLoopStep.provenance, 'unattested');
    assert.deepEqual(legacyLoopStep.output_json, [{ synced: true }]);

    // 2. Patched run: all-simulated child_provenance -> fully_simulated + untouched array output
    await postStep('run_p113_sim_loop', {
      node_id: 'lookup',
      status: 'succeeded',
      run_status: 'running',
      simulated: true,
      output_json: { items: [{ id: 'a' }, { id: 'b' }], _meta: { simulated: true } },
    });
    await postStep('run_p113_sim_loop', {
      node_id: 'sync_each',
      status: 'succeeded',
      run_status: 'succeeded',
      output_json: [{ synced: true, _meta: { simulated: true } }, { synced: true, _meta: { simulated: true } }],
      child_provenance: { simulated_count: 2, live_count: 0, unattested_count: 0 },
    });
    const simRun = (await (await app.request('/v1/runs/run_p113_sim_loop', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal(simRun.provenance_mode, 'fully_simulated');
    assert.equal((simRun.reconciliation_summary as Json).simulated_step_count, 2);
    assert.equal((simRun.reconciliation_summary as Json).live_step_count, 0);
    assert.equal((simRun.reconciliation_summary as Json).unattested_external_step_count, 0);
    const simSteps = ((await (await app.request('/v1/runs/run_p113_sim_loop/steps', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { steps: Json[] }).steps;
    const simLoopStep = simSteps.find(s => s.node_id === 'sync_each')!;
    assert.equal(simLoopStep.provenance, 'simulated');
    assert.equal(simLoopStep.simulated, true);
    assert.equal(Array.isArray(simLoopStep.output_json), true);

    // 3. Patched run: live child_provenance with simulated lookup -> mixed
    await postStep('run_p113_live_loop', {
      node_id: 'lookup',
      status: 'succeeded',
      run_status: 'running',
      simulated: true,
      output_json: { items: [{ id: 'a' }], _meta: { simulated: true } },
    });
    await postStep('run_p113_live_loop', {
      node_id: 'sync_each',
      status: 'succeeded',
      run_status: 'succeeded',
      output_json: [{ synced: true, id: 'erp_99' }],
      child_provenance: { simulated_count: 0, live_count: 1, unattested_count: 0 },
    });
    const liveRun = (await (await app.request('/v1/runs/run_p113_live_loop', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal(liveRun.provenance_mode, 'mixed');
    assert.equal((liveRun.reconciliation_summary as Json).live_step_count, 1);
    assert.equal((liveRun.reconciliation_summary as Json).simulated_step_count, 1);
    const liveSteps = ((await (await app.request('/v1/runs/run_p113_live_loop/steps', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { steps: Json[] }).steps;
    assert.equal(liveSteps.find(s => s.node_id === 'sync_each')!.provenance, 'live');

    // 4. Patched run: mixed child_provenance inside loop alone -> mixed + discovered in /v1/runs/reconciliation
    await postStep('run_p113_mixed_loop', {
      node_id: 'sync_each',
      status: 'succeeded',
      run_status: 'succeeded',
      output_json: [{ synced: true, _meta: { simulated: true } }, { synced: true, id: 'erp_100' }],
      child_provenance: { simulated_count: 1, live_count: 1, unattested_count: 0 },
    });
    const mixedRun = (await (await app.request('/v1/runs/run_p113_mixed_loop', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal(mixedRun.provenance_mode, 'mixed');
    assert.equal(mixedRun.has_simulated_steps, true);

    // 5. External subflow without child_provenance -> unknown/unattested
    await postStep('run_p113_subflow', {
      node_id: 'lookup',
      status: 'succeeded',
      run_status: 'running',
      simulated: true,
      output_json: { _meta: { simulated: true } },
    });
    await postStep('run_p113_subflow', {
      node_id: 'invoke_writer',
      status: 'succeeded',
      run_status: 'succeeded',
      output_json: { status: 'succeeded', output: { ok: true } },
    });
    const subRun = (await (await app.request('/v1/runs/run_p113_subflow', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal(subRun.provenance_mode, 'unknown');
    assert.equal((subRun.reconciliation_summary as Json).unattested_external_step_count, 1);
    const subSteps = ((await (await app.request('/v1/runs/run_p113_subflow/steps', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { steps: Json[] }).steps;
    assert.equal(subSteps.find(s => s.node_id === 'invoke_writer')!.provenance, 'unattested');

    // Discovery endpoint surfaces legacy unknown loop, live-in-loop mixed run, and mixed-in-loop run (excludes fully_simulated)
    const reconRes = (await (await app.request('/v1/runs/reconciliation?flow=p113-loop-writes', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { runs: Json[] };
    const reconIds = new Set(reconRes.runs.map(r => String(r.id)));
    assert.equal(reconIds.has('run_p113_legacy_loop'), true);
    assert.equal(reconIds.has('run_p113_live_loop'), true);
    assert.equal(reconIds.has('run_p113_mixed_loop'), true);
    assert.equal(reconIds.has('run_p113_sim_loop'), false);
  } finally {
    await close();
  }
});

test('V20-P1-04 + V20-P1-05 + V20-P1-03: SSE/REST loop parity, unattested composite discovery, and spoof rejection on Postgres 18', async t => {
  const pools = await openIsolatedPools(t);
  if (!pools) return;
  const { pool, close } = pools;

  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const orgA = `v20_a_${suffix}`;
  const flowLoopId = `flow_v20_loop_${suffix}`;
  const verLoopId = `ver_v20_loop_${suffix}`;
  const flowSubId = `flow_v20_sub_${suffix}`;
  const verSubId = `ver_v20_sub_${suffix}`;
  const internalSecret = 'test-internal-secret-v20';
  const fixedNowSec = Math.floor(Date.UTC(2027, 4, 1, 10, 0, 0) / 1000);

  const loopDef: Json = {
    schema: 'archway.flows.definition.v1',
    slug: 'v20-loop-parity',
    title: 'V20 Loop Parity',
    trigger: { id: 'on_order', type: 'webhook', provider: 'shopify' },
    nodes: [
      {
        id: 'sync_each',
        type: 'for_each',
        items: { $expr: 'trigger.payload.items' },
        body: {
          nodes: [
            { id: 'post_erp', type: 'http_request', method: 'POST', url: 'https://erp.example.test/sync' },
          ],
        },
      },
    ],
    edges: [{ from: 'on_order', port: 'out', to: 'sync_each' }],
  };

  const subDef: Json = {
    schema: 'archway.flows.definition.v1',
    slug: 'v20-subflow-spoof',
    title: 'V20 Subflow Spoof Guard',
    trigger: { id: 'on_order', type: 'webhook', provider: 'shopify' },
    nodes: [
      {
        id: 'invoke_child',
        type: 'subflow',
        definition: {
          nodes: [
            { id: 'child_write', type: 'http_request', method: 'POST', url: 'https://erp.example.test/write' },
            { id: 'shape', type: 'transform' },
          ],
        },
      },
    ],
    edges: [{ from: 'on_order', port: 'out', to: 'invoke_child' }],
  };

  const parseSseEvents = (rawText: string): Array<{ event: string; data: unknown }> => {
    const out: Array<{ event: string; data: unknown }> = [];
    for (const block of rawText.split(/\r?\n\r?\n/)) {
      let event = 'message';
      const dataLines: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (!line || line.startsWith(':')) continue;
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
      if (dataLines.length > 0) {
        out.push({ event, data: JSON.parse(dataLines.join('\n')) });
      }
    }
    return out;
  };

  try {
    await withOrgTx(pool, orgA, async client => {
      await client.query(
        `INSERT INTO fl_flows (id, org_id, slug, title, status)
         VALUES ($1, $2, 'v20-loop-parity', 'V20 Loop Parity', 'active'),
                ($3, $2, 'v20-subflow-spoof', 'V20 Subflow Spoof Guard', 'active')`,
        [flowLoopId, orgA, flowSubId],
      );
      await client.query(
        `INSERT INTO fl_flow_versions (id, org_id, flow_id, version_num, definition_json, content_sha256, published_by)
         VALUES ($1, $2, $3, 1, $4, 'sha_v20_loop', 'tester'),
                ($5, $2, $6, 1, $7, 'sha_v20_sub', 'tester')`,
        [verLoopId, orgA, flowLoopId, JSON.stringify(loopDef), verSubId, flowSubId, JSON.stringify(subDef)],
      );

      const runs: Array<[string, string, string, string, number]> = [
        ['run_v20_sim', flowLoopId, verLoopId, 'succeeded', 10],
        ['run_v20_unattested', flowLoopId, verLoopId, 'succeeded', 11],
        ['run_v20_mixed', flowLoopId, verLoopId, 'succeeded', 12],
        ['run_v20_live_stream', flowLoopId, verLoopId, 'running', 13],
        ['run_v20_spoof_sub', flowSubId, verSubId, 'succeeded', 14],
      ];
      for (const [id, fid, vid, status, sec] of runs) {
        const ts = new Date(Date.UTC(2027, 4, 1, 10, 0, sec));
        await client.query(
          `INSERT INTO fl_runs (id, org_id, flow_id, flow_version_id, workflow_id, run_id, status, started_at, finished_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [id, orgA, fid, vid, `wf_${id}`, `temporal_${id}`, status, ts, status === 'running' ? null : ts],
        );
      }
    });

    const app = createApp({
      pool,
      authResolver: createStaticTokenAuthResolver({
        orgA: { orgId: orgA, actorId: 'op_v20', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      }),
      ingressResolver: () => null,
      ledgerWebhookResolver: () => null,
      internalAuthSecret: internalSecret,
      nowSec: () => fixedNowSec,
      ssePollIntervalMs: 25,
      sseMaxDurationMs: 5000,
      workflowStarter: {
        async startWorkflow() {
          throw new Error('unused');
        },
        async signalDecision() {
          throw new Error('unused');
        },
      },
    });

    const postStep = async (runId: string, body: Json) => {
      const path = `/internal/runs/${runId}/steps`;
      const raw = JSON.stringify({ org_id: orgA, run_id: runId, ...body });
      const res = await app.request(path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-archway-org-id': orgA,
          'x-archway-internal-signature': signInternalRequest('POST', path, raw, internalSecret, fixedNowSec),
        },
        body: raw,
      });
      assert.equal(res.status, 200, `POST ${path} failed: ${await res.clone().text()}`);
      return (await res.json()) as Json;
    };

    // Seed terminal runs: simulated-children, unattested-children (ONLY trigger + for_each, NO simulated sibling, NO failed step!), and mixed-children.
    await postStep('run_v20_sim', {
      node_id: 'on_order',
      status: 'succeeded',
      run_status: 'running',
      output_json: { items: [1, 2] },
    });
    await postStep('run_v20_sim', {
      node_id: 'sync_each',
      status: 'succeeded',
      run_status: 'succeeded',
      output_json: [{ ok: true }, { ok: true }],
      child_provenance: { simulated_count: 2, live_count: 0, unattested_count: 0 },
    });

    await postStep('run_v20_unattested', {
      node_id: 'on_order',
      status: 'succeeded',
      run_status: 'running',
      output_json: { items: [1] },
    });
    await postStep('run_v20_unattested', {
      node_id: 'sync_each',
      status: 'succeeded',
      run_status: 'succeeded',
      output_json: [{ ok: true }],
      // NO child_provenance sidecar!
    });

    await postStep('run_v20_mixed', {
      node_id: 'on_order',
      status: 'succeeded',
      run_status: 'running',
      output_json: { items: [1, 2] },
    });
    await postStep('run_v20_mixed', {
      node_id: 'sync_each',
      status: 'succeeded',
      run_status: 'succeeded',
      output_json: [{ ok: true }, { ok: true }],
      child_provenance: { simulated_count: 1, live_count: 1, unattested_count: 0 },
    });

    // V20-P1-03 + V20-P1-05: completed subflow with NO sidecar whose business output tries to spoof childProvenance.
    await postStep('run_v20_spoof_sub', {
      node_id: 'on_order',
      status: 'succeeded',
      run_status: 'running',
      output_json: { id: 'ord_1' },
    });
    await postStep('run_v20_spoof_sub', {
      node_id: 'invoke_child',
      status: 'succeeded',
      run_status: 'succeeded',
      output_json: { childProvenance: { simulatedCount: 1, liveCount: 0, unattestedCount: 0 } },
    });

    // V20-P1-04: Assert REST /steps and SSE snapshot produce IDENTICAL provenance & child_provenance across all 3 loop runs!
    for (const [runId, expectedProv, expectedSim, expectedChildProv] of [
      ['run_v20_sim', 'simulated', true, { simulated_count: 2, live_count: 0, unattested_count: 0 }],
      ['run_v20_unattested', 'unattested', undefined, undefined],
      ['run_v20_mixed', 'live', false, { simulated_count: 1, live_count: 1, unattested_count: 0 }],
    ] as const) {
      const restBody = (await (await app.request(`/v1/runs/${runId}/steps`, {
        headers: { authorization: 'Bearer orgA' },
      })).json()) as { steps: Json[] };
      const sseRes = await app.request(`/v1/runs/${runId}/stream`, {
        headers: { authorization: 'Bearer orgA' },
      });
      assert.equal(sseRes.status, 200);
      const sseEvents = parseSseEvents(await sseRes.text());
      const snapshot = sseEvents.find(ev => ev.event === 'snapshot')?.data as { steps: Json[] };
      assert.ok(snapshot, `missing SSE snapshot for ${runId}`);

      const restLoop = restBody.steps.find(s => s.node_id === 'sync_each')!;
      const sseLoop = snapshot.steps.find(s => s.node_id === 'sync_each')!;
      assert.equal(restLoop.provenance, expectedProv, `REST provenance for ${runId}`);
      assert.equal(sseLoop.provenance, expectedProv, `SSE provenance for ${runId}`);
      assert.equal(restLoop.simulated, expectedSim, `REST simulated for ${runId}`);
      assert.equal(sseLoop.simulated, expectedSim, `SSE simulated for ${runId}`);
      assert.deepEqual(restLoop.child_provenance, expectedChildProv, `REST child_provenance for ${runId}`);
      assert.deepEqual(sseLoop.child_provenance, expectedChildProv, `SSE child_provenance for ${runId}`);
    }

    // V20-P1-04 (live incremental SSE update): stream opens while running, then loop completes with simulated-only provenance!
    await postStep('run_v20_live_stream', {
      node_id: 'on_order',
      status: 'succeeded',
      run_status: 'running',
      output_json: { items: [1, 2] },
    });
    const liveSseRes = await app.request('/v1/runs/run_v20_live_stream/stream', {
      headers: { authorization: 'Bearer orgA' },
    });
    assert.equal(liveSseRes.status, 200);
    const liveTextPromise = liveSseRes.text();
    await new Promise(resolve => setTimeout(resolve, 60));
    await postStep('run_v20_live_stream', {
      node_id: 'sync_each',
      status: 'succeeded',
      run_status: 'succeeded',
      output_json: [{ ok: true }, { ok: true }],
      child_provenance: { simulated_count: 1, live_count: 1, unattested_count: 0 },
    });
    const liveEvents = parseSseEvents(await liveTextPromise);
    const liveStepEvents = liveEvents
      .filter(ev => ev.event === 'step')
      .map(ev => ev.data as Json)
      .filter(s => s.node_id === 'sync_each');
    assert.ok(liveStepEvents.length >= 1, 'SSE must emit incremental step update for sync_each');
    const incrementalLoop = liveStepEvents.at(-1)!;
    const restLiveSteps = ((await (await app.request('/v1/runs/run_v20_live_stream/steps', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { steps: Json[] }).steps;
    const restLiveLoop = restLiveSteps.find(s => s.node_id === 'sync_each')!;
    assert.equal(incrementalLoop.provenance, restLiveLoop.provenance);
    assert.equal(incrementalLoop.simulated, restLiveLoop.simulated);
    assert.deepEqual(incrementalLoop.child_provenance, restLiveLoop.child_provenance);
    assert.deepEqual(incrementalLoop.child_provenance, { simulated_count: 1, live_count: 1, unattested_count: 0 });

    // V20-P1-05: Reconciliation discovery MUST surface the successful unattested loop run (NO simulated sibling, NO failed step)
    // AND the spoofed-output subflow run with `unknown_provenance_run`!
    const reconAll = (await (await app.request('/v1/runs/reconciliation', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { runs: Json[] };
    const reconById = new Map(reconAll.runs.map(r => [String(r.id), r]));

    const discoveredUnattested = reconById.get('run_v20_unattested');
    assert.ok(discoveredUnattested, 'reconciliation discovery must include successful unattested for_each run');
    assert.equal(discoveredUnattested!.provenance_mode, 'unknown');
    assert.equal(
      ((discoveredUnattested!.reconciliation_summary as Json).unresolved_items as Json[]).some(
        i => i.category === 'unknown_provenance_run' && i.node_id === 'sync_each',
      ),
      true,
    );

    const discoveredSpoof = reconById.get('run_v20_spoof_sub');
    assert.ok(discoveredSpoof, 'reconciliation discovery must include unattested subflow even with spoofed childProvenance output');
    assert.equal(discoveredSpoof!.provenance_mode, 'unknown');
    assert.equal(
      ((discoveredSpoof!.reconciliation_summary as Json).unresolved_items as Json[]).some(
        i => i.category === 'unknown_provenance_run' && i.node_id === 'invoke_child',
      ),
      true,
    );
    assert.equal(reconById.has('run_v20_sim'), false, 'fully simulated loop must remain excluded from attention queue');
  } finally {
    await close();
  }
});

test('V20-P1-10: poll cursor API endpoints enforce unified 4096 UTF-8 byte limit (including multibyte UTF-8)', async t => {
  const pools = await openIsolatedPools(t);
  if (!pools) return;
  const { pool, close } = pools;

  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const orgA = `v20_poll_${suffix}`;
  const flowId = `flow_v20_poll_${suffix}`;
  const verId = `ver_v20_poll_${suffix}`;
  const subId = `sub_v20_poll_${suffix}`;
  const internalSecret = 'test-internal-secret-v20-poll';
  const fixedNowSec = Math.floor(Date.UTC(2027, 4, 2, 10, 0, 0) / 1000);

  const pollDef: Json = {
    schema: 'archway.flows.definition.v1',
    slug: 'v20-poll-cursor',
    title: 'V20 Poll Cursor Contract',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: {
      id: 'poll_orders',
      type: 'poll',
      intervalSec: 60,
      itemsPath: 'items',
      dedupeKeyPath: 'id',
      cursorPath: 'nextCursor',
      source: {
        kind: 'http_request',
        method: 'GET',
        url: 'https://api.example.test/orders',
        cursorQueryParam: 'cursor',
      },
    },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'poll_orders', port: 'out', to: 'done' }],
  };

  try {
    await withOrgTx(pool, orgA, async client => {
      await client.query(
        `INSERT INTO fl_flows (id, org_id, slug, title, status, active_version_id)
         VALUES ($1, $2, 'v20-poll-cursor', 'V20 Poll Cursor Contract', 'active', NULL)`,
        [flowId, orgA],
      );
      await client.query(
        `INSERT INTO fl_flow_versions (id, org_id, flow_id, version_num, definition_json, content_sha256, published_by)
         VALUES ($1, $2, $3, 1, $4, 'sha_v20_poll', 'tester')`,
        [verId, orgA, flowId, JSON.stringify(pollDef)],
      );
      await client.query(
        `UPDATE fl_flows SET active_version_id = $1 WHERE id = $2`,
        [verId, flowId],
      );
      await client.query(
        `INSERT INTO fl_trigger_subscriptions (id, org_id, flow_id, flow_version_id, trigger_kind, enabled)
         VALUES ($1, $2, $3, $4, 'poll', TRUE)`,
        [subId, orgA, flowId, verId],
      );
    });

    const app = createApp({
      pool,
      authResolver: createStaticTokenAuthResolver({
        orgA: { orgId: orgA, actorId: 'op_poll', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      }),
      ingressResolver: () => null,
      ledgerWebhookResolver: () => null,
      internalAuthSecret: internalSecret,
      nowSec: () => fixedNowSec,
      workflowStarter: {
        async startWorkflow() {
          return { workflowId: 'wf_poll', runId: 'run_poll' };
        },
        async signalDecision() {
          throw new Error('unused');
        },
      },
    });

    const postPublicPoll = (payload: Json) =>
      app.request('/v1/triggers/poll/v20-poll-cursor', {
        method: 'POST',
        headers: { authorization: 'Bearer orgA', 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });

    const postInternalPoll = (payload: Json) => {
      const path = `/internal/triggers/poll/${orgA}/v20-poll-cursor`;
      const raw = JSON.stringify(payload);
      return app.request(path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-archway-org-id': orgA,
          'x-archway-internal-signature': signInternalOrgRequest('POST', path, raw, internalSecret, orgA, fixedNowSec),
        },
        body: raw,
      });
    };

    const ascii513 = 'a'.repeat(513);
    const ascii4096 = 'b'.repeat(4096);
    const ascii4097 = 'c'.repeat(4097);
    const utf8Exact4096 = 'é'.repeat(2048); // 2048 JS chars, 4096 UTF-8 bytes
    const utf8Over4098 = 'é'.repeat(2049);  // 2049 JS chars (< 4096!), 4098 UTF-8 bytes
    const emojiOver4100 = '🚀'.repeat(1025); // 2050 JS UTF-16 code units (< 4096!), 4100 UTF-8 bytes

    assert.equal(Buffer.byteLength(utf8Exact4096, 'utf8'), 4096);
    assert.equal(Buffer.byteLength(utf8Over4098, 'utf8'), 4098);
    assert.ok(utf8Over4098.length < 4096);
    assert.equal(Buffer.byteLength(emojiOver4100, 'utf8'), 4100);
    assert.ok(emojiOver4100.length < 4096);

    // 1. Public endpoint cursorOverride + nextCursor
    let res = await postPublicPoll({ cursorOverride: ascii513 });
    assert.equal(res.status, 202, '513-byte ASCII cursorOverride must be accepted');
    let body = (await res.json()) as Json;
    assert.equal(body.cursor, ascii513);
    let rev = Number(body.revision);

    res = await postPublicPoll({ cursorOverride: ascii4096 });
    assert.equal(res.status, 202, '4096-byte ASCII cursorOverride must be accepted');
    body = (await res.json()) as Json;
    assert.equal(body.cursor, ascii4096);
    rev = Number(body.revision);

    res = await postPublicPoll({ cursorOverride: ascii4097 });
    assert.equal(res.status, 400, '4097-byte ASCII cursorOverride must be rejected');

    res = await postPublicPoll({ cursorOverride: utf8Exact4096 });
    assert.equal(res.status, 202, '4096-byte multibyte UTF-8 cursorOverride must be accepted');
    body = (await res.json()) as Json;
    assert.equal(body.cursor, utf8Exact4096);
    rev = Number(body.revision);

    res = await postPublicPoll({ cursorOverride: utf8Over4098 });
    assert.equal(res.status, 400, '4098-byte multibyte UTF-8 cursorOverride (<4096 chars) must be rejected');

    res = await postPublicPoll({ cursorOverride: emojiOver4100 });
    assert.equal(res.status, 400, '4100-byte emoji UTF-8 cursorOverride (<4096 code units) must be rejected');

    // 2. Internal worker poll batch admission endpoint
    res = await postInternalPoll({ flowId, flowVersionId: verId, expectedRevision: rev, items: [], nextCursor: ascii513 });
    assert.equal(res.status, 202, '513-byte ASCII internal nextCursor must be accepted');
    rev = Number(((await res.json()) as Json).revision);

    res = await postInternalPoll({ flowId, flowVersionId: verId, expectedRevision: rev, items: [], nextCursor: ascii4096 });
    assert.equal(res.status, 202, '4096-byte ASCII internal nextCursor must be accepted');
    rev = Number(((await res.json()) as Json).revision);

    res = await postInternalPoll({ flowId, flowVersionId: verId, expectedRevision: rev, items: [], nextCursor: ascii4097 });
    assert.equal(res.status, 400, '4097-byte ASCII internal nextCursor must be rejected');

    res = await postInternalPoll({ flowId, flowVersionId: verId, expectedRevision: rev, items: [], nextCursor: utf8Exact4096 });
    assert.equal(res.status, 202, '4096-byte multibyte UTF-8 internal nextCursor must be accepted');
    rev = Number(((await res.json()) as Json).revision);

    res = await postInternalPoll({ flowId, flowVersionId: verId, expectedRevision: rev, items: [], nextCursor: utf8Over4098 });
    assert.equal(res.status, 400, '4098-byte multibyte UTF-8 internal nextCursor must be rejected');

    res = await postInternalPoll({ flowId, flowVersionId: verId, expectedRevision: rev, items: [], nextCursor: emojiOver4100 });
    assert.equal(res.status, 400, '4100-byte emoji UTF-8 internal nextCursor must be rejected');
  } finally {
    await close();
  }
});


test('V21-P1-04 + V21-P1-05 + V21-P2-01 + V21-P2-02: authoritative direct-step provenance, REST/SSE NULL-output receipt parity, empty for_each, and MCP mixed-child simulation evidence on Postgres 18 FORCE RLS', async t => {
  const pools = await openIsolatedPools(t);
  if (!pools) return;
  const { pool, close } = pools;

  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const orgA = `v21_org_${suffix}`;
  const flowId = `flow_v21_${suffix}`;
  const verId = `ver_v21_${suffix}`;
  const internalSecret = 'v21-provenance-secret';
  const NOW = 1_760_000_000;

  const definition = {
    schema: 'archway.flows.definition.v1',
    slug: 'v21-provenance-e2e',
    title: 'V21 Provenance E2E',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'on_order', type: 'manual' },
    nodes: [
      { id: 'write_ext', type: 'http_request', method: 'POST', url: 'https://api.example.test/write' },
      {
        id: 'sync_each',
        type: 'for_each',
        items: { $expr: 'trigger.items' },
        body: [
          { id: 'child_write', type: 'http_request', method: 'POST', url: 'https://erp.example.test/sync' },
        ],
      },
    ],
    edges: [
      { from: 'on_order', port: 'out', to: 'write_ext' },
      { from: 'write_ext', port: 'out', to: 'sync_each' },
    ],
  };

  const app = createApp({
    pool,
    authResolver: createStaticTokenAuthResolver({
      orgA: {
        orgId: orgA,
        actorId: 'ops_v21',
        orgRole: 'admin',
        scopes: ['flows:read', 'flows:write', 'flows:admin'],
      },
    }),
    ingressResolver: () => null,
    internalAuthSecret: internalSecret,
    ssePollIntervalMs: 25,
    sseHeartbeatMs: 500,
    sseMaxDurationMs: 5000,
    nowSec: () => NOW,
    workflowStarter: {
      async startWorkflow() {
        throw new Error('unused');
      },
    },
  });

  const postStep = async (runId: string, payload: Json) => {
    const path = `/internal/runs/${runId}/steps`;
    const raw = JSON.stringify({ org_id: orgA, run_id: runId, ...payload });
    const res = await app.request(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-archway-org-id': orgA,
        'x-archway-internal-signature': signInternalRequest('POST', path, raw, internalSecret, NOW),
      },
      body: raw,
    });
    assert.equal(res.status, 200, `${path} failed: ${await res.clone().text()}`);
    return (await res.json()) as Json;
  };

  const parseSseEvents = (rawText: string): Array<{ event: string; data: Json }> => {
    const events: Array<{ event: string; data: Json }> = [];
    for (const block of rawText.split(/\r?\n\r?\n/)) {
      let ev = '';
      let dataLine = '';
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('event:')) ev = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLine = line.slice(5).trim();
      }
      if (ev && dataLine) events.push({ event: ev, data: JSON.parse(dataLine) as Json });
    }
    return events;
  };

  const callMcpGetRun = async (runId: string, includeSteps: boolean): Promise<Json> => {
    const res = await app.request('/v1/mcp/agent', {
      method: 'POST',
      headers: {
        authorization: 'Bearer orgA',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'archway_flows_get_run',
          arguments: { runId, includeSteps },
        },
      }),
    });
    assert.equal(res.status, 200, `MCP get_run failed: ${await res.clone().text()}`);
    const body = (await res.json()) as { result?: { isError?: boolean; structuredContent?: Json } };
    assert.equal(body.result?.isError, false, `MCP tool returned error: ${JSON.stringify(body)}`);
    return body.result!.structuredContent!;
  };

  const runIds = [
    'run_v21_rcpt_spoof',
    'run_v21_live_attested_spoof',
    'run_v21_legacy_unattested_spoof',
    'run_v21_worker_sim',
    'run_v21_null_rcpt_terminal',
    'run_v21_null_rcpt_stream',
    'run_v21_empty_loop',
    'run_v21_mcp_mixed_loop',
  ];

  try {
    await withOrgTx(pool, orgA, async client => {
      await client.query(
        `INSERT INTO fl_flows (id, org_id, slug, title, status) VALUES ($1, $2, $3, $4, 'active')`,
        [flowId, orgA, 'v21-provenance-e2e', 'V21 Provenance E2E'],
      );
      await client.query(
        `INSERT INTO fl_flow_versions (id, org_id, flow_id, version_num, definition_json, content_sha256, published_by)
         VALUES ($1, $2, $3, 1, $4::jsonb, $5, 'ops_v21')`,
        [verId, orgA, flowId, JSON.stringify(definition), 'v'.repeat(64)],
      );
      for (let i = 0; i < runIds.length; i += 1) {
        const id = runIds[i]!;
        await client.query(
          `INSERT INTO fl_runs (id, org_id, flow_id, flow_version_id, workflow_id, run_id, status, started_at, finished_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'running', now() - ($7::int * interval '1 second'), NULL)`,
          [id, orgA, flowId, verId, `wf_${id}`, `tr_${id}`, 20 - i],
        );
      }
    });

    // Guard check: internal KV endpoint MUST block direct tampering with `_live_steps` namespace (403).
    const tamperLivePath = `/internal/state/${orgA}/_live_steps/run_v21_rcpt_spoof`;
    const tamperLiveRaw = JSON.stringify({ value: { step_ids: { write_ext: true } } });
    const tamperLiveRes = await app.request(tamperLivePath, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'x-archway-org-id': orgA,
        'x-archway-internal-signature': signInternalRequest('PUT', tamperLivePath, tamperLiveRaw, internalSecret, NOW),
      },
      body: tamperLiveRaw,
    });
    assert.equal(tamperLiveRes.status, 403, '_live_steps KV namespace must reject external writes');

    // === V21-P1-04 #1: Direct external step WITH ledger receipt AND spoofed business output ===
    const spoofedBusinessOutput = {
      simulated: true,
      shadow: true,
      dryRun: true,
      runtimeMode: 'demo',
    };
    const rcptCallback = await postStep('run_v21_rcpt_spoof', {
      node_id: 'write_ext',
      status: 'succeeded',
      run_status: 'succeeded',
      ledger_action_id: 'act_v21_rcpt_1',
      ledger_receipt_id: 'rcpt_v21_live_1',
      output_json: spoofedBusinessOutput,
    });
    assert.equal(rcptCallback.provenance, 'live');
    assert.equal(rcptCallback.simulated, false);

    const rcptRun = (await (await app.request('/v1/runs/run_v21_rcpt_spoof', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal(rcptRun.provenance_mode, 'fully_live');
    assert.equal(rcptRun.has_simulated_steps, false);
    assert.equal((rcptRun.reconciliation_summary as Json).live_step_count, 1);
    assert.equal((rcptRun.reconciliation_summary as Json).simulated_step_count, 0);

    const rcptSteps = ((await (await app.request('/v1/runs/run_v21_rcpt_spoof/steps', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { steps: Json[] }).steps;
    assert.equal(rcptSteps[0]?.provenance, 'live');
    assert.equal(rcptSteps[0]?.simulated, false);

    const rcptSseEvents = parseSseEvents(
      await (await app.request('/v1/runs/run_v21_rcpt_spoof/stream', {
        headers: { authorization: 'Bearer orgA' },
      })).text(),
    );
    const rcptSseSnap = rcptSseEvents.find(ev => ev.event === 'snapshot')!.data;
    assert.equal((rcptSseSnap.run as Json).has_simulated_steps, false);
    assert.equal(((rcptSseSnap.steps as Json[])[0])?.provenance, 'live');
    assert.equal(((rcptSseSnap.steps as Json[])[0])?.simulated, false);

    for (const includeSteps of [true, false]) {
      const mcpRcpt = await callMcpGetRun('run_v21_rcpt_spoof', includeSteps);
      assert.equal((mcpRcpt.run as Json).has_simulated_steps, false, `MCP includeSteps=${includeSteps}`);
    }

    // === V21-P1-04 #2a: Direct external step with worker `live_attested: true` AND spoofed business output ===
    const liveAttestedCb = await postStep('run_v21_live_attested_spoof', {
      node_id: 'write_ext',
      status: 'succeeded',
      run_status: 'succeeded',
      live_attested: true,
      output_json: { simulated: true, runtimeMode: 'demo' },
    });
    assert.equal(liveAttestedCb.provenance, 'live');
    assert.equal(liveAttestedCb.simulated, false);

    const liveAttestedRun = (await (await app.request('/v1/runs/run_v21_live_attested_spoof', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal(liveAttestedRun.provenance_mode, 'fully_live');
    assert.equal(liveAttestedRun.has_simulated_steps, false);

    // === V21-P1-04 #2b: Legacy unattested step WITHOUT `_simulated_steps` / `_live_steps` / receipt ===
    await postStep('run_v21_legacy_unattested_spoof', {
      node_id: 'write_ext',
      status: 'succeeded',
      run_status: 'succeeded',
      output_json: { simulated: true, runtimeMode: 'demo' },
    });
    const legacySpoofRun = (await (await app.request('/v1/runs/run_v21_legacy_unattested_spoof', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal(legacySpoofRun.provenance_mode, 'unknown', 'unattested spoofed business output must NEVER claim fully_simulated');
    assert.equal(legacySpoofRun.has_simulated_steps, false);
    assert.equal((legacySpoofRun.reconciliation_summary as Json).simulated_step_count, 0);
    assert.equal((legacySpoofRun.reconciliation_summary as Json).unattested_external_step_count, 1);

    const legacySpoofSteps = ((await (await app.request('/v1/runs/run_v21_legacy_unattested_spoof/steps', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { steps: Json[] }).steps;
    assert.equal(legacySpoofSteps[0]?.provenance, 'unattested');
    assert.equal(legacySpoofSteps[0]?.simulated, undefined);

    // === V21-P1-04 #3: Worker-attested `simulated: true` without ledger receipt -> fully_simulated ===
    await postStep('run_v21_worker_sim', {
      node_id: 'write_ext',
      status: 'succeeded',
      run_status: 'succeeded',
      simulated: true,
      output_json: { ok: true },
    });
    const workerSimRun = (await (await app.request('/v1/runs/run_v21_worker_sim', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal(workerSimRun.provenance_mode, 'fully_simulated');
    assert.equal(workerSimRun.has_simulated_steps, true);
    assert.equal((workerSimRun.reconciliation_summary as Json).simulated_step_count, 1);

    // === V21-P1-05: Receipt-backed succeeded step with NULL `output_json` -> REST and SSE agree identically ('live') ===
    await postStep('run_v21_null_rcpt_terminal', {
      node_id: 'write_ext',
      status: 'succeeded',
      run_status: 'succeeded',
      ledger_action_id: 'act_v21_null_1',
      ledger_receipt_id: 'rcpt_v21_null_1',
      output_json: null,
    });
    const restNullSteps = ((await (await app.request('/v1/runs/run_v21_null_rcpt_terminal/steps', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { steps: Json[] }).steps;
    const restNullStep = restNullSteps.find(s => s.node_id === 'write_ext')!;
    assert.equal(restNullStep.provenance, 'live');
    assert.equal(restNullStep.simulated, false);
    assert.equal(restNullStep.output_json, null);

    const sseNullEvents = parseSseEvents(
      await (await app.request('/v1/runs/run_v21_null_rcpt_terminal/stream', {
        headers: { authorization: 'Bearer orgA' },
      })).text(),
    );
    const sseNullSnapSteps = (sseNullEvents.find(ev => ev.event === 'snapshot')!.data as { steps: Json[] }).steps;
    const sseNullStep = sseNullSnapSteps.find(s => s.node_id === 'write_ext')!;
    assert.equal(sseNullStep.provenance, 'live', 'SSE snapshot must match REST provenance for NULL-output receipt-backed step');
    assert.equal(sseNullStep.simulated, false);
    assert.equal(sseNullStep.output_cleared, undefined, 'NULL output_json must not emit false output_cleared');
    assert.equal(sseNullStep.output_json, null);

    // V21-P1-05 live incremental SSE update parity: open stream while running, then post NULL-output receipt-backed step!
    await postStep('run_v21_null_rcpt_stream', {
      node_id: 'on_order',
      status: 'succeeded',
      run_status: 'running',
      output_json: { items: [] },
    });
    const nullLiveSseRes = await app.request('/v1/runs/run_v21_null_rcpt_stream/stream', {
      headers: { authorization: 'Bearer orgA' },
    });
    assert.equal(nullLiveSseRes.status, 200);
    const nullLiveTextPromise = nullLiveSseRes.text();
    await new Promise(resolve => setTimeout(resolve, 60));
    await postStep('run_v21_null_rcpt_stream', {
      node_id: 'write_ext',
      status: 'succeeded',
      run_status: 'succeeded',
      ledger_action_id: 'act_v21_null_stream',
      ledger_receipt_id: 'rcpt_v21_null_stream',
      output_json: null,
    });
    const nullLiveEvents = parseSseEvents(await nullLiveTextPromise);
    const incNullStep = nullLiveEvents
      .filter(ev => ev.event === 'step')
      .map(ev => ev.data)
      .find(s => s.node_id === 'write_ext')!;
    assert.ok(incNullStep, 'SSE must emit incremental step event for write_ext');
    assert.equal(incNullStep.provenance, 'live');
    assert.equal(incNullStep.simulated, false);
    assert.equal(incNullStep.output_cleared, undefined);

    // === V21-P2-01: Empty external-capable `for_each` with zero-count child_provenance -> provenance_mode 'none', attention false ===
    await postStep('run_v21_empty_loop', {
      node_id: 'on_order',
      status: 'succeeded',
      run_status: 'running',
      output_json: { items: [] },
    });
    await postStep('run_v21_empty_loop', {
      node_id: 'sync_each',
      status: 'succeeded',
      run_status: 'succeeded',
      output_json: [],
      child_provenance: { simulated_count: 0, live_count: 0, unattested_count: 0 },
    });
    const emptyLoopRun = (await (await app.request('/v1/runs/run_v21_empty_loop', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal(emptyLoopRun.provenance_mode, 'none');
    assert.equal(emptyLoopRun.has_simulated_steps, false);
    assert.equal((emptyLoopRun.reconciliation_summary as Json).unattested_external_step_count, 0);
    assert.equal((emptyLoopRun.reconciliation_summary as Json).unresolved_count, 0);
    assert.equal(runHasReconciliationAttention(emptyLoopRun), false);

    const reconQueue = (await (await app.request('/v1/runs/reconciliation', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { runs: Json[] };
    assert.equal(
      reconQueue.runs.some(r => r.id === 'run_v21_empty_loop'),
      false,
      'empty for_each with {0,0,0} child_provenance must NOT generate false unknown_provenance_run alerts',
    );

    // === V21-P2-02: MCP run summary reports `has_simulated_steps === true` for mixed-child loop (matching REST & SSE) ===
    await postStep('run_v21_mcp_mixed_loop', {
      node_id: 'sync_each',
      status: 'succeeded',
      run_status: 'succeeded',
      output_json: [{ ok: true }, { ok: true }],
      child_provenance: { simulated_count: 1, live_count: 1, unattested_count: 0 },
    });
    const restMixedRun = (await (await app.request('/v1/runs/run_v21_mcp_mixed_loop', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal(restMixedRun.provenance_mode, 'mixed');
    assert.equal(restMixedRun.has_simulated_steps, true);

    const sseMixedEvents = parseSseEvents(
      await (await app.request('/v1/runs/run_v21_mcp_mixed_loop/stream', {
        headers: { authorization: 'Bearer orgA' },
      })).text(),
    );
    const sseMixedRun = (sseMixedEvents.find(ev => ev.event === 'snapshot')!.data as { run: Json }).run;
    assert.equal(sseMixedRun.has_simulated_steps, true);

    for (const includeSteps of [true, false]) {
      const mcpMixed = await callMcpGetRun('run_v21_mcp_mixed_loop', includeSteps);
      assert.equal(
        (mcpMixed.run as Json).has_simulated_steps,
        true,
        `MCP getRun(includeSteps=${includeSteps}) must report has_simulated_steps === true for mixed-child loop`,
      );
    }

    // === V22-P1-02 / V22-P1-03 / V22-P2-01 / V22-P2-02 live Postgres 18 E2E ===
    const v22RunIds = [
      'run_v22_governed_demo',
      'run_v22_shadow_http',
      'run_v22_sql_trim_demo',
      'run_v22_sql_multi_mode',
      'run_v22_sql_trunc_trim',
      'run_v22_unmatched_child_sim',
      'run_v22_unmatched_child_live',
    ];
    await withOrgTx(pool, orgA, async client => {
      for (let i = 0; i < v22RunIds.length; i += 1) {
        const id = v22RunIds[i]!;
        await client.query(
          `INSERT INTO fl_runs (id, org_id, flow_id, flow_version_id, workflow_id, run_id, status, started_at, finished_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'running', now() - ($7::int * interval '1 second'), NULL)`,
          [id, orgA, flowId, verId, `wf_${id}`, `tr_${id}`, 10 - i],
        );
      }
    });

    // V22-P1-02: Governed demo write with worker `simulated: true` AND `local_rcpt_*` + `actionId`
    // MUST classify as simulated / fully_simulated across callback, REST, SSE, and MCP!
    const govDemoCb = await postStep('run_v22_governed_demo', {
      node_id: 'write_ext',
      status: 'succeeded',
      run_status: 'succeeded',
      simulated: true,
      ledger_action_id: 'act_demo_hold_v22',
      ledger_receipt_id: 'local_rcpt_demo_hold_v22',
      output_json: { hold_id: 'demo_hold_v22', status: 'held' },
    });
    assert.equal(govDemoCb.provenance, 'simulated');
    assert.equal(govDemoCb.simulated, true);

    const govDemoRun = (await (await app.request('/v1/runs/run_v22_governed_demo', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal(govDemoRun.provenance_mode, 'fully_simulated');
    assert.equal(govDemoRun.has_simulated_steps, true);
    assert.equal((govDemoRun.reconciliation_summary as Json).simulated_step_count, 1);
    assert.equal((govDemoRun.reconciliation_summary as Json).live_step_count, 0);

    const govDemoSteps = ((await (await app.request('/v1/runs/run_v22_governed_demo/steps', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { steps: Json[] }).steps;
    assert.equal(govDemoSteps[0]?.provenance, 'simulated');
    assert.equal(govDemoSteps[0]?.simulated, true);
    assert.equal(govDemoSteps[0]?.ledger_receipt_id, 'local_rcpt_demo_hold_v22');

    const govDemoSse = parseSseEvents(
      await (await app.request('/v1/runs/run_v22_governed_demo/stream', {
        headers: { authorization: 'Bearer orgA' },
      })).text(),
    );
    const govDemoSnap = govDemoSse.find(ev => ev.event === 'snapshot')!.data;
    assert.equal((govDemoSnap.run as Json).has_simulated_steps, true);
    assert.equal(((govDemoSnap.steps as Json[])[0])?.provenance, 'simulated');
    assert.equal(((govDemoSnap.steps as Json[])[0])?.simulated, true);

    for (const includeSteps of [true, false]) {
      const mcpGovDemo = await callMcpGetRun('run_v22_governed_demo', includeSteps);
      assert.equal((mcpGovDemo.run as Json).has_simulated_steps, true, `V22-P1-02 MCP includeSteps=${includeSteps}`);
      if (includeSteps) {
        const mcpStep = ((mcpGovDemo.steps as Json[])[0])!;
        assert.equal(mcpStep.provenance, 'simulated');
        assert.equal(mcpStep.simulated, true);
      }
    }

    // V22-P1-03: Shadow HTTP POST recorded with worker `simulated: true` classifies as simulated / fully_simulated.
    const shadowHttpCb = await postStep('run_v22_shadow_http', {
      node_id: 'write_ext',
      status: 'succeeded',
      run_status: 'succeeded',
      simulated: true,
      output_json: {
        status: 200,
        headers: { 'x-archway-shadow-sink': '1' },
        body: { shadow: true, simulated: true, receiptId: 'shdw_v22_http' },
        shadow: true,
        simulated: true,
        receiptId: 'shdw_v22_http',
        trace: { shadow: true, simulated: true, sinkUrl: null },
      },
    });
    assert.equal(shadowHttpCb.provenance, 'simulated');
    assert.equal(shadowHttpCb.simulated, true);

    const shadowHttpRun = (await (await app.request('/v1/runs/run_v22_shadow_http', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal(shadowHttpRun.provenance_mode, 'fully_simulated');
    assert.equal(shadowHttpRun.has_simulated_steps, true);
    assert.equal((shadowHttpRun.reconciliation_summary as Json).simulated_step_count, 1);
    assert.equal((shadowHttpRun.reconciliation_summary as Json).live_step_count, 0);

    // V22-P2-01: SQL and JS legacy provenance marker normalization agree 100% on trimmed whitespace
    // and multi-field mode objects (`{ runtimeMode: " demo " }`, `{ runtime_mode: "live", runtimeMode: " demo " }`).
    await postStep('run_v22_sql_trim_demo', {
      node_id: 'write_ext',
      status: 'succeeded',
      run_status: 'succeeded',
      output_json: { runtimeMode: ' demo ' },
    });
    await postStep('run_v22_sql_multi_mode', {
      node_id: 'write_ext',
      status: 'succeeded',
      run_status: 'succeeded',
      output_json: { runtime_mode: 'live', runtimeMode: ' demo ' },
    });
    // Oversized payload (> 64 KiB) forces SQL truncation so REST/SSE step normalization relies purely on SQL projection!
    await postStep('run_v22_sql_trunc_trim', {
      node_id: 'write_ext',
      status: 'succeeded',
      run_status: 'succeeded',
      output_json: { runtime_mode: 'live', runtimeMode: ' \tdemo\n ', pad: 'x'.repeat(70_000) },
    });

    for (const parityRunId of ['run_v22_sql_trim_demo', 'run_v22_sql_multi_mode', 'run_v22_sql_trunc_trim']) {
      const summaryRun = (await (await app.request(`/v1/runs/${parityRunId}`, {
        headers: { authorization: 'Bearer orgA' },
      })).json()) as Json;
      assert.equal(
        summaryRun.provenance_mode,
        'unknown',
        `V22-P2-01 SQL summary must classify ${parityRunId} as unknown (never live)`,
      );
      assert.equal((summaryRun.reconciliation_summary as Json).unattested_external_step_count, 1);
      assert.equal((summaryRun.reconciliation_summary as Json).live_step_count, 0);

      const restSteps = ((await (await app.request(`/v1/runs/${parityRunId}/steps`, {
        headers: { authorization: 'Bearer orgA' },
      })).json()) as { steps: Json[] }).steps;
      assert.equal(
        restSteps[0]?.provenance,
        'unattested',
        `V22-P2-01 REST step normalization must agree with SQL summary for ${parityRunId}`,
      );
      assert.equal(restSteps[0]?.simulated, undefined);

      const sseEvents = parseSseEvents(
        await (await app.request(`/v1/runs/${parityRunId}/stream`, {
          headers: { authorization: 'Bearer orgA' },
        })).text(),
      );
      const sseStep = ((sseEvents.find(ev => ev.event === 'snapshot')!.data as { steps: Json[] }).steps)[0]!;
      assert.equal(
        sseStep.provenance,
        'unattested',
        `V22-P2-01 SSE step normalization must agree with REST/SQL for ${parityRunId}`,
      );
    }

    // V22-P2-02: Unmatched simulated `_step_child_provenance` sidecar MUST report identical
    // `has_simulated_steps === true` across REST summary, SSE, MCP `includeSteps: true`, and MCP `includeSteps: false`!
    await postStep('run_v22_unmatched_child_sim', {
      node_id: 'write_ext',
      status: 'succeeded',
      run_status: 'succeeded',
      live_attested: true,
      output_json: { ok: true },
    });
    await postStep('run_v22_unmatched_child_live', {
      node_id: 'write_ext',
      status: 'succeeded',
      run_status: 'succeeded',
      live_attested: true,
      output_json: { ok: true },
    });
    await withOrgTx(pool, orgA, async client => {
      await client.query(
        `INSERT INTO fl_state_kv (org_id, namespace, key, value_json, expires_at)
         VALUES ($1, $2, $3, $4::jsonb, NULL)`,
        [
          orgA,
          '_step_child_provenance',
          'run_v22_unmatched_child_sim',
          JSON.stringify({
            steps: {
              step_orphan_sim_v22: { simulated_count: 1, live_count: 0, unattested_count: 0 },
            },
          }),
        ],
      );
      await client.query(
        `INSERT INTO fl_state_kv (org_id, namespace, key, value_json, expires_at)
         VALUES ($1, $2, $3, $4::jsonb, NULL)`,
        [
          orgA,
          '_step_child_provenance',
          'run_v22_unmatched_child_live',
          JSON.stringify({
            steps: {
              step_orphan_live_v22: { simulated_count: 0, live_count: 2, unattested_count: 0 },
            },
          }),
        ],
      );
    });

    const unmatchedSimRest = (await (await app.request('/v1/runs/run_v22_unmatched_child_sim', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal(unmatchedSimRest.has_simulated_steps, true, 'V22-P2-02 REST summary must detect unmatched simulated child provenance');
    assert.equal(unmatchedSimRest.provenance_mode, 'mixed');

    const unmatchedSimSse = parseSseEvents(
      await (await app.request('/v1/runs/run_v22_unmatched_child_sim/stream', {
        headers: { authorization: 'Bearer orgA' },
      })).text(),
    );
    assert.equal(
      ((unmatchedSimSse.find(ev => ev.event === 'snapshot')!.data as { run: Json }).run).has_simulated_steps,
      true,
      'V22-P2-02 SSE snapshot must detect unmatched simulated child provenance',
    );

    for (const includeSteps of [true, false]) {
      const mcpUnmatchedSim = await callMcpGetRun('run_v22_unmatched_child_sim', includeSteps);
      assert.equal(
        (mcpUnmatchedSim.run as Json).has_simulated_steps,
        true,
        `V22-P2-02 MCP getRun(includeSteps=${includeSteps}) must match REST & SSE on unmatched simulated child provenance`,
      );
    }

    // Control: unmatched child provenance with simulated_count === 0 reports has_simulated_steps === false everywhere.
    const unmatchedLiveRest = (await (await app.request('/v1/runs/run_v22_unmatched_child_live', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal(unmatchedLiveRest.has_simulated_steps, false);
    const unmatchedLiveSse = parseSseEvents(
      await (await app.request('/v1/runs/run_v22_unmatched_child_live/stream', {
        headers: { authorization: 'Bearer orgA' },
      })).text(),
    );
    assert.equal(
      ((unmatchedLiveSse.find(ev => ev.event === 'snapshot')!.data as { run: Json }).run).has_simulated_steps,
      false,
    );
    for (const includeSteps of [true, false]) {
      const mcpUnmatchedLive = await callMcpGetRun('run_v22_unmatched_child_live', includeSteps);
      assert.equal((mcpUnmatchedLive.run as Json).has_simulated_steps, false);
    }
  } finally {
    await close();
  }
});

test('V23-P2-02: PostgreSQL SQL and JS runtimeMode Unicode whitespace trimming agree 100% including truncated >64 KiB outputs on Postgres 18 FORCE RLS', async t => {
  const pools = await openIsolatedPools(t);
  if (!pools) return;
  const { pool, close } = pools;

  const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
  const orgA = `org_v23_ws_${suffix}`;
  const flowId = `flow_v23_ws_${suffix}`;
  const verId = `ver_v23_ws_${suffix}`;

  const flowDef = {
    schema: 'archway.flows.definition.v1',
    slug: `v23-ws-parity-${suffix}`,
    title: 'V23 Unicode whitespace parity flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'write_ext', type: 'http_request', method: 'POST', url: 'https://erp.example.test/orders', idempotencyKey: 'k-1' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'write_ext' },
    ],
  };

  try {
    // 1. Direct SQL vs JS parity matrix across every ECMAScript WhiteSpace/LineTerminator code point + non-trimmed control.
    const samples: ReadonlyArray<{ readonly label: string; readonly payload: Json }> = [
      { label: 'nbsp_demo', payload: { runtimeMode: ' DEMO ' } },
      { label: 'vt_demo', payload: { runtime_mode: 'demo' } },
      { label: 'em_space_simulated', payload: { _meta: { runtimeMode: ' SIMULATED ' } } },
      { label: 'ideographic_dry_run', payload: { _meta: { runtime_mode: '　dry_run　' } } },
      { label: 'bom_shadow', payload: { meta: { runtimeMode: '﻿shadow﻿' } } },
      { label: 'ogham_ls_ps_nnbsp_mmsp_demo', payload: { meta: { runtime_mode: '     demo          ' } } },
      { label: 'nbsp_live', payload: { runtimeMode: ' LIVE ' } },
      { label: 'bom_ideographic_live', payload: { _meta: { runtime_mode: '﻿　live' } } },
      { label: 'zwsp_not_trimmed_demo', payload: { runtimeMode: '​DEMO​' } },
      { label: 'zwsp_not_trimmed_live', payload: { runtimeMode: '​LIVE​' } },
      { label: 'competing_nbsp_live_and_demo', payload: { runtime_mode: ' LIVE ', runtimeMode: ' DEMO ' } },
    ];

    await withOrgTx(pool, orgA, async client => {
      for (const sample of samples) {
        const res = await client.query<{ is_sim: boolean; is_live: boolean }>(
          `SELECT COALESCE(${simulatedStepOutputSql('$1::jsonb')}, false) AS is_sim,
                  COALESCE(${liveStepOutputSql('$1::jsonb')}, false) AS is_live`,
          [JSON.stringify(sample.payload)],
        );
        const row = res.rows[0]!;
        assert.equal(
          row.is_sim,
          isSimulatedStepOutput(sample.payload),
          `V23-P2-02 SQL vs JS simulated mismatch for ${sample.label}`,
        );
        assert.equal(
          row.is_live,
          isLiveStepOutput(sample.payload),
          `V23-P2-02 SQL vs JS live mismatch for ${sample.label}`,
        );
      }

      await client.query(
        `INSERT INTO fl_flows (id, org_id, slug, title, status)
         VALUES ($1, $2, $3, 'V23 WS Parity', 'active')`,
        [flowId, orgA, flowDef.slug],
      );
      await client.query(
        `INSERT INTO fl_flow_versions (id, org_id, flow_id, version_num, definition_json, content_sha256, published_by)
         VALUES ($1, $2, $3, 1, $4::jsonb, $5, 'ops_v23')`,
        [verId, orgA, flowId, JSON.stringify(flowDef), 'a'.repeat(64)],
      );
      const runIds = [
        'run_v23_nbsp_demo',
        'run_v23_vt_em_demo',
        'run_v23_ideographic_bom_shadow',
        'run_v23_trunc_nbsp_demo',
        'run_v23_trunc_nbsp_competing',
        'run_v23_trunc_nbsp_live',
      ];
      for (let i = 0; i < runIds.length; i += 1) {
        const id = runIds[i]!;
        await client.query(
          `INSERT INTO fl_runs (id, org_id, flow_id, flow_version_id, workflow_id, run_id, status, started_at, finished_at)
           VALUES ($1, $2, $3, $4, $5, $6, 'running', now() - ($7::int * interval '1 second'), NULL)`,
          [id, orgA, flowId, verId, `wf_${id}_${suffix}`, `tr_${id}_${suffix}`, 20 - i],
        );
      }
    });

    const internalSecret = 'v23-ws-internal-secret';
    const NOW = Math.floor(Date.now() / 1000);
    const app = createApp({
      pool,
      authResolver: createStaticTokenAuthResolver({
        orgA: {
          orgId: orgA,
          actorId: 'ops_v23',
          orgRole: 'admin',
          scopes: ['flows:read', 'flows:write', 'flows:admin'],
        },
      }),
      ingressResolver: () => null,
      internalAuthSecret: internalSecret,
      ssePollIntervalMs: 25,
      sseHeartbeatMs: 500,
      sseMaxDurationMs: 5000,
      nowSec: () => NOW,
      workflowStarter: {
        async startWorkflow() {
          throw new Error('unused');
        },
      },
    });

    const postStep = async (runId: string, body: Json): Promise<Json> => {
      const path = `/internal/runs/${runId}/steps`;
      const raw = JSON.stringify({ org_id: orgA, run_id: runId, ...body });
      const sig = signInternalRequest('POST', path, raw, internalSecret, NOW);
      const res = await app.request(path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-archway-internal-signature': sig,
          'x-archway-org-id': orgA,
        },
        body: raw,
      });
      assert.equal(res.status, 200, `step callback failed for ${runId}: ${await res.clone().text()}`);
      return (await res.json()) as Json;
    };

    const parseSseEvents = (raw: string): Array<{ event: string; data: Json }> => {
      const out: Array<{ event: string; data: Json }> = [];
      for (const block of raw.split('\n\n')) {
        const lines = block.split('\n').filter(Boolean);
        let event = '';
        const dataLines: string[] = [];
        for (const line of lines) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (event && dataLines.length) {
          out.push({ event, data: JSON.parse(dataLines.join('\n')) as Json });
        }
      }
      return out;
    };

    // 2. End-to-end PG18 FORCE RLS tests (including >64 KiB truncated outputs relying purely on SQL projection).
    const pad = 'x'.repeat(70_000);
    await postStep('run_v23_nbsp_demo', {
      node_id: 'write_ext',
      status: 'succeeded',
      run_status: 'succeeded',
      output_json: { runtimeMode: ' DEMO ' },
    });
    await postStep('run_v23_vt_em_demo', {
      node_id: 'write_ext',
      status: 'succeeded',
      run_status: 'succeeded',
      output_json: { _meta: { runtime_mode: 'demo ' } },
    });
    await postStep('run_v23_ideographic_bom_shadow', {
      node_id: 'write_ext',
      status: 'succeeded',
      run_status: 'succeeded',
      output_json: { meta: { runtimeMode: '　SHADOW﻿' } },
    });
    await postStep('run_v23_trunc_nbsp_demo', {
      node_id: 'write_ext',
      status: 'succeeded',
      run_status: 'succeeded',
      output_json: { runtimeMode: ' DEMO ', pad },
    });
    await postStep('run_v23_trunc_nbsp_competing', {
      node_id: 'write_ext',
      status: 'succeeded',
      run_status: 'succeeded',
      output_json: { runtime_mode: ' LIVE ', runtimeMode: ' DEMO ', pad },
    });
    await postStep('run_v23_trunc_nbsp_live', {
      node_id: 'write_ext',
      status: 'succeeded',
      run_status: 'succeeded',
      output_json: { runtimeMode: ' LIVE　﻿', pad },
    });

    // All unattested simulated-marker / competing-marker runs must classify identically as unknown/unattested (never live!).
    for (const runId of [
      'run_v23_nbsp_demo',
      'run_v23_vt_em_demo',
      'run_v23_ideographic_bom_shadow',
      'run_v23_trunc_nbsp_demo',
      'run_v23_trunc_nbsp_competing',
    ]) {
      const summaryRun = (await (await app.request(`/v1/runs/${runId}`, {
        headers: { authorization: 'Bearer orgA' },
      })).json()) as Json;
      assert.equal(
        summaryRun.provenance_mode,
        'unknown',
        `V23-P2-02 SQL summary must classify ${runId} as unknown (never live)`,
      );
      assert.equal((summaryRun.reconciliation_summary as Json).unattested_external_step_count, 1);
      assert.equal((summaryRun.reconciliation_summary as Json).live_step_count, 0);

      const restSteps = ((await (await app.request(`/v1/runs/${runId}/steps`, {
        headers: { authorization: 'Bearer orgA' },
      })).json()) as { steps: Json[] }).steps;
      assert.equal(
        restSteps[0]?.provenance,
        'unattested',
        `V23-P2-02 REST step must agree with SQL summary for ${runId}`,
      );

      const sseEvents = parseSseEvents(
        await (await app.request(`/v1/runs/${runId}/stream`, {
          headers: { authorization: 'Bearer orgA' },
        })).text(),
      );
      const sseStep = ((sseEvents.find(ev => ev.event === 'snapshot')!.data as { steps: Json[] }).steps)[0]!;
      assert.equal(
        sseStep.provenance,
        'unattested',
        `V23-P2-02 SSE step must agree with REST/SQL for ${runId}`,
      );
    }

    // Truncated >64 KiB output with Unicode-whitespace-wrapped LIVE (no simulated marker) classifies as live everywhere.
    const liveSummary = (await (await app.request('/v1/runs/run_v23_trunc_nbsp_live', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as Json;
    assert.equal(liveSummary.provenance_mode, 'fully_live');
    assert.equal((liveSummary.reconciliation_summary as Json).live_step_count, 1);
    const liveRestSteps = ((await (await app.request('/v1/runs/run_v23_trunc_nbsp_live/steps', {
      headers: { authorization: 'Bearer orgA' },
    })).json()) as { steps: Json[] }).steps;
    assert.equal(liveRestSteps[0]?.provenance, 'live');
    const liveSseEvents = parseSseEvents(
      await (await app.request('/v1/runs/run_v23_trunc_nbsp_live/stream', {
        headers: { authorization: 'Bearer orgA' },
      })).text(),
    );
    const liveSseStep = ((liveSseEvents.find(ev => ev.event === 'snapshot')!.data as { steps: Json[] }).steps)[0]!;
    assert.equal(liveSseStep.provenance, 'live');
  } finally {
    await close();
  }
});
