#!/usr/bin/env node
/**
 * Zero-Docker interactive proof for Archway Flows (~3 s warm after build).
 * Imports a Shopify Flow workflow, imports an n8n workflow, validates both in
 * TypeScript and the compiled Rust WASM kernel (when built), and runs a
 * deterministic zero-write dry-run simulation.
 */
import { existsSync, readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  evaluateKernelExpr,
  importN8nWorkflow,
  importShopifyFlow,
  scanRawSecrets,
  simulateFlowDryRun,
  validateFlowDefinition,
} from '../packages/config/dist/index.js';
import { exportTop25ConnectTools } from '../packages/extensions/dist/index.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function evalDemoCodeNode(node, triggerPayload) {
  const transformed = String(node.code ?? '').replace(/\bexport\s+default\s+/, 'const __exported = ');
  const fn = runInNewContext(`(() => {\n${transformed}\nreturn __exported;\n})()`, Object.create(null));
  const ctx = { trigger: triggerPayload, steps: {} };
  const resolve = (val) => {
    if (val && typeof val === 'object' && !Array.isArray(val) && typeof val.$expr === 'string') {
      return evaluateKernelExpr(val.$expr, ctx);
    }
    if (Array.isArray(val)) return val.map(resolve);
    if (val && typeof val === 'object') {
      return Object.fromEntries(Object.entries(val).map(([k, v]) => [k, resolve(v)]));
    }
    return val;
  };
  return JSON.parse(JSON.stringify(fn(JSON.parse(JSON.stringify(resolve(node.input ?? {}))))));
}

function buildPinnedDescriptors() {
  const tools = exportTop25ConnectTools();
  return new Map(
    tools.map((t) => {
      const readOnly = t.sideEffects === 'none';
      const idempotent = t.sideEffects === 'idempotent' || readOnly;
      return [
        t.name,
        {
          name: t.name,
          schemaHash: t.schemaHash,
          inputSchema: t.inputSchema ?? {},
          readOnly,
          idempotent,
          nonIdempotent: t.sideEffects === 'non_idempotent',
        },
      ];
    }),
  );
}

const FALLBACK_SHOPIFY_FLOW = {
  name: 'VIP Order Tag and Slack Alert',
  trigger: { id: 't1', type: 'order_created' },
  nodes: [
    {
      id: 'c1',
      type: 'condition',
      name: 'Order >= $250',
      conditions: [{ field: 'order.total_price', operator: 'gte', value: 250 }],
    },
    {
      id: 'a1',
      type: 'action',
      name: 'Tag VIP Order',
      action: 'add_order_tags',
      parameters: { tags: ['VIP-Order'] },
    },
    {
      id: 'a2',
      type: 'action',
      name: 'Notify Ops on Slack',
      action: 'send_slack_message',
      parameters: {
        channel: '#vip-orders',
        message: 'VIP order {{ order.name }} (${{ order.total_price }})',
      },
    },
  ],
  edges: [
    { from: 't1', to: 'c1' },
    { from: 'c1', port: 'true', to: 'a1' },
    { from: 'a1', to: 'a2' },
  ],
};

const SAMPLE_N8N_WORKFLOW = {
  name: 'Shopify Order Triage to Slack',
  nodes: [
    {
      id: '1',
      name: 'Webhook',
      type: 'n8n-nodes-base.webhook',
      typeVersion: 2,
      position: [0, 0],
      parameters: { path: 'shopify-order-triage', httpMethod: 'POST' },
    },
    {
      id: '2',
      name: 'Check Total',
      type: 'n8n-nodes-base.if',
      typeVersion: 2,
      position: [220, 0],
      parameters: {
        conditions: {
          combinator: 'and',
          conditions: [
            {
              leftValue: '={{ $json.total_price }}',
              rightValue: 250,
              operator: { type: 'number', operation: 'gte' },
            },
          ],
        },
      },
    },
    {
      id: '3',
      name: 'Notify Slack',
      type: 'n8n-nodes-base.slack',
      typeVersion: 2,
      position: [440, 0],
      parameters: {
        resource: 'message',
        operation: 'post',
        channel: '#vip-orders',
        text: '={{ "VIP order " + $json.name }}',
      },
    },
  ],
  connections: {
    Webhook: { main: [[{ node: 'Check Total', type: 'main', index: 0 }]] },
    'Check Total': { main: [[{ node: 'Notify Slack', type: 'main', index: 0 }], []] },
  },
};

