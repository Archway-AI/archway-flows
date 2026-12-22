import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { serve } from '@hono/node-server';
import { createApp, createStaticTokenAuthResolver, HttpWorkflowStarter } from '../dist/index.js';

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      server.close(() => resolve(addr.port));
    });
    server.on('error', reject);
  });
}

async function waitReady(url, signal, deadlineMs = 30_000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    try {
      const res = await fetch(url, { signal });
      if (res.ok) return;
    } catch {
      if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    }
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 150);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
  throw new Error(`Timed out waiting for ${url}`);
}

test('real TS API HttpWorkflowStarter <-> Rust flows-worker bridge sync webhook and MCP contract', async (t) => {
  const temporalAddress = process.env.TEMPORAL_ADDRESS;
  if (!temporalAddress) {
    if (process.env.FLOWS_REQUIRE_TEMPORAL === '1') {
      throw new Error('TEMPORAL_ADDRESS is required when FLOWS_REQUIRE_TEMPORAL=1');
    }
    t.skip('TEMPORAL_ADDRESS not set');
    return;
  }

  const orgId = 'contract_org';
  const internalSecret = 'contract-internal-secret';
  const bridgeSecret = 'contract-bridge-secret';
  const webhookToken = 'flw_contract_sync_token';
  const tokenHash = createHash('sha256').update(webhookToken).digest('hex');

  const syncWebhookFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'sync-contract-hook',
    title: 'Sync Contract Hook',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'webhook' },
    nodes: [
      {
        id: 'reply',
        type: 'respond_to_webhook',
        status: 201,
        headers: { 'x-contract': 'verified' },
        body: { ok: true, echo: { $expr: 'trigger.message' } },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'reply' }],
  };

  const mcpFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'mcp-contract-flow',
    title: 'MCP Contract Flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: {
      id: 'start',
      type: 'mcp_tool',
      toolName: 'flow_mcp_contract',
      description: 'Echoes input',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    },
    nodes: [
      {
        id: 'shape',
        type: 'transform',
        output: { echoed: { $expr: 'trigger.arguments.text' } },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'shape' }],
  };

  const runs = new Map();
  const steps = [];
  const client = {
    async query(sql, args = []) {
      if (sql.includes('fl_lookup_subscription_by_token_hash')) {
        return args[0] === tokenHash ? { rows: [{ org_id: orgId, flow_id: 'flow-hook', subscription_id: 'sub-hook' }] } : { rows: [] };
      }
      if (sql.startsWith('SELECT f.id,f.slug,v.id AS version_id')) {
        return { rows: [{ id: 'flow-hook', slug: syncWebhookFlow.slug, version_id: 'ver-hook', definition_json: syncWebhookFlow, webhook_secret_ref: null }] };
      }
      if (sql.includes("trigger_kind='mcp_tool'")) {
        return { rows: [{ id: 'flow-mcp', slug: mcpFlow.slug, active_version_id: 'ver-mcp', definition_json: mcpFlow, trigger_enabled: true }] };
      }
      if (sql.startsWith('INSERT INTO fl_runs')) {
        const id = args[0];
        const isWebhookSelect = sql.includes('SELECT $1,$2,f.id');
        runs.set(id, {
          id,
          org_id: args[1],
          flow_id: isWebhookSelect ? args[6] : args[2],
          flow_version_id: isWebhookSelect ? args[9] : args[3],
          workflow_id: isWebhookSelect ? args[2] : args[4],
          run_id: isWebhookSelect ? args[3] : args[5],
          status: 'pending',
        });
        return { rows: [{ id }] };
      }
      if (sql.startsWith('UPDATE fl_runs SET run_id=')) {
        const row = runs.get(args[0]);
        if (row) {
          if (args[1]) row.run_id = args[1];
          if (row.status === 'pending' && typeof args[2] === 'string') row.status = args[2];
        }
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      if (sql.includes('FROM fl_runs') && (sql.includes('WHERE r.id=') || sql.includes('WHERE r.run_id='))) {
        const key = args[0];
        const found = runs.get(key) ?? [...runs.values()].find(r => r.run_id === key);
        return found ? { rows: [{ ...found, flow_slug: found.flow_id === 'flow-hook' ? syncWebhookFlow.slug : mcpFlow.slug }] } : { rows: [] };
      }
      if (sql.startsWith('INSERT INTO fl_run_steps')) {
        steps.push({ run_record_id: args[2], node_id: args[3], status: args[5], duration_ms: args[12] });
        return { rows: [{ id: args[0] }] };
      }
      if (sql.includes('fl_consume_run_quota')) {
        return { rows: [{ exceeded_metric: null, quota_limit: 0, current_usage: 0 }] };
      }
      if (sql.includes('SET status=COALESCE($2,status)')) {
        const row = runs.get(args[0]);
        if (row && typeof args[1] === 'string') row.status = args[1];
        return { rows: row ? [{ status: row.status, error_summary: null }] : [] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const pool = {
    query: client.query,
    async connect() { return client; },
  };

  const apiPort = await freePort();
  const bridgePort = await freePort();
  const blobDir = mkdtempSync(path.join(tmpdir(), 'flows-contract-blobs-'));
  const apiApp = createApp({
    pool,
    authResolver: createStaticTokenAuthResolver({
      'contract-token': { orgId, actorId: 'contract-actor', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: internalSecret,
    workflowStarter: new HttpWorkflowStarter({ url: `http://127.0.0.1:${bridgePort}`, authSecret: bridgeSecret }),
  });

  const apiServer = serve({ fetch: apiApp.fetch, hostname: '127.0.0.1', port: apiPort });
  const repoRoot = path.resolve(import.meta.dirname, '../../..');
  const targetDir = process.env.CARGO_TARGET_DIR
    ? path.resolve(process.env.CARGO_TARGET_DIR)
    : path.join(repoRoot, 'target');
  const workerBin = path.join(targetDir, 'debug/flows-worker');
  const workerProc = spawn(workerBin, [], {
    cwd: repoRoot,
    env: {
      ...process.env,
      TEMPORAL_ADDRESS: temporalAddress,
      TEMPORAL_NAMESPACE: 'default',
      TEMPORAL_TASK_QUEUE: `flows-contract-${randomUUID().slice(0, 8)}`,
      ARCHWAY_FLOWS_BRIDGE_BIND: `127.0.0.1:${bridgePort}`,
      ARCHWAY_FLOWS_BRIDGE_SECRET: bridgeSecret,
      ARCHWAY_FLOWS_INTERNAL_SECRET: internalSecret,
      ARCHWAY_FLOWS_API_URL: `http://127.0.0.1:${apiPort}`,
      ARCHWAY_FLOWS_SINGLE_TENANT_DEV: '1',
      ARCHWAY_CONNECT_URL: 'http://127.0.0.1:9',
      ARCHWAY_CONNECT_TOKEN: 'unused-token',
      ACTION_LEDGER_URL: 'http://127.0.0.1:9',
      ACTION_LEDGER_API_KEY: 'unused-key',
      ARCHWAY_FLOWS_BLOB_DIR: blobDir,
      RUST_LOG: 'warn',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let workerStderr = '';
  const readyAbort = new AbortController();
  workerProc.stderr.on('data', chunk => { workerStderr += chunk.toString(); });
  const workerExit = new Promise(resolve => {
    if (workerProc.exitCode !== null || workerProc.signalCode !== null) {
      readyAbort.abort(new Error(`flows-worker exited early: ${workerStderr}`));
      resolve();
      return;
    }
    workerProc.once('exit', (code, sig) => {
      readyAbort.abort(new Error(`flows-worker exited early (${code ?? sig}): ${workerStderr}`));
      resolve();
    });
    workerProc.once('error', err => {
      readyAbort.abort(err);
      resolve();
    });
  });

  try {
    await Promise.all([
      waitReady(`http://127.0.0.1:${apiPort}/healthz`, readyAbort.signal),
      waitReady(`http://127.0.0.1:${bridgePort}/healthz`, readyAbort.signal),
    ]);

    const hookRes = await fetch(`http://127.0.0.1:${apiPort}/v1/ingress/webhooks/${webhookToken}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'cross-runtime-ok' }),
    });
    assert.equal(hookRes.status, 201, `Expected 201 from sync webhook, got ${hookRes.status}: ${await hookRes.clone().text()} | worker: ${workerStderr}`);
    assert.equal(hookRes.headers.get('x-contract'), 'verified');
    assert.equal(hookRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(hookRes.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.deepEqual(await hookRes.json(), { ok: true, echo: 'cross-runtime-ok' });

    const hookRun = [...runs.values()].find(r => r.flow_id === 'flow-hook');
    assert.ok(hookRun, 'webhook run should be tracked');
    assert.ok(!hookRun.run_id.startsWith('pending:'), `expected real Temporal run_id, got ${hookRun.run_id}`);
    assert.notEqual(hookRun.status, 'start_failed');

    const mcpRes = await fetch(`http://127.0.0.1:${apiPort}/v1/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer contract-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'flow_mcp_contract', arguments: { text: 'mcp-live-ok' } },
      }),
    });
    assert.equal(mcpRes.status, 200, `Expected 200 from MCP call, got ${mcpRes.status}: ${await mcpRes.clone().text()}`);
    const mcpJson = await mcpRes.json();
    assert.equal(mcpJson.error, undefined, `Unexpected MCP JSON-RPC error: ${JSON.stringify(mcpJson)}`);
    assert.deepEqual(mcpJson.result?.structuredContent?.output, { echoed: 'mcp-live-ok' });
    assert.equal(mcpJson.result?.structuredContent?.status, 'succeeded');

    const mcpRun = [...runs.values()].find(r => r.flow_id === 'flow-mcp');
    assert.ok(mcpRun, 'MCP run should be tracked');
    assert.ok(!mcpRun.run_id.startsWith('pending:'), `expected real Temporal run_id for MCP, got ${mcpRun.run_id}`);
    assert.equal(mcpRun.status, 'succeeded');
    assert.ok(steps.some(s => s.node_id === 'shape' && s.status === 'succeeded' && (s.duration_ms === null || s.duration_ms >= 0)));
  } finally {
    if (workerProc.exitCode === null && workerProc.signalCode === null) {
      workerProc.kill('SIGTERM');
    }
    await workerExit;
    apiServer.close();
    rmSync(blobDir, { recursive: true, force: true });
  }
});
