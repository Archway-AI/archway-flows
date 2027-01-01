import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { applyControlPlaneSchema, createPool, withOrgTx } from '@archwayai/flows-db';
import { createApp, createStaticTokenAuthResolver, signInternalRequest } from '../dist/index.js';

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
  if (process.env.FLOWS_REQUIRE_PG === '1' || process.env.FLOWS_TEST_DATABASE_URL) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  process.stdout.write(`${JSON.stringify({ skipped: true, reason: 'postgres_unavailable' })}\n`);
  process.exit(0);
}

const suffix = randomUUID().replace(/-/g, '').slice(0, 16);
const dbName = `flows_studio_contract_${suffix}`;
const appRole = `flows_studio_contract_app_${suffix}`;
let admin = null;
let pool = null;
let server = null;
let createdDb = false;

async function closePool(target) {
  if (!target) return;
  let open = target.totalCount;
  const closed = new Promise(resolve => {
    if (open === 0) resolve();
    target.on('remove', () => {
      open -= 1;
      if (open === 0) resolve();
    });
  });
  await target.end();
  await closed;
}

let cleaning = false;
async function cleanup() {
  if (cleaning) return;
  cleaning = true;
  if (server) {
    await new Promise(resolve => server.close(() => resolve()));
    server = null;
  }
  await closePool(pool);
  await closePool(admin);
  if (createdDb) {
    await maintenance.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await maintenance.query(`DROP ROLE IF EXISTS "${appRole}"`);
  }
  await maintenance.end();
}