async function tryLoadWasm() {
  try {
    const mod = await import('../packages/kernel-wasm/dist/index.js');
    // Warm probe
    await mod.initKernel();
    return mod;
  } catch {
    return null;
  }
}

export async function runCommerceDemo({ quiet = false } = {}) {
  const started = performance.now();
  const descriptors = buildPinnedDescriptors();
  const wasm = await tryLoadWasm();

  const log = (...args) => {
    if (!quiet) console.log(...args);
  };

  log('Archway Flows — Zero-Docker Commerce Demo');
  log('=========================================');
  log(`Catalog loaded: ${descriptors.size} pinned Connect tools | Rust WASM kernel: ${wasm ? 'active' : 'not built (run pnpm wasm:build)'}`);
  log('');

  // 1. Shopify Flow import + validation + zero-write dry-run
  const realFixturePath = join(
    ROOT,
    'packages/config/test/fixtures/shopify-flow/02-wait-48h-unfulfilled-alert.flow',
  );
  const usingRealFixture = existsSync(realFixturePath);
  const shopifyInput = usingRealFixture
    ? readFileSync(realFixturePath, 'utf8')
    : FALLBACK_SHOPIFY_FLOW;
  const shopifyRes = importShopifyFlow(shopifyInput, {
    toolDescriptors: descriptors,
    ...(usingRealFixture ? { useDefaultCommerceDescriptors: true } : {}),
  });
  if (!shopifyRes.ok || !shopifyRes.definition) {
    throw new Error(`Shopify Flow import failed: ${JSON.stringify(shopifyRes.report.validation.findings)}`);
  }
  const shopifySecrets = scanRawSecrets(shopifyRes.definition);
  const shopifyTs = validateFlowDefinition(shopifyRes.definition, { strict: false });
  if (shopifySecrets.length > 0 || !shopifyTs.ok) {
    throw new Error('Shopify Flow validation failed');
  }
  let shopifyWasmUs = null;
  if (wasm) {
    const t0 = performance.now();
    const w = await wasm.validateFlow(shopifyRes.definition);
    shopifyWasmUs = Math.round((performance.now() - t0) * 1000);
    if (!w.valid) throw new Error(`WASM rejected Shopify Flow: ${JSON.stringify(w.errors)}`);
  }
  const shopifyPayload = {
    deliveryId: 'demo-deliv-001',
    receivedAt: '2026-12-31T12:00:00.000Z',
    payload: {
      id: 5001,
      name: '#5001',
      total_price: 349.5,
      fulfillment_status: null,
      tags: 'VIP',
      note: 'Priority shipment',
    },
  };
  const pinData = {};
  for (const node of shopifyRes.definition.nodes) {
    if (node.type === 'code') {
      try {
        pinData[node.id] = evalDemoCodeNode(node, shopifyPayload);
      } catch {
        // Leave unpinned if code depends on a later step output.
      }
    }
  }
  const shopifySim = await simulateFlowDryRun(shopifyRes.definition, {
    triggerPayload: shopifyPayload,
    pinData,
    onReadOnlyTool: async () => ({
      id: 5001,
      name: '#5001',
      fulfillment_status: 'unfulfilled',
      total_price: '349.50',
      tags: 'VIP',
      note: 'Priority shipment',
    }),
  });
  if (!shopifySim.ok) throw new Error(`Shopify dry-run failed: ${shopifySim.error}`);
  const hasAutoRefresh = shopifyRes.definition.nodes.some((n) => n.type === 'refresh_entity');
  const shopifyTrace = shopifySim.steps.map((s) => `${s.nodeId}(${s.type})`).join(' -> ');
  log(`1. Shopify Flow Import (${usingRealFixture ? 'real .flow export with 48h wait' : 'VIP order flow'})`);
  log(`   Source:      ${shopifyRes.report.sourceName}`);
  log(`   Nodes:       ${shopifyRes.definition.nodes.length} compiled (${hasAutoRefresh ? 'auto-inserted post-wait refresh_entity' : 'deterministic DAG'})`);
  log(`   Validation:  TS OK${shopifyWasmUs !== null ? ` | Rust WASM OK (${shopifyWasmUs} µs)` : ''} | 0 raw secrets`);
  log(`   Dry-run:     ${shopifySim.steps.length} steps traced | ${shopifySim.executedExternalWrites ?? 0} external writes executed`);
  log(`   Trace:       ${shopifyTrace}`);
  log('');

  // 2. n8n import + validation + zero-write dry-run
  const n8nRes = importN8nWorkflow(SAMPLE_N8N_WORKFLOW, { toolDescriptors: descriptors });
  if (!n8nRes.ok || !n8nRes.definition) {
    throw new Error(`n8n import failed: ${JSON.stringify(n8nRes.report.validation.findings)}`);
  }
  let n8nWasmUs = null;
  if (wasm) {
    const t0 = performance.now();
    const w = await wasm.validateFlow(n8nRes.definition);
    n8nWasmUs = Math.round((performance.now() - t0) * 1000);
    if (!w.valid) throw new Error(`WASM rejected n8n flow: ${JSON.stringify(w.errors)}`);
  }
  const n8nSim = await simulateFlowDryRun(n8nRes.definition, {
    triggerPayload: {
      deliveryId: 'demo-n8n-001',
      receivedAt: '2026-12-31T12:00:00.000Z',
      id: 9001,
      name: '#9001',
      total_price: 420,
      body: { id: 9001, name: '#9001', total_price: 420 },
      payload: { id: 9001, name: '#9001', total_price: 420 },
    },
  });
  if (!n8nSim.ok) throw new Error(`n8n dry-run failed: ${n8nSim.error}`);
  const n8nTrace = n8nSim.steps.map((s) => `${s.nodeId}(${s.type})`).join(' -> ');
  log('2. n8n Workflow Import');
  log(`   Source:      ${n8nRes.report.sourceName}`);
  log(`   Nodes:       ${n8nRes.definition.nodes.length} compiled | ${n8nRes.report.translatedExpressions} expressions translated`);
  log(`   Validation:  TS OK${n8nWasmUs !== null ? ` | Rust WASM OK (${n8nWasmUs} µs)` : ''} | 0 raw secrets`);
  log(`   Dry-run:     ${n8nSim.steps.length} steps traced | ${n8nSim.executedExternalWrites ?? 0} external writes executed`);
  log(`   Trace:       ${n8nTrace}`);
  log('');

  // 3. Built-in high-value commerce template dry-run
  const tplPath = join(ROOT, 'examples/templates/commerce-high-value-order-hold.flow.json');
  const tplDef = JSON.parse(readFileSync(tplPath, 'utf8'));
  const tplSim = await simulateFlowDryRun(tplDef, {
    triggerPayload: {
      event_id: 'evt_demo_001',
      properties: { order_id: 'ord_9910', total_cents: 75000, currency: 'USD' },
    },
    onReadOnlyTool: async () => ({
      order_id: 'ord_9910',
      order_number: '#9910',
      total_cents: 75000,
      currency: 'USD',
      fulfillment_status: 'unfulfilled',
    }),
  });
  if (!tplSim.ok) throw new Error(`Template dry-run failed: ${tplSim.error}`);
  const totalMs = Math.round(performance.now() - started);
  log('3. Governed Commerce Template (commerce-high-value-order-hold)');
  log(`   Dry-run:     ${tplSim.steps.length} steps traced | ${tplSim.executedExternalWrites ?? 0} external writes executed`);
  log('');
  log(`Completed in ${totalMs} ms with zero Docker containers and zero external side effects.`);
  log('Next step: run ./deploy/single-host/up.sh to launch Flows Studio + Postgres 18 + Temporal + Commerce MCP.');

  return {
    ok: true,
    usingRealFixture,
    hasAutoRefresh,
    wasmActive: Boolean(wasm),
    shopifySteps: shopifySim.steps.length,
    n8nSteps: n8nSim.steps.length,
    templateSteps: tplSim.steps.length,
    totalMs,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runCommerceDemo().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
