#!/usr/bin/env node
// Real multi-process integrated standalone stack E2E harness.
// Spawns REAL packages/commerce-mcp/dist/main.js processes (never a custom fake MCP server),
// verifies strict demo mode, strict live Shopify-only fail-closed isolation, all 10 shipped
// examples/standalone/*.flow.json schemaHash parity against the live MCP process, and
// (when FLOWS_WORKER_BIN is set and `temporal` CLI is on PATH) real Temporal + Rust flows-worker
// bridge discovery and end-to-end FlowRun execution.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COMMERCE_MCP_MAIN = path.join(ROOT, 'packages', 'commerce-mcp', 'dist', 'main.js');

const STANDALONE_EXAMPLE_FILES = [
  ['shopify-loop-return-triage.flow.json', path.join(ROOT, 'examples', 'standalone', 'shopify-loop-return-triage.flow.json')],
  ['shopify-recharge-failed-charge-recovery.flow.json', path.join(ROOT, 'examples', 'standalone', 'shopify-recharge-failed-charge-recovery.flow.json')],
  ['shopify-vip-order-thank-you-email.flow.json', path.join(ROOT, 'examples', 'standalone', 'shopify-vip-order-thank-you-email.flow.json')],
  ['shopify-webhook-48h-unfulfilled-alert.flow.json', path.join(ROOT, 'examples', 'standalone', 'shopify-webhook-48h-unfulfilled-alert.flow.json')],
  ['shopify-webhook-customer-vip-klaviyo.flow.json', path.join(ROOT, 'examples', 'standalone', 'shopify-webhook-customer-vip-klaviyo.flow.json')],
  ['shopify-webhook-high-risk-approval-capture.flow.json', path.join(ROOT, 'examples', 'standalone', 'shopify-webhook-high-risk-approval-capture.flow.json')],
  ['shopify-webhook-high-value-hold-slack.flow.json', path.join(ROOT, 'examples', 'standalone', 'shopify-webhook-high-value-hold-slack.flow.json')],
  ['shopify-webhook-low-inventory-restock.flow.json', path.join(ROOT, 'examples', 'standalone', 'shopify-webhook-low-inventory-restock.flow.json')],
  ['shopify-webhook-order-cancel-triage.flow.json', path.join(ROOT, 'examples', 'standalone', 'shopify-webhook-order-cancel-triage.flow.json')],
  ['shopify-webhook-vip-order-tag.flow.json', path.join(ROOT, 'examples', 'standalone', 'shopify-webhook-vip-order-tag.flow.json')],
];

const MCP_TOKEN = 'e2e-standalone-mcp-token-0123456789abcdef';
const MOCK_TOKENS = {
  shopify: 'shpat_e2e_live_token_0123456789',
  slack: 'xoxb-e2e-live-slack-token-012345',
  gorgiasEmail: 'ops@e2e.test',
  gorgiasKey: 'gorgias_e2e_live_key_012345',
  klaviyo: 'pk_e2e_live_klaviyo_key_012345',
  loop: 'loop_e2e_live_key_012345',
  recharge: 'recharge_e2e_live_token_012345',
  resend: 're_e2e_live_key_012345',
};

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise(resolve => {
    const killTimer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, 3_000);
    killTimer.unref();
    child.once('exit', () => {
      clearTimeout(killTimer);
      resolve();
    });
    try { child.kill('SIGTERM'); } catch {
      clearTimeout(killTimer);
      resolve();
    }
  });
}

async function readRequestBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function mcpRpc(baseUrl, token, payload) {
  const response = await fetch(`${baseUrl}/api/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json',
      'x-archway-org-id': 'org_e2e_standalone',
      'x-archway-connect-profile': 'store-primary',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    json: text ? JSON.parse(text) : undefined,
  };
}

async function spawnCommerceMcp(envOverrides) {
  if (!existsSync(COMMERCE_MCP_MAIN)) {
    throw new Error(
      `Built commerce-mcp entry missing at ${COMMERCE_MCP_MAIN}. Run: pnpm --filter @archwayai/flows-commerce-mcp build`,
    );
  }
  const cleanEnv = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    HOST: '127.0.0.1',
    PORT: '0',
    COMMERCE_MCP_TOKEN: MCP_TOKEN,
    ...envOverrides,
  };

  const child = spawn(process.execPath, [COMMERCE_MCP_MAIN], {
    cwd: ROOT,
    env: cleanEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderrBuf = '';
  let stdoutBuf = '';
  let listenUrl;

  const readyPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`commerce-mcp timed out waiting for listen log.\nstderr:\n${stderrBuf}\nstdout:\n${stdoutBuf}`));
    }, 15_000);
    timer.unref();

    const onData = chunk => {
      stderrBuf += chunk.toString('utf8');
      for (const line of stderrBuf.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed.service === 'archway-commerce-mcp' && typeof parsed.listen === 'string') {
            listenUrl = `http://${parsed.listen}`;
            clearTimeout(timer);
            resolve(parsed);
            return;
          }
        } catch {}
      }
    };
    child.stderr.on('data', onData);
    child.stdout.on('data', chunk => { stdoutBuf += chunk.toString('utf8'); });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      if (!listenUrl) {
        reject(new Error(`commerce-mcp exited early (code=${code}, signal=${signal}).\nstderr:\n${stderrBuf}`));
      }
    });
  });

  try {
    const bootLog = await readyPromise;
    const healthRes = await fetch(`${listenUrl}/healthz`, { signal: AbortSignal.timeout(5_000) });
    assert.equal(healthRes.status, 200, `commerce-mcp /healthz returned ${healthRes.status}`);
    const health = await healthRes.json();
    return {
      url: listenUrl,
      bootLog,
      health,
      child,
      close: () => stopChild(child),
    };
  } catch (err) {
    await stopChild(child);
    throw err;
  }
}

