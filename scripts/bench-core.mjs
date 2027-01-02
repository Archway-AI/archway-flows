#!/usr/bin/env node
/**
 * Deterministic core performance benchmark suite for Archway Flows.
 * Zero external network dependencies. Supports `--json` for machine-readable output.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_DIST = path.join(ROOT, 'packages', 'config', 'dist', 'index.js');
const EXTENSIONS_DIST = path.join(ROOT, 'packages', 'extensions', 'dist', 'index.js');
const WASM_DIST = path.join(ROOT, 'packages', 'kernel-wasm', 'dist', 'index.js');
const EXAMPLES_DIR = path.join(ROOT, 'examples');
const CORPUS_DIR = path.join(EXAMPLES_DIR, 'migration-corpus');

const JSON_MODE = process.argv.includes('--json');

function round(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  const idx = Math.max(0, Math.min(sorted.length - 1, rank));
  return sorted[idx];
}

function summarizeSamplesMs(samplesMs, unitDivisor = 1) {
  const scaled = samplesMs.map((ms) => ms / unitDivisor).sort((a, b) => a - b);
  const sum = scaled.reduce((acc, v) => acc + v, 0);
  const meanMs = scaled.length > 0 ? sum / scaled.length : 0;
  const p50Ms = percentile(scaled, 50);
  const p95Ms = percentile(scaled, 95);
  const p99Ms = percentile(scaled, 99);
  const minMs = scaled[0] ?? 0;
  const maxMs = scaled[scaled.length - 1] ?? 0;
  const opsPerSec = meanMs > 0 ? 1000 / meanMs : 0;
  return {
    iterations: samplesMs.length,
    minMs: round(minMs, 4),
    p50Ms: round(p50Ms, 4),
    p95Ms: round(p95Ms, 4),
    p99Ms: round(p99Ms, 4),
    maxMs: round(maxMs, 4),
    meanMs: round(meanMs, 4),
    opsPerSec: round(opsPerSec, 1),
  };
}

function listFlowJsonFiles(dir) {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.flow.json'))
    .sort()
    .map((name) => path.join(dir, name));
}

function loadAllExampleFlows() {
  const files = [
    ...listFlowJsonFiles(EXAMPLES_DIR),
    ...listFlowJsonFiles(path.join(EXAMPLES_DIR, 'extensions')),
    ...listFlowJsonFiles(path.join(EXAMPLES_DIR, 'standalone')),
    ...listFlowJsonFiles(path.join(EXAMPLES_DIR, 'templates')),
  ];
  return files.map((file) => ({
    relPath: path.relative(ROOT, file),
    flow: JSON.parse(readFileSync(file, 'utf8')),
  }));
}

function buildForEach250Fixture() {
  const items = [];
  for (let i = 0; i < 250; i++) {
    items.push({
      id: `line_${i + 1}`,
      sku: `  sku-${String(i + 1001)}  `,
      title: `Merino  Commerce  Item  #${i + 1}`,
      unit_price: `${(19 + (i % 40)).toFixed(2)}`,
      quantity: (i % 4) + 1,
      tags: i % 5 === 0 ? ['VIP', 'express', 'seasonal'] : ['standard', 'online'],
    });
  }
  const expressions = [
    "concat('line:', trigger.order_id, ':', loop.item.sku, ':', loop.index)",
    "concat(upper(trim(loop.item.sku)), ' - ', replace(loop.item.title, '  ', ' '))",
    'round(mul(parse_float(loop.item.unit_price), loop.item.quantity), 2)',
    "contains(lower(join(loop.item.tags, ',')), 'vip')",
  ];
  return {
    orderId: '820982911946154501',
    items,
    expressions,
  };
}

function buildShopifyOrder250Workflow(forEachFixture) {
  return {
    schema: 'archway.flows.definition.v1',
    slug: 'bench-shopify-order-250-loop',
    title: 'Shopify 250-line order enrichment and VIP tagging benchmark',
    tenant: {
      connectProfileSlug: 'store-primary',
      consentPolicy: { cancelOnWithdrawal: true },
    },
    trigger: {
      id: 'on_shopify_order_created',
      type: 'webhook',
      provider: 'shopify',
      eventTypes: ['orders/create'],
    },
    nodes: [
      {
        id: 'extract_order',
        type: 'transform',
        output: {
          order_id: { $expr: 'str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))' },
          line_count: { $expr: 'len(trigger.payload.line_items)' },
        },
      },
      {
        id: 'process_line_items',
        type: 'for_each',
        items: { $expr: 'trigger.payload.line_items' },
        maxItems: 250,
        batchSize: 50,
        maxConcurrency: 5,
        body: {
          entry: 'normalize_line',
          nodes: [
            {
              id: 'normalize_line',
              type: 'transform',
              output: {
                line_key: { $expr: "concat('line:', trigger.payload.id, ':', trim(loop.item.sku), ':', loop.index)" },
                display_label: { $expr: "concat(upper(trim(loop.item.sku)), ' - ', replace(loop.item.title, '  ', ' '))" },
                line_total: { $expr: 'round(mul(parse_float(loop.item.unit_price), loop.item.quantity), 2)' },
                is_vip: { $expr: "contains(lower(join(loop.item.tags, ',')), 'vip')" },
              },
            },
            {
              id: 'is_vip_line',
              type: 'branch',
              condition: {
                op: 'eq',
                path: 'steps.normalize_line.output.is_vip',
                value: true,
              },
            },
            {
              id: 'tag_vip_line',
              type: 'connect_tool',
              tool: 'shopify_add_order_tag',
              schemaHash: 'sha256:91aeab8a6516ba370dd00a1ff51a7d950b95b776f4d0b94c6e8df932da0b76ae',
              sideEffects: 'idempotent',
              args: {
                order_id: { $expr: 'steps.extract_order.output.order_id' },
                tag: { $expr: "concat('vip-', upper(trim(loop.item.sku)))" },
              },
            },
            {
              id: 'skip_standard_line',
              type: 'noop',
            },
          ],
          edges: [
            { from: 'normalize_line', port: 'out', to: 'is_vip_line' },
            { from: 'is_vip_line', port: 'true', to: 'tag_vip_line' },
            { from: 'is_vip_line', port: 'false', to: 'skip_standard_line' },
          ],
        },
      },
      {
        id: 'summarize_order',
        type: 'transform',
        output: {
          order_id: { $expr: 'steps.extract_order.output.order_id' },
          processed_count: { $expr: 'steps.process_line_items.output.count' },
          batch_count: { $expr: 'steps.process_line_items.output.batchCount' },
        },
      },
    ],
    edges: [
      { from: 'on_shopify_order_created', port: 'out', to: 'extract_order' },
      { from: 'extract_order', port: 'out', to: 'process_line_items' },
      { from: 'process_line_items', port: 'after_loop', to: 'summarize_order' },
    ],
    pinData: {
      on_shopify_order_created: {
        provider: 'shopify',
        eventType: 'orders/create',
        deliveryId: 'del_bench_250',
        verified: true,
        receivedAt: '2026-01-01T00:00:00.000Z',
        payload: {
          id: forEachFixture.orderId,
          admin_graphql_api_id: `gid://shopify/Order/${forEachFixture.orderId}`,
          order_number: 90250,
          currency: 'USD',
          line_items: forEachFixture.items,
        },
      },
    },
  };
}

function buildPinnedDescriptors(exportTop25ConnectTools) {
  const tools = exportTop25ConnectTools();
  return new Map(
    tools.map((tool) => {
      const readOnly = tool.sideEffects === 'none';
      const idempotent = tool.sideEffects === 'idempotent' || readOnly;
      return [
        tool.name,
        {
          name: tool.name,
          schemaHash: tool.schemaHash,
          inputSchema: tool.inputSchema ?? {},
          ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
          readOnly,
          idempotent,
          nonIdempotent: tool.sideEffects === 'non_idempotent',
        },
      ];
    }),
  );
}

function loadMigrationCorpusFixtures() {
  const manifest = JSON.parse(readFileSync(path.join(CORPUS_DIR, 'manifest.json'), 'utf8'));
  return manifest.fixtures.map((entry) => {
    const absPath = path.join(CORPUS_DIR, entry.file);
    if (entry.source === 'shopify-flow') {
      return {
        id: entry.id,
        source: 'shopify-flow',
        bytes: new Uint8Array(readFileSync(absPath)),
      };
    }
    return {
      id: entry.id,
      source: 'n8n',
      rawJson: JSON.parse(readFileSync(absPath, 'utf8')),
    };
  });
}

function buildDiffPairs() {
  const holdFlow = JSON.parse(
    readFileSync(path.join(EXAMPLES_DIR, 'standalone', 'shopify-webhook-high-value-hold-slack.flow.json'), 'utf8'),
  );
  const holdAfter = structuredClone(holdFlow);
  holdAfter.ui = { positions: { on_shopify_order_created: { x: 80, y: 120 }, get_order: { x: 380, y: 120 } } };
  holdAfter.trigger.eventTypes = ['orders/create', 'orders/updated'];
  const getOrderNode = holdAfter.nodes.find((n) => n.id === 'get_order');
  if (getOrderNode) getOrderNode.schemaHash = `sha256:${'f'.repeat(64)}`;
  holdAfter.nodes.push({
    id: 'emit_erp_webhook',
    type: 'http_request',
    method: 'POST',
    url: 'https://erp.example/orders/hold',
  });
  holdAfter.edges.push({ from: 'get_order', port: 'out', to: 'emit_erp_webhook' });

  const estateFlow = JSON.parse(
    readFileSync(path.join(EXAMPLES_DIR, 'templates', 'estate-vip-churn-rescue.flow.json'), 'utf8'),
  );
  const estateAfter = structuredClone(estateFlow);
  estateAfter.title = `${estateAfter.title} (revised)`;
  estateAfter.ui = { positions: { shifted: { x: 999, y: 250 } } };
  const approvalIdx = estateAfter.nodes.findIndex((n) => n.type === 'approval');
  if (approvalIdx >= 0) {
    estateAfter.nodes.splice(approvalIdx, 1);
  }
  const firstTool = estateAfter.nodes.find((n) => n.type === 'connect_tool');
  if (firstTool) {
    firstTool.onError = { strategy: 'continue' };
  }

  return [
    { name: 'shopify-webhook-high-value-hold-slack', before: holdFlow, after: holdAfter },
    { name: 'estate-vip-churn-rescue', before: estateFlow, after: estateAfter },
  ];
}

async function main() {
  if (!existsSync(CONFIG_DIST) || !existsSync(EXTENSIONS_DIST)) {
    throw new Error(
      "Build packages before running benchmarks: `pnpm -r --filter '!@archwayai/flows-kernel-wasm' build`",
    );
  }

  const configMod = await import(pathToFileURL(CONFIG_DIST).href);
  const extensionsMod = await import(pathToFileURL(EXTENSIONS_DIST).href);

  const {
    clearKernelExprCache,
    diffFlowDefinitions,
    evaluateKernelExpr,
    evaluateKernelExprUncached,
    getKernelExprCacheStats,
    importN8nWorkflow,
    importShopifyFlow,
    parseKernelExpr,
    parseKernelExprUncached,
    simulateFlowDryRun,
    validateFlowDefinition,
  } = configMod;
  const { exportTop25ConnectTools } = extensionsMod;

  // 1. Microbenchmark: 250-item for_each commerce expression loop: genuinely uncached vs cached AST (zero clearKernelExprCache in hot loop)
  const forEachFixture = buildForEach250Fixture();
  const evalBatch = (uncached) => {
    let checksum = 0;
    let evalCount = 0;
    let errors = 0;
    const evalFn = uncached ? evaluateKernelExprUncached : evaluateKernelExpr;
    for (let i = 0; i < forEachFixture.items.length; i++) {
      const ctx = {
        trigger: { order_id: forEachFixture.orderId },
        loop: { item: forEachFixture.items[i], index: i },
      };
      for (let e = 0; e < forEachFixture.expressions.length; e++) {
        try {
          const out = evalFn(forEachFixture.expressions[e], ctx);
          if (typeof out === 'string') checksum += out.length;
          else if (typeof out === 'number') checksum += Math.round(out * 100);
          else if (out === true) checksum += 1;
          evalCount += 1;
        } catch {
          errors += 1;
        }
      }
    }
    return { checksum, evalCount, errors };
  };

  const parseOnlyBatch = (uncached) => {
    let nodesSum = 0;
    let parseCount = 0;
    const parseFn = uncached ? parseKernelExprUncached : parseKernelExpr;
    for (let i = 0; i < forEachFixture.items.length; i++) {
      for (let e = 0; e < forEachFixture.expressions.length; e++) {
        const ast = parseFn(forEachFixture.expressions[e]);
        nodesSum += ast.paths.length;
        parseCount += 1;
      }
    }
    return { nodesSum, parseCount };
  };

  // Clear cache ONCE before warming; zero clearKernelExprCache() calls inside measurement loops.
  clearKernelExprCache();
  for (let w = 0; w < 4; w++) {
    evalBatch(true);
    evalBatch(false);
    parseOnlyBatch(true);
    parseOnlyBatch(false);
  }

  const exprTrials = 35;
  const uncachedEvalSamples = [];
  const cachedEvalSamples = [];
  const uncachedParseSamples = [];
  const cachedParseSamples = [];
  let uncachedChecksum = null;
  let cachedChecksum = null;
  let uncachedParseSum = null;
  let cachedParseSum = null;
  let exprErrors = 0;
  let cachedEvalHits = 0;
  let cachedEvalMisses = 0;
  let uncachedCacheTouches = 0;

  for (let t = 0; t < exprTrials; t++) {
    const runEvalUncached = () => {
      const before = getKernelExprCacheStats();
      const t0 = process.hrtime.bigint();
      const res = evalBatch(true);
      uncachedEvalSamples.push(Number(process.hrtime.bigint() - t0) / 1_000_000);
      const after = getKernelExprCacheStats();
      uncachedCacheTouches += (after.hits - before.hits) + (after.misses - before.misses);
      exprErrors += res.errors;
      uncachedChecksum = res.checksum;
    };
    const runEvalCached = () => {
      const before = getKernelExprCacheStats();
      const t0 = process.hrtime.bigint();
      const res = evalBatch(false);
      cachedEvalSamples.push(Number(process.hrtime.bigint() - t0) / 1_000_000);
      const after = getKernelExprCacheStats();
      cachedEvalHits += after.hits - before.hits;
      cachedEvalMisses += after.misses - before.misses;
      exprErrors += res.errors;
      cachedChecksum = res.checksum;
    };
    const runParseUncached = () => {
      const before = getKernelExprCacheStats();
      const t0 = process.hrtime.bigint();
      const res = parseOnlyBatch(true);
      uncachedParseSamples.push(Number(process.hrtime.bigint() - t0) / 1_000_000);
      const after = getKernelExprCacheStats();
      uncachedCacheTouches += (after.hits - before.hits) + (after.misses - before.misses);
      uncachedParseSum = res.nodesSum;
    };
    const runParseCached = () => {
      const t0 = process.hrtime.bigint();
      const res = parseOnlyBatch(false);
      cachedParseSamples.push(Number(process.hrtime.bigint() - t0) / 1_000_000);
      cachedParseSum = res.nodesSum;
    };

    // Alternate execution order every trial so drift favors neither side.
    if (t % 2 === 0) {
      runEvalUncached();
      runEvalCached();
      runParseUncached();
      runParseCached();
    } else {
      runEvalCached();
      runEvalUncached();
      runParseCached();
      runParseUncached();
    }
  }

  if (
    uncachedChecksum !== cachedChecksum ||
    uncachedParseSum !== cachedParseSum ||
    exprErrors !== 0 ||
    uncachedCacheTouches !== 0
  ) {
    throw new Error(
      `Expression benchmark integrity failure: uncached=${uncachedChecksum} cached=${cachedChecksum} parseUncached=${uncachedParseSum} parseCached=${cachedParseSum} errors=${exprErrors} uncachedCacheTouches=${uncachedCacheTouches}`,
    );
  }

  const exprUncachedBatch = summarizeSamplesMs(uncachedEvalSamples, 1);
  const exprCachedBatch = summarizeSamplesMs(cachedEvalSamples, 1);
  const exprUncachedPerEval = summarizeSamplesMs(uncachedEvalSamples, 1000);
  const exprCachedPerEval = summarizeSamplesMs(cachedEvalSamples, 1000);
  const parseUncachedBatch = summarizeSamplesMs(uncachedParseSamples, 1);
  const parseCachedBatch = summarizeSamplesMs(cachedParseSamples, 1);
  const evalSpeedupFactor = round(exprUncachedBatch.p50Ms / exprCachedBatch.p50Ms, 2);
  const parseSpeedupFactor = round(parseUncachedBatch.p50Ms / parseCachedBatch.p50Ms, 2);
  const warmCacheHitRate =
    cachedEvalHits + cachedEvalMisses > 0
      ? round((cachedEvalHits / (cachedEvalHits + cachedEvalMisses)) * 100, 2)
      : 0;

  // 2. Microbenchmark: validateFlowDefinition across all shipped examples
  const allExamples = loadAllExampleFlows();
  for (let w = 0; w < 3; w++) {
    for (const item of allExamples) validateFlowDefinition(item.flow);
  }
  const validateSamples = [];
  let validateErrors = 0;
  for (let iter = 0; iter < 30; iter++) {
    const t0 = process.hrtime.bigint();
    for (const item of allExamples) {
      const res = validateFlowDefinition(item.flow);
      if (!res.ok) validateErrors += 1;
    }
    validateSamples.push(Number(process.hrtime.bigint() - t0) / 1_000_000);
  }
  const validateBatch = summarizeSamplesMs(validateSamples, 1);
  const validatePerFlow = summarizeSamplesMs(validateSamples, allExamples.length);

  // 3. End-to-end workflow benchmark: simulateFlowDryRun across all standalone examples
  const standaloneExamples = allExamples.filter((e) => e.relPath.startsWith(`examples${path.sep}standalone${path.sep}`));
  for (let w = 0; w < 3; w++) {
    for (const item of standaloneExamples) await simulateFlowDryRun(item.flow);
  }
  const simulateSamples = [];
  let simulateErrors = 0;
  let simulateTotalSteps = 0;
  for (let iter = 0; iter < 25; iter++) {
    const t0 = process.hrtime.bigint();
    let iterSteps = 0;
    for (const item of standaloneExamples) {
      const res = await simulateFlowDryRun(item.flow);
      if (!res.ok || res.executedExternalWrites !== 0) simulateErrors += 1;
      iterSteps += res.steps.length;
    }
    simulateSamples.push(Number(process.hrtime.bigint() - t0) / 1_000_000);
    simulateTotalSteps = iterSteps;
  }
  const simulateBatch = summarizeSamplesMs(simulateSamples, 1);
  const simulatePerFlow = summarizeSamplesMs(simulateSamples, standaloneExamples.length);

  // 4. End-to-end workflow benchmark: full 250-item Shopify order for_each dry-run simulation
  const shopifyOrder250Flow = buildShopifyOrder250Workflow(forEachFixture);
  const validation250 = validateFlowDefinition(shopifyOrder250Flow);
  if (!validation250.ok) {
    throw new Error(`250-item Shopify workflow fixture failed validation: ${JSON.stringify(validation250.findings)}`);
  }
  for (let w = 0; w < 3; w++) {
    const warmSim = await simulateFlowDryRun(shopifyOrder250Flow, { strictKernelExpr: true });
    if (!warmSim.ok || warmSim.executedExternalWrites !== 0) {
      throw new Error(`250-item Shopify workflow warmup failed: ${warmSim.error ?? 'unknown error'}`);
    }
  }
  const simulate250Samples = [];
  let simulate250Errors = 0;
  let simulate250StepCount = 0;
  let simulate250SuppressedWrites = 0;
  for (let iter = 0; iter < 15; iter++) {
    const t0 = process.hrtime.bigint();
    const res = await simulateFlowDryRun(shopifyOrder250Flow, { strictKernelExpr: true });
    simulate250Samples.push(Number(process.hrtime.bigint() - t0) / 1_000_000);
    const summaryStep = res.steps.find((s) => s.nodeId === 'summarize_order');
    const summaryOut = summaryStep?.output;
    const processedOk =
      summaryOut &&
      typeof summaryOut === 'object' &&
      summaryOut.processed_count === 250 &&
      summaryOut.batch_count === 5;
    if (!res.ok || res.executedExternalWrites !== 0 || !processedOk) {
      simulate250Errors += 1;
    }
    simulate250StepCount = res.steps.length;
    simulate250SuppressedWrites = res.steps.filter((s) => s.skippedWrite === true).length;
  }
  const simulate250Batch = summarizeSamplesMs(simulate250Samples, 1);
  const simulate250PerItem = summarizeSamplesMs(simulate250Samples, 250);

  // 5. Microbenchmark: importShopifyFlow + importN8nWorkflow across all 12 migration-corpus fixtures
  const corpusFixtures = loadMigrationCorpusFixtures();
  const toolDescriptors = buildPinnedDescriptors(exportTop25ConnectTools);
  const runCorpusOnce = () => {
    let errors = 0;
    let mappedNodes = 0;
    for (const fixture of corpusFixtures) {
      const res =
        fixture.source === 'shopify-flow'
          ? importShopifyFlow(fixture.bytes, { toolDescriptors })
          : importN8nWorkflow(fixture.rawJson, { toolDescriptors });
      if (!res.ok) errors += 1;
      mappedNodes += res.report.mappedNodes;
    }
    return { errors, mappedNodes };
  };
  for (let w = 0; w < 3; w++) runCorpusOnce();
  const importSamples = [];
  let importErrors = 0;
  let importMappedNodes = 0;
  for (let iter = 0; iter < 20; iter++) {
    const t0 = process.hrtime.bigint();
    const out = runCorpusOnce();
    importSamples.push(Number(process.hrtime.bigint() - t0) / 1_000_000);
    importErrors += out.errors;
    importMappedNodes = out.mappedNodes;
  }
  const importBatch = summarizeSamplesMs(importSamples, 1);
  const importPerFixture = summarizeSamplesMs(importSamples, corpusFixtures.length);

  // 6. Microbenchmark: diffFlowDefinitions on realistic multi-step commerce workflows
  const diffPairs = buildDiffPairs();
  for (let w = 0; w < 5; w++) {
    for (const pair of diffPairs) diffFlowDefinitions(pair.before, pair.after);
  }
  const diffSamples = [];
  let diffErrors = 0;
  let diffRiskCount = 0;
  for (let iter = 0; iter < 50; iter++) {
    const t0 = process.hrtime.bigint();
    let iterRisks = 0;
    for (const pair of diffPairs) {
      const out = diffFlowDefinitions(pair.before, pair.after);
      if (!out.summary.hasChanges || !out.summary.hasRiskFlags) diffErrors += 1;
      iterRisks += out.summary.riskCount;
    }
    diffSamples.push(Number(process.hrtime.bigint() - t0) / 1_000_000);
    diffRiskCount = iterRisks;
  }
  const diffBatch = summarizeSamplesMs(diffSamples, 1);
  const diffPerWorkflow = summarizeSamplesMs(diffSamples, diffPairs.length);

  // 7. Microbenchmark: Rust WASM validateFlow across all shipped examples (optional when dist is built)
  let wasmBenchmark = {
    wasmAvailable: false,
    available: false,
    hint: 'Run `pnpm run wasm:build` (requires Rust wasm32-unknown-unknown) to benchmark Rust WASM validation.',
  };
  if (existsSync(WASM_DIST)) {
    try {
      const wasmMod = await import(pathToFileURL(WASM_DIST).href);
      const initStart = process.hrtime.bigint();
      const kernel = await wasmMod.initKernel();
      const initMs = round(Number(process.hrtime.bigint() - initStart) / 1_000_000, 3);
      for (let w = 0; w < 3; w++) {
        for (const item of allExamples) kernel.validateFlow(item.flow);
      }
      const wasmSamples = [];
      let wasmErrors = 0;
      for (let iter = 0; iter < 30; iter++) {
        const t0 = process.hrtime.bigint();
        for (const item of allExamples) {
          const rep = kernel.validateFlow(item.flow);
          if (!rep.valid) wasmErrors += 1;
        }
        wasmSamples.push(Number(process.hrtime.bigint() - t0) / 1_000_000);
      }
      wasmBenchmark = {
        wasmAvailable: true,
        available: true,
        flowCount: allExamples.length,
        errors: wasmErrors,
        initMs,
        batch: summarizeSamplesMs(wasmSamples, 1),
        perFlow: summarizeSamplesMs(wasmSamples, allExamples.length),
      };
    } catch (error) {
      wasmBenchmark = {
        wasmAvailable: false,
        available: false,
        reason: error instanceof Error ? error.message : String(error),
        hint: 'Run `pnpm run wasm:build` to rebuild packages/kernel-wasm/dist.',
      };
    }
  }

  const report = {
    schema: 'archway.flows.bench.v2',
    environment: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      cpuModel: os.cpus()[0]?.model ?? 'unknown',
      cpuCount: os.cpus().length,
      loadAvg1m: round(os.loadavg()[0] ?? 0, 2),
    },
    wasmAvailable: wasmBenchmark.wasmAvailable,
    benchmarks: {
      micro: {
        kernelExprForEach250: {
          itemsPerBatch: forEachFixture.items.length,
          expressionsPerItem: forEachFixture.expressions.length,
          evalsPerBatch: forEachFixture.items.length * forEachFixture.expressions.length,
          errors: exprErrors,
          checksumVerified: uncachedChecksum === cachedChecksum && uncachedParseSum === cachedParseSum,
          uncachedCacheTouches,
          warmCacheHitRate,
          speedupFactor: evalSpeedupFactor,
          parseOnlySpeedupFactor: parseSpeedupFactor,
          uncachedBatch: exprUncachedBatch,
          cachedBatch: exprCachedBatch,
          uncachedPerEval: exprUncachedPerEval,
          cachedPerEval: exprCachedPerEval,
          parseOnlyUncachedBatch: parseUncachedBatch,
          parseOnlyCachedBatch: parseCachedBatch,
        },
        validateExamples32: {
          flowCount: allExamples.length,
          errors: validateErrors,
          batch: validateBatch,
          perFlow: validatePerFlow,
        },
        importMigrationCorpus12: {
          fixtureCount: corpusFixtures.length,
          shopifyCount: corpusFixtures.filter((f) => f.source === 'shopify-flow').length,
          n8nCount: corpusFixtures.filter((f) => f.source === 'n8n').length,
          mappedNodesPerBatch: importMappedNodes,
          errors: importErrors,
          batch: importBatch,
          perFixture: importPerFixture,
        },
        diffWorkflows: {
          pairCount: diffPairs.length,
          pairs: diffPairs.map((p) => p.name),
          riskFlagsPerBatch: diffRiskCount,
          errors: diffErrors,
          batch: diffBatch,
          perWorkflow: diffPerWorkflow,
        },
        wasmValidateExamples32: wasmBenchmark,
      },
      endToEnd: {
        simulateForEach250Workflow: {
          itemsPerRun: 250,
          strictKernelExpr: true,
          stepsExecutedPerRun: simulate250StepCount,
          suppressedExternalWritesPerRun: simulate250SuppressedWrites,
          executedExternalWrites: 0,
          errors: simulate250Errors,
          run: simulate250Batch,
          perItem: simulate250PerItem,
        },
        simulateStandalone10: {
          flowCount: standaloneExamples.length,
          stepsPerBatch: simulateTotalSteps,
          errors: simulateErrors,
          batch: simulateBatch,
          perFlow: simulatePerFlow,
        },
      },
    },
  };

  if (JSON_MODE) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  const m = report.benchmarks.micro;
  const e2e = report.benchmarks.endToEnd;

  const formatTable = (title, rows) => {
    const headers = ['Benchmark', 'p50', 'p95', 'p99', 'Throughput'];
    const widths = headers.map((h, idx) => Math.max(h.length, ...rows.map((r) => r[idx].length)));
    const fmt = (cols) => cols.map((c, idx) => c.padEnd(widths[idx])).join('  ');
    return [title, fmt(headers), widths.map((w) => '-'.repeat(w)).join('  '), ...rows.map(fmt)].join('\n');
  };

  const microRows = [
    [
      'evaluateKernelExprUncached 250x4',
      `${m.kernelExprForEach250.uncachedBatch.p50Ms.toFixed(3)} ms`,
      `${m.kernelExprForEach250.uncachedBatch.p95Ms.toFixed(3)} ms`,
      `${m.kernelExprForEach250.uncachedBatch.p99Ms.toFixed(3)} ms`,
      `${m.kernelExprForEach250.uncachedPerEval.opsPerSec.toLocaleString()} eval/s`,
    ],
    [
      'evaluateKernelExpr (cached AST) 250x4',
      `${m.kernelExprForEach250.cachedBatch.p50Ms.toFixed(3)} ms`,
      `${m.kernelExprForEach250.cachedBatch.p95Ms.toFixed(3)} ms`,
      `${m.kernelExprForEach250.cachedBatch.p99Ms.toFixed(3)} ms`,
      `${m.kernelExprForEach250.cachedPerEval.opsPerSec.toLocaleString()} eval/s`,
    ],
    [
      'parseKernelExpr uncached -> cached 250x4',
      `${m.kernelExprForEach250.parseOnlyUncachedBatch.p50Ms.toFixed(3)} -> ${m.kernelExprForEach250.parseOnlyCachedBatch.p50Ms.toFixed(3)} ms`,
      `${m.kernelExprForEach250.parseOnlyCachedBatch.p95Ms.toFixed(3)} ms`,
      `${m.kernelExprForEach250.parseOnlyCachedBatch.p99Ms.toFixed(3)} ms`,
      `${m.kernelExprForEach250.parseOnlySpeedupFactor}x parse`,
    ],
    [
      `validateFlowDefinition (${m.validateExamples32.flowCount} examples)`,
      `${m.validateExamples32.perFlow.p50Ms.toFixed(3)} ms/flow`,
      `${m.validateExamples32.perFlow.p95Ms.toFixed(3)} ms`,
      `${m.validateExamples32.perFlow.p99Ms.toFixed(3)} ms`,
      `${m.validateExamples32.perFlow.opsPerSec.toLocaleString()} flow/s`,
    ],
    [
      `importMigrationCorpus (${m.importMigrationCorpus12.fixtureCount} fixtures)`,
      `${m.importMigrationCorpus12.perFixture.p50Ms.toFixed(3)} ms/fix`,
      `${m.importMigrationCorpus12.perFixture.p95Ms.toFixed(3)} ms`,
      `${m.importMigrationCorpus12.perFixture.p99Ms.toFixed(3)} ms`,
      `${m.importMigrationCorpus12.perFixture.opsPerSec.toLocaleString()} fix/s`,
    ],
    [
      `diffFlowDefinitions (${m.diffWorkflows.pairCount} commerce flows)`,
      `${m.diffWorkflows.perWorkflow.p50Ms.toFixed(3)} ms/diff`,
      `${m.diffWorkflows.perWorkflow.p95Ms.toFixed(3)} ms`,
      `${m.diffWorkflows.perWorkflow.p99Ms.toFixed(3)} ms`,
      `${m.diffWorkflows.perWorkflow.opsPerSec.toLocaleString()} diff/s`,
    ],
    m.wasmValidateExamples32.wasmAvailable
      ? [
          `wasm validateFlow (${m.wasmValidateExamples32.flowCount} examples)`,
          `${m.wasmValidateExamples32.perFlow.p50Ms.toFixed(3)} ms/flow`,
          `${m.wasmValidateExamples32.perFlow.p95Ms.toFixed(3)} ms`,
          `${m.wasmValidateExamples32.perFlow.p99Ms.toFixed(3)} ms`,
          `${m.wasmValidateExamples32.perFlow.opsPerSec.toLocaleString()} flow/s`,
        ]
      : ['wasm validateFlow (32 examples)', 'unavailable', '-', '-', 'wasmAvailable=false'],
  ];

  const e2eRows = [
    [
      'simulateFlowDryRun (250-item Shopify order loop)',
      `${e2e.simulateForEach250Workflow.run.p50Ms.toFixed(3)} ms`,
      `${e2e.simulateForEach250Workflow.run.p95Ms.toFixed(3)} ms`,
      `${e2e.simulateForEach250Workflow.run.p99Ms.toFixed(3)} ms`,
      `${e2e.simulateForEach250Workflow.perItem.opsPerSec.toLocaleString()} item/s`,
    ],
    [
      `simulateFlowDryRun (${e2e.simulateStandalone10.flowCount} standalone flows)`,
      `${e2e.simulateStandalone10.perFlow.p50Ms.toFixed(3)} ms/flow`,
      `${e2e.simulateStandalone10.perFlow.p95Ms.toFixed(3)} ms`,
      `${e2e.simulateStandalone10.perFlow.p99Ms.toFixed(3)} ms`,
      `${e2e.simulateStandalone10.perFlow.opsPerSec.toLocaleString()} sim/s`,
    ],
  ];

  process.stdout.write(
    [
      `Archway Flows Core Benchmark (${report.environment.nodeVersion}, ${report.environment.platform}/${report.environment.arch}, ${report.environment.cpuCount} cores, load1m=${report.environment.loadAvg1m})`,
      '',
      formatTable('Microbenchmarks:', microRows),
      '',
      formatTable('End-to-End Workflow Simulations:', e2eRows),
      '',
      `AST parse cache speedup (250x4 exprs, ${m.kernelExprForEach250.uncachedBatch.iterations} paired trials, uncached baseline without cache-clear): ${m.kernelExprForEach250.speedupFactor}x eval (${m.kernelExprForEach250.parseOnlySpeedupFactor}x parse-only, ${m.kernelExprForEach250.warmCacheHitRate}% warm hit rate, ${m.kernelExprForEach250.uncachedCacheTouches} uncached cache touches, ${m.kernelExprForEach250.errors} errors)`,
      `250-item Shopify dry-run workflow (${e2e.simulateForEach250Workflow.run.iterations} runs, measured independently): p50=${e2e.simulateForEach250Workflow.run.p50Ms.toFixed(3)} ms, p95=${e2e.simulateForEach250Workflow.run.p95Ms.toFixed(3)} ms, p99=${e2e.simulateForEach250Workflow.run.p99Ms.toFixed(3)} ms (${e2e.simulateForEach250Workflow.perItem.opsPerSec.toLocaleString()} item/s, ${e2e.simulateForEach250Workflow.stepsExecutedPerRun} steps, ${e2e.simulateForEach250Workflow.suppressedExternalWritesPerRun} suppressed writes, ${e2e.simulateForEach250Workflow.executedExternalWrites} executed writes)`,
      `Errors: expr=${m.kernelExprForEach250.errors}, validate=${m.validateExamples32.errors}, sim250=${e2e.simulateForEach250Workflow.errors}, simStandalone=${e2e.simulateStandalone10.errors}, import=${m.importMigrationCorpus12.errors}, diff=${m.diffWorkflows.errors}${m.wasmValidateExamples32.wasmAvailable ? `, wasm=${m.wasmValidateExamples32.errors}` : ''}`,
    ].join('\n') + '\n',
  );
}

await main();