process.on('SIGTERM', () => {
  void cleanup().finally(() => process.exit(0));
});
process.on('SIGINT', () => {
  void cleanup().finally(() => process.exit(0));
});
process.stdin.resume();
process.stdin.on('end', () => {
  void cleanup().finally(() => process.exit(0));
});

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

  const orgA = `contract_org_${suffix}`;
  const flowId = `flow_contract_${suffix}`;
  const verId = `ver_contract_${suffix}`;
  const flowHoldId = `flow_hold_${suffix}`;
  const verHoldId = `ver_hold_${suffix}`;
  const internalSecret = 'contract-internal-secret';
  const fixedNowSec = 1_800_200_000;

  const contractDef = {
    schema: 'archway.flows.definition.v1',
    slug: 'commerce-contract-v14',
    title: 'Commerce contract v14',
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
      { from: 'check_total', port: 'true', to: 'hold_order' },
    ],
  };

  const realHoldDef = JSON.parse(
    readFileSync(
      new URL('../../../examples/standalone/shopify-webhook-high-value-hold-slack.flow.json', import.meta.url),
      'utf8',
    ),
  );

  const insertRun = async (client, runId, targetFlowId, targetVerId, status, sec) => {
    const ts = new Date(Date.UTC(2027, 3, 1, 10, 0, sec));
    await client.query(
      `INSERT INTO fl_runs (id, org_id, flow_id, flow_version_id, workflow_id, run_id, status, started_at, finished_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)`,
      [runId, orgA, targetFlowId, targetVerId, `wf_${runId}`, `temporal_${runId}`, status, ts],
    );
  };

  await withOrgTx(pool, orgA, async client => {
    await client.query(
      `INSERT INTO fl_flows (id, org_id, slug, title, status)
       VALUES ($1, $2, 'commerce-contract-v14', 'Commerce contract v14', 'active'),
              ($3, $2, 'shopify-webhook-high-value-hold-slack', 'Shopify High-Value Hold', 'active')`,
      [flowId, orgA, flowHoldId],
    );
    await client.query(
      `INSERT INTO fl_flow_versions (id, org_id, flow_id, version_num, definition_json, content_sha256, published_by)
       VALUES ($1, $2, $3, 1, $4, 'sha_c_1', 'tester'),
              ($5, $2, $6, 1, $7, 'sha_c_hold', 'tester')`,
      [verId, orgA, flowId, JSON.stringify(contractDef), verHoldId, flowHoldId, JSON.stringify(realHoldDef)],
    );

    await insertRun(client, 'run_contract_ledger_only', flowId, verId, 'running', 10);
    await insertRun(client, 'run_contract_truncated_live', flowId, verId, 'running', 11);
    await insertRun(client, 'run_contract_hist_mixed', flowId, verId, 'running', 12);
    await insertRun(client, 'run_contract_hist_unknown', flowId, verId, 'running', 13);
    await insertRun(client, 'run_contract_dual_issue', flowId, verId, 'succeeded', 14);
    await client.query(
      `INSERT INTO fl_run_steps (id, org_id, run_record_id, node_id, attempt, status, ledger_action_id, output_json, started_at, finished_at)
       VALUES ('step_c_dual_app', $1, 'run_contract_dual_issue', 'approve_hold', 1, 'succeeded', 'act_c_dual_1', $2, now(), now()),
              ('step_c_dual_cap', $1, 'run_contract_dual_issue', 'capture_payment', 1, 'succeeded', NULL, $3, now(), now())`,
      [
        orgA,
        JSON.stringify({ decision: 'rejected', actionId: 'act_c_dual_1' }),
        JSON.stringify({ status: 'reconciliation_required', captureId: 'tx_c_901', captured: false }),
      ],
    );

    // Multi-item for_each [expired, rejected] run on real workflow
    await insertRun(client, 'run_contract_fo_exp_rej', flowHoldId, verHoldId, 'succeeded', 15);
    await client.query(
      `INSERT INTO fl_run_steps (id, org_id, run_record_id, node_id, attempt, status, ledger_action_id, output_json, started_at, finished_at)
       VALUES ('step_c_fo_1', $1, 'run_contract_fo_exp_rej', 'approve_hold', 1, 'succeeded', 'act_c_fo_1', $2, now(), now()),
              ('step_c_fo_2', $1, 'run_contract_fo_exp_rej', 'approve_hold', 2, 'succeeded', 'act_c_fo_2', $3, now(), now())`,
      [
        orgA,
        JSON.stringify({ decision: 'expired', actionId: 'act_c_fo_1' }),
        JSON.stringify({ decision: 'rejected', actionId: 'act_c_fo_2' }),
      ],
    );
  });

  const app = createApp({
    pool,
    authResolver: createStaticTokenAuthResolver({
      contractAdmin: { orgId: orgA, actorId: 'contract_op', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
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

  const postCallback = async (path, payload) => {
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
    if (res.status !== 200) {
      throw new Error(`Callback ${path} failed (${res.status}): ${await res.text()}`);
    }
  };

  // Counterexample 1: Completed external step with ONLY ledger_action_id receipt (output_json null)
  await postCallback('/internal/runs/run_contract_ledger_only/steps', {
    org_id: orgA,
    run_id: 'run_contract_ledger_only',
    node_id: 'hold_order',
    attempt: 1,
    status: 'succeeded',
    ledger_action_id: 'act_contract_live_1',
    output_json: null,
    run_status: 'succeeded',
  });

  // Counterexample 2: Completed external step with oversized inline output_json truncated by detail budget
  await postCallback('/internal/runs/run_contract_truncated_live/steps', {
    org_id: orgA,
    run_id: 'run_contract_truncated_live',
    node_id: 'fetch_large_order',
    attempt: 1,
    status: 'succeeded',
    output_json: { order_id: '88001', pad: 'z'.repeat(300_000) },
    run_status: 'succeeded',
  });

  // Historical attempt counterexample 1: live attempt 1 + simulated attempt 2 -> mixed
  await postCallback('/internal/runs/run_contract_hist_mixed/steps', {
    org_id: orgA,
    run_id: 'run_contract_hist_mixed',
    node_id: 'hold_order',
    attempt: 1,
    status: 'succeeded',
    simulated: false,
    output_json: { hold_id: 'live_h1' },
  });
  await postCallback('/internal/runs/run_contract_hist_mixed/steps', {
    org_id: orgA,
    run_id: 'run_contract_hist_mixed',
    node_id: 'hold_order',
    attempt: 2,
    status: 'succeeded',
    simulated: true,
    output_json: { hold_id: 'sim_h2', _meta: { simulated: true } },
    run_status: 'succeeded',
  });

  // Historical attempt counterexample 2: unattested failure attempt 1 + simulated attempt 2 -> unknown
  await postCallback('/internal/runs/run_contract_hist_unknown/steps', {
    org_id: orgA,
    run_id: 'run_contract_hist_unknown',
    node_id: 'hold_order',
    attempt: 1,
    status: 'failed',
    output_json: null,
    error_summary: 'CONNECT_TIMEOUT',
  });
  await postCallback('/internal/runs/run_contract_hist_unknown/steps', {
    org_id: orgA,
    run_id: 'run_contract_hist_unknown',
    node_id: 'hold_order',
    attempt: 2,
    status: 'succeeded',
    simulated: true,
    output_json: { hold_id: 'sim_h3', _meta: { simulated: true } },
    run_status: 'succeeded',
  });

  server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, info => {
    process.stdout.write(
      `${JSON.stringify({
        skipped: false,
        baseUrl: `http://127.0.0.1:${info.port}`,
        token: 'contractAdmin',
      })}\n`,
    );
  });
} catch (error) {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  await cleanup();
  process.exit(1);
}