async function startMockProvidersServer() {
  const calls = {
    shopify: [],
    slack: [],
    gorgias: [],
    klaviyo: [],
    loop: [],
    recharge: [],
    resend: [],
  };

  const expectedGorgiasAuth = `Basic ${Buffer.from(`${MOCK_TOKENS.gorgiasEmail}:${MOCK_TOKENS.gorgiasKey}`).toString('base64')}`;

  const server = http.createServer(async (req, res) => {
    try {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = parsed.pathname;
      const bodyText = await readRequestBody(req);
      const bodyJson = bodyText ? JSON.parse(bodyText) : undefined;

      // 1. Shopify Admin 2026-10 GraphQL
      if (pathname === '/shopify/admin/api/2026-10/graphql.json' && req.method === 'POST') {
        if (req.headers['x-shopify-access-token'] !== MOCK_TOKENS.shopify) {
          sendJson(res, 401, { errors: 'unauthorized' });
          return;
        }
        const query = String(bodyJson?.query ?? '');
        const variables = bodyJson?.variables ?? {};
        calls.shopify.push({ query, variables });

        if (query.includes('query GetOrder')) {
          const requestedId = String(variables.id ?? 'gid://shopify/Order/5678901234');
          sendJson(res, 200, {
            data: {
              order: {
                id: requestedId,
                name: '#4821',
                email: 'buyer@shop.test',
                note: null,
                tags: ['vip'],
                displayFulfillmentStatus: 'UNFULFILLED',
                displayFinancialStatus: 'PAID',
                currentTotalPriceSet: {
                  shopMoney: { amount: '610.00', currencyCode: 'USD' },
                  presentmentMoney: { amount: '610.00', currencyCode: 'USD' },
                },
                totalPriceSet: {
                  shopMoney: { amount: '610.00', currencyCode: 'USD' },
                  presentmentMoney: { amount: '610.00', currencyCode: 'USD' },
                },
                totalCapturableSet: {
                  presentmentMoney: { amount: '0.00', currencyCode: 'USD' },
                  shopMoney: { amount: '0.00', currencyCode: 'USD' },
                },
                customer: { id: 'gid://shopify/Customer/88001234' },
                fulfillmentOrders: {
                  nodes: [{ id: 'gid://shopify/FulfillmentOrder/99004821', status: 'OPEN' }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                transactionsCount: { count: 1, precision: 'EXACT' },
                transactions: [
                  {
                    id: 'gid://shopify/OrderTransaction/77004821',
                    kind: 'SALE',
                    status: 'SUCCESS',
                    amountSet: {
                      presentmentMoney: { amount: '610.00', currencyCode: 'USD' },
                      shopMoney: { amount: '610.00', currencyCode: 'USD' },
                    },
                  },
                ],
              },
            },
          });
          return;
        }

        if (query.includes('mutation TagsAdd')) {
          sendJson(res, 200, {
            data: {
              tagsAdd: {
                node: { id: String(variables.id) },
                userErrors: [],
              },
            },
          });
          return;
        }

        sendJson(res, 400, { errors: [{ message: `Unhandled Shopify GraphQL operation: ${query.slice(0, 80)}` }] });
        return;
      }

      // 2. Slack chat.postMessage
      if (pathname === '/slack/chat.postMessage' && req.method === 'POST') {
        if (req.headers.authorization !== `Bearer ${MOCK_TOKENS.slack}`) {
          sendJson(res, 401, { ok: false, error: 'invalid_auth' });
          return;
        }
        calls.slack.push(bodyJson);
        sendJson(res, 200, { ok: true, channel: bodyJson.channel, ts: '1735689600.000100' });
        return;
      }

      // 3. Gorgias create ticket
      if (pathname === '/gorgias/api/tickets' && req.method === 'POST') {
        if (req.headers.authorization !== expectedGorgiasAuth) {
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }
        calls.gorgias.push(bodyJson);
        sendJson(res, 201, { id: 9011, subject: bodyJson.subject, status: 'open' });
        return;
      }

      // 4. Klaviyo track event
      if (pathname === '/klaviyo/api/events/' && req.method === 'POST') {
        if (req.headers.authorization !== `Klaviyo-API-Key ${MOCK_TOKENS.klaviyo}`) {
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }
        calls.klaviyo.push(bodyJson);
        sendJson(res, 202, {});
        return;
      }

      // 5. Loop Returns get return details
      if (pathname === '/loop/warehouse/return/details' && req.method === 'GET') {
        if (req.headers['x-authorization'] !== MOCK_TOKENS.loop) {
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }
        const returnId = parsed.searchParams.get('return_id') ?? 'lr_e2e_1';
        calls.loop.push({ returnId });
        sendJson(res, 200, {
          id: returnId,
          provider_order_id: '5678901234',
          order_id: '3838173',
          state: 'open',
          refund: '149.00',
        });
        return;
      }

      // 6. Recharge get subscription
      if (pathname.startsWith('/recharge/subscriptions/') && req.method === 'GET') {
        if (req.headers['x-recharge-access-token'] !== MOCK_TOKENS.recharge) {
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }
        const subId = pathname.slice('/recharge/subscriptions/'.length);
        calls.recharge.push({ subscriptionId: subId });
        sendJson(res, 200, {
          subscription: {
            id: subId,
            status: 'active',
            next_charge_scheduled_at: '2026-02-01T00:00:00Z',
          },
        });
        return;
      }

      // 7. Resend send email
      if (pathname === '/resend/emails' && req.method === 'POST') {
        if (req.headers.authorization !== `Bearer ${MOCK_TOKENS.resend}`) {
          sendJson(res, 401, { error: 'unauthorized' });
          return;
        }
        calls.resend.push(bodyJson);
        sendJson(res, 200, { id: 're_e2e_email_001' });
        return;
      }

      sendJson(res, 404, { error: `Unhandled mock provider route: ${req.method} ${pathname}` });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  };
}

function collectToolPins(definition) {
  const pins = [];
  const walk = nodes => {
    for (const node of nodes ?? []) {
      if (node.type === 'connect_tool' || node.type === 'query' || node.type === 'refresh_entity') {
        pins.push({ nodeId: node.id, nodeType: node.type, tool: node.tool, schemaHash: node.schemaHash });
      }
      if (node.type === 'approval' && node.governedTool && node.governedSchemaHash) {
        pins.push({ nodeId: node.id, nodeType: 'approval', tool: node.governedTool, schemaHash: node.governedSchemaHash });
      }
      if (node.type === 'for_each') {
        if (Array.isArray(node.body)) walk(node.body);
        else if (node.body && Array.isArray(node.body.nodes)) walk(node.body.nodes);
      }
    }
  };
  walk(definition.nodes);
  return pins;
}

function signInternalRequest(secret, method, urlPath, bodyBuffer) {
  const timestamp = Math.floor(Date.now() / 1000);
  const mac = createHmac('sha256', secret);
  mac.update(`${timestamp}.${method.toUpperCase()} ${urlPath}\n`);
  mac.update(bodyBuffer);
  return `t=${timestamp},v1=${mac.digest('hex')}`;
}

async function signedBridgePost(bridgeUrl, secret, orgId, urlPath, bodyObj) {
  const bodyBuf = Buffer.from(JSON.stringify(bodyObj), 'utf8');
  const signature = signInternalRequest(secret, 'POST', urlPath, bodyBuf);
  const response = await fetch(`${bridgeUrl}${urlPath}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-archway-internal-signature': signature,
      'x-archway-org-id': orgId,
    },
    body: bodyBuf,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : undefined, text };
}

async function startControlPlaneStub() {
  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
    const bodyText = await readRequestBody(req);
    const bodyJson = bodyText ? JSON.parse(bodyText) : {};
    if (parsed.pathname === '/internal/runs/register' && req.method === 'POST') {
      sendJson(res, 200, { ok: true, id: bodyJson.run_id || `run_rec_${randomUUID().slice(0, 8)}` });
      return;
    }
    if (parsed.pathname.startsWith('/internal/runs/') && req.method === 'POST') {
      sendJson(res, 200, { ok: true });
      return;
    }
    if (parsed.pathname.startsWith('/internal/dedupe/') && req.method === 'POST') {
      sendJson(res, 200, { ok: true, duplicate: false });
      return;
    }
    sendJson(res, 404, { ok: false, error: 'not_found' });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  };
}

function appendBoundedLog(ref, chunk, maxChars = 64_000) {
  ref.value += chunk.toString('utf8');
  if (ref.value.length > maxChars) {
    ref.value = ref.value.slice(-maxChars);
  }
}

function attachProcessLogs(child) {
  const stdoutRef = { value: '' };
  const stderrRef = { value: '' };
  child.stdout?.on('data', chunk => appendBoundedLog(stdoutRef, chunk));
  child.stderr?.on('data', chunk => appendBoundedLog(stderrRef, chunk));
  return { stdoutRef, stderrRef };
}

function formatProcessLogs(label, logs) {
  const stdout = logs.stdoutRef.value.trim();
  const stderr = logs.stderrRef.value.trim();
  const parts = [];
  if (stdout) parts.push(`${label} stdout:\n${stdout}`);
  if (stderr) parts.push(`${label} stderr:\n${stderr}`);
  return parts.length > 0 ? `\n${parts.join('\n')}` : '';
}

function probeTemporalNamespace(port, timeoutMs) {
  return new Promise(resolve => {
    const probe = spawn(
      'temporal',
      ['operator', 'namespace', 'describe', '--address', `127.0.0.1:${port}`, '--namespace', 'default'],
      { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const logs = attachProcessLogs(probe);
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { probe.kill('SIGKILL'); } catch {}
      finish({ ok: false, detail: `probe timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref();
    probe.once('error', err => {
      finish({ ok: false, detail: err.message });
    });
    probe.once('exit', (code, signal) => {
      if (code === 0) {
        finish({ ok: true, detail: '' });
      } else {
        const msg = (logs.stderrRef.value || logs.stdoutRef.value).trim();
        finish({ ok: false, detail: `code=${code}, signal=${signal}${msg ? `: ${msg}` : ''}` });
      }
    });
  });
}

async function waitForTemporalReady(port, child, logs, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let tcpReady = false;
  let lastProbeDetail = '';
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `temporal exited early before becoming ready on port ${port} (code=${child.exitCode}, signal=${child.signalCode})${formatProcessLogs('temporal', logs)}`,
      );
    }
    if (!tcpReady) {
      tcpReady = await new Promise(resolve => {
        const sock = net.createConnection({ host: '127.0.0.1', port }, () => {
          sock.end();
          resolve(true);
        });
        sock.once('error', () => {
          sock.destroy();
          resolve(false);
        });
      });
    }
    if (tcpReady) {
      const remainingMs = Math.max(500, deadline - Date.now());
      const probe = await probeTemporalNamespace(port, Math.min(5_000, remainingMs));
      if (probe.ok) {
        if (child.exitCode === null && child.signalCode === null) return;
        throw new Error(
          `temporal exited right after readiness probe on port ${port} (code=${child.exitCode}, signal=${child.signalCode})${formatProcessLogs('temporal', logs)}`,
        );
      }
      lastProbeDetail = probe.detail;
    }
    await sleep(150);
  }
  throw new Error(
    `Timed out waiting for temporal readiness on 127.0.0.1:${port}${lastProbeDetail ? ` (last probe: ${lastProbeDetail})` : ''}${formatProcessLogs('temporal', logs)}`,
  );
}

