import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { applyControlPlaneSchema, createPool, withOrgTx } from '@archwayai/flows-db';
import {
  classifyPersistedStepProvenance,
  createApp,
  createStaticTokenAuthResolver,
  signInternalRequest,
} from '../dist/index.js';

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