async function waitForHealthz(baseUrl, child, logs, temporalContext, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  const formatExtra = () => {
    let detail = formatProcessLogs('flows-worker', logs);
    if (temporalContext) {
      const { child: tChild, logs: tLogs } = temporalContext;
      if (tChild.exitCode !== null || tChild.signalCode !== null) {
        detail += `\ntemporal exited (code=${tChild.exitCode}, signal=${tChild.signalCode})`;
      }
      detail += formatProcessLogs('temporal', tLogs);
    }
    return detail;
  };
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`flows-worker exited early (code=${child.exitCode}, signal=${child.signalCode}).${formatExtra()}`);
    }
    try {
      const res = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(2_000) });
      if (res.status === 200) return;
    } catch {}
    await sleep(150);
  }
  throw new Error(`Timed out waiting for ${baseUrl}/healthz.${formatExtra()}`);
}

async function spawnFlowsWorker({ workerBin, temporalPort, temporalContext, controlPlaneUrl, internalSecret, connectUrl, taskQueue }) {
  const bridgePort = await getFreePort();
  const bridgeUrl = `http://127.0.0.1:${bridgePort}`;
  const child = spawn(workerBin, [], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      RUST_LOG: 'warn',
      TEMPORAL_ADDRESS: `127.0.0.1:${temporalPort}`,
      TEMPORAL_NAMESPACE: 'default',
      TEMPORAL_TASK_QUEUE: taskQueue,
      ARCHWAY_FLOWS_BRIDGE_BIND: `127.0.0.1:${bridgePort}`,
      ARCHWAY_FLOWS_INTERNAL_SECRET: internalSecret,
      ARCHWAY_FLOWS_BRIDGE_SECRET: internalSecret,
      ARCHWAY_FLOWS_API_URL: controlPlaneUrl,
      ARCHWAY_FLOWS_SINGLE_TENANT_DEV: '1',
      ARCHWAY_FLOWS_ALLOW_IN_MEMORY_BLOBS: '1',
      ARCHWAY_FLOWS_ALLOW_IN_MEMORY_DEDUPE: '1',
      ARCHWAY_CONNECT_URL: `${connectUrl}/api/mcp`,
      ARCHWAY_CONNECT_TOKEN: MCP_TOKEN,
      ACTION_LEDGER_URL: controlPlaneUrl,
      ACTION_LEDGER_API_KEY: 'e2e-ledger-token-0123456789',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = attachProcessLogs(child);
  try {
    await waitForHealthz(bridgeUrl, child, logs, temporalContext);
    return {
      url: bridgeUrl,
      child,
      stdoutRef: logs.stdoutRef,
      stderrRef: logs.stderrRef,
      close: () => stopChild(child),
    };
  } catch (err) {
    await stopChild(child);
    throw err;
  }
}

async function main() {
  const cleanups = [];
  const registerCleanup = fn => cleanups.push(fn);

  try {
    // =========================================================================
    // Phase 1: Real commerce-mcp process in strict COMMERCE_MCP_MODE=demo
    // =========================================================================
    const demoMcp = await spawnCommerceMcp({ COMMERCE_MCP_MODE: 'demo' });
    registerCleanup(() => demoMcp.close());

    assert.equal(demoMcp.health.ok, true);
    assert.equal(demoMcp.health.mode, 'demo');
    assert.equal(demoMcp.health.demoMode, true);
    assert.equal(demoMcp.health.availableToolCount, 88);

    const demoInit = await mcpRpc(demoMcp.url, MCP_TOKEN, {
      jsonrpc: '2.0',
      id: 'phase1-init',
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'e2e-standalone-stack', version: '1.0.0' } },
    });
    assert.equal(demoInit.status, 200);
    assert.equal(demoInit.headers.get('x-archway-commerce-mode'), 'demo');
    assert.ok(demoInit.headers.get('mcp-session-id'), 'demo initialize must return mcp-session-id');
    assert.equal(demoInit.json.result.serverInfo.name, 'archway-commerce-mcp');

    const demoList = await mcpRpc(demoMcp.url, MCP_TOKEN, {
      jsonrpc: '2.0',
      id: 'phase1-list',
      method: 'tools/list',
      params: {},
    });
    assert.equal(demoList.status, 200);
    assert.equal(demoList.json.result.tools.length, 88, 'demo tools/list must advertise all 88 built-in tools');
    assert.equal(demoList.json.result._meta.mode, 'demo');
    assert.equal(demoList.json.result._meta.demoMode, true);
    assert.equal(demoList.json.result._meta.simulated, true);

    const demoTagCall = await mcpRpc(demoMcp.url, MCP_TOKEN, {
      jsonrpc: '2.0',
      id: 'phase1-call-tag',
      method: 'tools/call',
      params: {
        name: 'shopify_add_order_tag',
        arguments: { order_id: '5678901234', tag: 'demo-e2e-tag' },
      },
    });
    assert.equal(demoTagCall.status, 200);
    assert.equal(demoTagCall.json.result.isError, false);
    assert.equal(demoTagCall.json.result.structuredContent.applied, true);
    assert.equal(demoTagCall.json.result._meta?.simulated, true, 'demo tools/call must mark _meta.simulated === true');
    assert.equal(demoTagCall.json.result._meta?.mode, 'demo');
    console.log('PASS Phase 1: real commerce-mcp (COMMERCE_MCP_MODE=demo) — 88 tools, _meta={mode:demo,demoMode:true,simulated:true}, shopify_add_order_tag _meta.simulated=true');

    // =========================================================================
    // Phase 2: Strict mock providers + real commerce-mcp (live, Shopify-only)
    // =========================================================================
    const mockProviders = await startMockProvidersServer();
    registerCleanup(() => mockProviders.close());

    const shopifyOnlyMcp = await spawnCommerceMcp({
      COMMERCE_MCP_MODE: 'live',
      SHOPIFY_SHOP_DOMAIN: 'e2e-store.myshopify.com',
      SHOPIFY_ACCESS_TOKEN: MOCK_TOKENS.shopify,
      SHOPIFY_API_VERSION: '2026-10',
      SHOPIFY_API_BASE_URL: `${mockProviders.url}/shopify`,
    });
    registerCleanup(() => shopifyOnlyMcp.close());

    assert.equal(shopifyOnlyMcp.health.mode, 'live');
    assert.equal(shopifyOnlyMcp.health.demoMode, false);
    assert.equal(shopifyOnlyMcp.health.availableToolCount, 26);
    assert.deepEqual(shopifyOnlyMcp.health.configuredProviders, ['shopify']);

    const shopifyOnlyList = await mcpRpc(shopifyOnlyMcp.url, MCP_TOKEN, {
      jsonrpc: '2.0',
      id: 'phase2-list',
      method: 'tools/list',
      params: {},
    });
    assert.equal(shopifyOnlyList.status, 200);
    assert.equal(shopifyOnlyList.headers.get('x-archway-commerce-mode'), 'live');
    assert.equal(shopifyOnlyList.json.result.tools.length, 26, 'Shopify-only live mode must advertise exactly 26 tools');
    assert.ok(
      shopifyOnlyList.json.result.tools.every(t => t.name.startsWith('shopify_') && t._meta?.connectorSlug === 'shopify'),
      'Shopify-only live tools/list must contain only Shopify tools',
    );
    assert.equal(shopifyOnlyList.json.result._meta.mode, 'live');
    assert.equal(shopifyOnlyList.json.result._meta.demoMode, false);
    assert.equal(shopifyOnlyList.json.result._meta.simulated, false);

    const unconfiguredSlack = await mcpRpc(shopifyOnlyMcp.url, MCP_TOKEN, {
      jsonrpc: '2.0',
      id: 'phase2-slack-unconfigured',
      method: 'tools/call',
      params: {
        name: 'slack_post_message',
        arguments: { channel: '#ops', text: 'must fail closed' },
      },
    });
    assert.equal(unconfiguredSlack.status, 200);
    assert.equal(unconfiguredSlack.json.result.isError, true);
    const slackErr = JSON.parse(unconfiguredSlack.json.result.content[0].text);
    assert.equal(slackErr.code, 'PROVIDER_UNCONFIGURED');
    assert.equal(slackErr.provider, 'slack');
    assert.equal(mockProviders.calls.slack.length, 0);

    const liveShopifyGet = await mcpRpc(shopifyOnlyMcp.url, MCP_TOKEN, {
      jsonrpc: '2.0',
      id: 'phase2-shopify-get',
      method: 'tools/call',
      params: {
        name: 'shopify_get_order',
        arguments: { order_id: 'gid://shopify/Order/5678901234' },
      },
    });
    assert.equal(liveShopifyGet.status, 200);
    assert.equal(liveShopifyGet.json.result.isError, false);
    assert.equal(liveShopifyGet.json.result._meta, undefined, 'live tools/call must not attach simulated _meta');
    assert.equal(liveShopifyGet.json.result.structuredContent.total_cents, 61000);
    assert.equal(mockProviders.calls.shopify.length, 1);

    await shopifyOnlyMcp.close();
    console.log('PASS Phase 2: real commerce-mcp (COMMERCE_MCP_MODE=live, Shopify-only) — 26 Shopify tools, _meta={mode:live,demoMode:false,simulated:false}, slack_post_message fails closed (PROVIDER_UNCONFIGURED)');

    // =========================================================================
    // Phase 3: Real commerce-mcp (live, all 7 standalone providers) + all 10
    // shipped examples/standalone/*.flow.json digest parity & live tool calls
    // =========================================================================
    const liveAllMcp = await spawnCommerceMcp({
      COMMERCE_MCP_MODE: 'live',
      SHOPIFY_SHOP_DOMAIN: 'e2e-store.myshopify.com',
      SHOPIFY_ACCESS_TOKEN: MOCK_TOKENS.shopify,
      SHOPIFY_API_VERSION: '2026-10',
      SHOPIFY_API_BASE_URL: `${mockProviders.url}/shopify`,
      SLACK_BOT_TOKEN: MOCK_TOKENS.slack,
      SLACK_API_BASE_URL: `${mockProviders.url}/slack`,
      GORGIAS_DOMAIN: 'e2e-shop',
      GORGIAS_EMAIL: MOCK_TOKENS.gorgiasEmail,
      GORGIAS_API_KEY: MOCK_TOKENS.gorgiasKey,
      GORGIAS_API_BASE_URL: `${mockProviders.url}/gorgias`,
      KLAVIYO_API_KEY: MOCK_TOKENS.klaviyo,
      KLAVIYO_API_BASE_URL: `${mockProviders.url}/klaviyo`,
      LOOP_RETURNS_API_KEY: MOCK_TOKENS.loop,
      LOOP_RETURNS_API_BASE_URL: `${mockProviders.url}/loop`,
      RECHARGE_API_TOKEN: MOCK_TOKENS.recharge,
      RECHARGE_API_BASE_URL: `${mockProviders.url}/recharge`,
      RESEND_API_KEY: MOCK_TOKENS.resend,
      RESEND_API_BASE_URL: `${mockProviders.url}/resend`,
    });
    registerCleanup(() => liveAllMcp.close());

    assert.equal(liveAllMcp.health.mode, 'live');
    assert.equal(liveAllMcp.health.demoMode, false);
    assert.equal(liveAllMcp.health.availableToolCount, 41);

    const liveAllList = await mcpRpc(liveAllMcp.url, MCP_TOKEN, {
      jsonrpc: '2.0',
      id: 'phase3-list',
      method: 'tools/list',
      params: {},
    });
    assert.equal(liveAllList.status, 200);
    assert.equal(liveAllList.json.result.tools.length, 41);
    assert.equal(liveAllList.json.result._meta.mode, 'live');
    assert.equal(liveAllList.json.result._meta.demoMode, false);
    assert.equal(liveAllList.json.result._meta.simulated, false);

    const liveDigests = new Map(
      liveAllList.json.result.tools.map(tool => [tool.name, tool._meta?.digest]),
    );

    let verifiedPinCount = 0;
    let unknownToolCount = 0;
    let digestDriftCount = 0;
    for (const [filename, filePath] of STANDALONE_EXAMPLE_FILES) {
      const def = JSON.parse(readFileSync(filePath, 'utf8'));
      const pins = collectToolPins(def);
      assert.ok(pins.length > 0, `${filename} must contain pinned MCP tools`);
      for (const pin of pins) {
        verifiedPinCount += 1;
        if (!liveDigests.has(pin.tool)) {
          unknownToolCount += 1;
          throw new Error(`UNKNOWN_TOOL in ${filename} (${pin.nodeId}): ${pin.tool}`);
        }
        const liveDigest = liveDigests.get(pin.tool);
        if (pin.schemaHash !== liveDigest) {
          digestDriftCount += 1;
          throw new Error(
            `SCHEMA_HASH_DRIFT in ${filename} (${pin.nodeId} -> ${pin.tool}): file=${pin.schemaHash} live=${liveDigest}`,
          );
        }
      }
    }
    assert.equal(unknownToolCount, 0);
    assert.equal(digestDriftCount, 0);

    // Exercise live cross-process calls across all 7 configured mock providers
    const providerSmokeCalls = [
      ['shopify_add_order_tag', { order_id: 'gid://shopify/Order/5678901234', tag: 'phase3-live-tag' }],
      ['slack_post_message', { channel: '#ops-orders', text: 'Phase 3 live check' }],
      ['gorgias_create_ticket', { customer_email: 'buyer@shop.test', subject: 'Phase 3 ticket', body: 'Live E2E body' }],
      ['klaviyo_track_event', { profile_id: 'buyer@shop.test', metric_name: 'Phase3LiveCheck', event_id: 'evt_p3_1' }],
      ['loop_returns_get_return', { return_id: '987654' }],
      ['recharge_get_subscription', { subscription_id: '88001122' }],
      ['resend_send_email', { from: 'ops@e2e.test', to: 'buyer@shop.test', subject: 'Phase 3', text: 'Live E2E' }],
    ];
    for (const [toolName, toolArgs] of providerSmokeCalls) {
      const res = await mcpRpc(liveAllMcp.url, MCP_TOKEN, {
        jsonrpc: '2.0',
        id: `phase3-call-${toolName}`,
        method: 'tools/call',
        params: { name: toolName, arguments: toolArgs },
      });
      assert.equal(res.status, 200, `${toolName} HTTP status`);
      assert.equal(res.json.result.isError, false, `${toolName} failed: ${JSON.stringify(res.json.result)}`);
      assert.equal(res.json.result._meta, undefined, `${toolName} live call must not have simulated _meta`);
    }
    assert.ok(mockProviders.calls.shopify.some(c => c.query.includes('mutation TagsAdd') && c.variables.tags?.[0] === 'phase3-live-tag'));
    assert.equal(mockProviders.calls.slack.length, 1);
    assert.equal(mockProviders.calls.gorgias.length, 1);
    assert.equal(mockProviders.calls.klaviyo.length, 1);
    assert.equal(mockProviders.calls.loop.length, 1);
    assert.equal(mockProviders.calls.recharge.length, 1);
    assert.equal(mockProviders.calls.resend.length, 1);

    console.log(
      `PASS Phase 3: real commerce-mcp (COMMERCE_MCP_MODE=live, 7 providers / 41 tools) — 10/10 examples/standalone/*.flow.json verified (${verifiedPinCount} pins, 0 UNKNOWN_TOOL, 0 digest drift) + 7/7 live provider calls`,
    );

    // =========================================================================
    // Phase 4: Real Temporal + Rust flows-worker (when FLOWS_WORKER_BIN & temporal available)
    // =========================================================================
    const workerBin = process.env.FLOWS_WORKER_BIN?.trim();
    const hasTemporalCli = spawnSync('temporal', ['--version'], { stdio: 'ignore' }).status === 0;
    const requirePhase4 = process.env.FLOWS_REQUIRE_PHASE4 === '1';

    if (!workerBin || !existsSync(workerBin) || !hasTemporalCli) {
      const reasons = [];
      if (!workerBin) reasons.push('FLOWS_WORKER_BIN is not set');
      else if (!existsSync(workerBin)) reasons.push(`FLOWS_WORKER_BIN not found at ${workerBin}`);
      if (!hasTemporalCli) reasons.push('`temporal` CLI is not on PATH');
      if (requirePhase4) {
        throw new Error(`FAIL Phase 4 (FLOWS_REQUIRE_PHASE4=1): ${reasons.join('; ')}`);
      }
      console.log(`SKIP Phase 4 (real Temporal + Rust flows-worker): ${reasons.join('; ')}`);
      return;
    }

    const temporalPort = await getFreePort();
    const temporalChild = spawn(
      'temporal',
      ['server', 'start-dev', '--ip', '127.0.0.1', '--port', String(temporalPort), '--headless', '--log-level', 'error'],
      { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const temporalLogs = attachProcessLogs(temporalChild);
    const temporalContext = { child: temporalChild, logs: temporalLogs };
    registerCleanup(() => stopChild(temporalChild));
    await waitForTemporalReady(temporalPort, temporalChild, temporalLogs);

    const controlPlane = await startControlPlaneStub();
    registerCleanup(() => controlPlane.close());

    const internalSecret = 'e2e-internal-bridge-secret-0123456789abcdef';
    const orgId = 'org_e2e_standalone';

    const liveWorker = await spawnFlowsWorker({
      workerBin,
      temporalPort,
      temporalContext,
      controlPlaneUrl: controlPlane.url,
      internalSecret,
      connectUrl: liveAllMcp.url,
      taskQueue: `archway-flows-e2e-live-${randomUUID().slice(0, 8)}`,
    });
    registerCleanup(() => liveWorker.close());

    const liveBridgeTools = await signedBridgePost(liveWorker.url, internalSecret, orgId, '/connect/tools', {
      orgId,
      connectProfileSlug: 'store-primary',
    });
    assert.equal(liveBridgeTools.status, 200, `live bridge /connect/tools failed: ${liveBridgeTools.text}`);
    assert.equal(liveBridgeTools.json.ok, true);
    assert.equal(liveBridgeTools.json.liveAvailable, true);
    assert.equal(liveBridgeTools.json.demoMode, false, 'live flows-worker bridge discovery must report demoMode: false');
    assert.equal(liveBridgeTools.json.runtimeMode, 'live', 'live flows-worker bridge discovery must report runtimeMode: "live"');
    assert.equal(liveBridgeTools.json.tools.length, 41);

    const demoWorker = await spawnFlowsWorker({
      workerBin,
      temporalPort,
      temporalContext,
      controlPlaneUrl: controlPlane.url,
      internalSecret,
      connectUrl: demoMcp.url,
      taskQueue: `archway-flows-e2e-demo-${randomUUID().slice(0, 8)}`,
    });
    registerCleanup(() => demoWorker.close());

    const demoBridgeTools = await signedBridgePost(demoWorker.url, internalSecret, orgId, '/connect/tools', {
      orgId,
      connectProfileSlug: 'store-primary',
    });
    assert.equal(demoBridgeTools.status, 200, `demo bridge /connect/tools failed: ${demoBridgeTools.text}`);
    assert.equal(demoBridgeTools.json.ok, true);
    assert.equal(demoBridgeTools.json.liveAvailable, true);
    assert.equal(demoBridgeTools.json.demoMode, true, 'demo flows-worker bridge discovery must report demoMode: true');
    assert.equal(demoBridgeTools.json.runtimeMode, 'demo', 'demo flows-worker bridge discovery must report runtimeMode: "demo"');
    assert.equal(demoBridgeTools.json.tools.length, 88);

    // Execute actual shipped examples/standalone/shopify-webhook-vip-order-tag.flow.json unchanged
    // through REAL Rust flows-worker Temporal FlowRun -> REAL Node commerce-mcp -> mock Shopify GraphQL
    mockProviders.calls.shopify.length = 0;
    const vipFlowDef = JSON.parse(
      readFileSync(path.join(ROOT, 'examples', 'standalone', 'shopify-webhook-vip-order-tag.flow.json'), 'utf8'),
    );
    const workflowId = `e2e-vip-order-tag-${randomUUID().slice(0, 8)}`;
    const runRecordId = `run_${randomUUID().slice(0, 8)}`;
    const startSync = await signedBridgePost(liveWorker.url, internalSecret, orgId, '/workflows/start-sync', {
      workflowId,
      orgId,
      flowSlug: vipFlowDef.slug,
      flowVersionId: 'fv_e2e_v1',
      runRecordId,
      definition: vipFlowDef,
      event: {
        provider: 'shopify',
        eventType: 'orders/paid',
        deliveryId: `del_${workflowId}`,
        verified: true,
        receivedAt: '2026-01-01T00:00:00.000Z',
        payload: {
          id: 5678901234,
          admin_graphql_api_id: 'gid://shopify/Order/5678901234',
          name: '#4821',
          order_number: 4821,
          total_price: '610.00',
          currency: 'USD',
          email: 'buyer@shop.test',
          financial_status: 'paid',
        },
      },
      timeoutMs: 25_000,
    });
    assert.equal(startSync.status, 200, `flows-worker /workflows/start-sync failed: ${startSync.text}`);
    assert.equal(startSync.json.runStatus, 'succeeded', `FlowRun did not succeed: ${startSync.text}`);

    const tagsAddCalls = mockProviders.calls.shopify.filter(c => c.query.includes('mutation TagsAdd'));
    assert.equal(tagsAddCalls.length, 1, `expected exactly 1 TagsAdd mutation, got ${JSON.stringify(tagsAddCalls)}`);
    assert.equal(tagsAddCalls[0].variables.id, 'gid://shopify/Order/5678901234');
    assert.deepEqual(tagsAddCalls[0].variables.tags, ['spend-platinum']);

    console.log(
      'PASS Phase 4: real Temporal + Rust flows-worker bridge discovery (live/demo) + real FlowRun execution of examples/standalone/shopify-webhook-vip-order-tag.flow.json -> commerce-mcp -> Shopify tagsAdd(gid://shopify/Order/5678901234, ["spend-platinum"])',
    );
  } finally {
    for (const cleanup of cleanups.reverse()) {
      try { await cleanup(); } catch {}
    }
  }
}

await main();
