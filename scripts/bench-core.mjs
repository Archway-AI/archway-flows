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
    getKernelExprCacheStats,
    importN8nWorkflow,
    importShopifyFlow,
    parseKernelExpr,
    simulateFlowDryRun,
    validateFlowDefinition,
  } = configMod;
  const { exportTop25ConnectTools } = extensionsMod;

  // 1. 250-item for_each commerce expression loop: cache-cold vs cache-warm (interleaved)
  const forEachFixture = buildForEach250Fixture();
  const evalBatch = (forceCold) => {
    let checksum = 0;
    let evalCount = 0;
    let errors = 0;
    clearKernelExprCache();
    for (let i = 0; i < forEachFixture.items.length; i++) {
      const ctx = {
        trigger: { order_id: forEachFixture.orderId },
        loop: { item: forEachFixture.items[i], index: i },
      };
      for (let e = 0; e < forEachFixture.expressions.length; e++) {
        if (forceCold) clearKernelExprCache();
        try {
          const out = evaluateKernelExpr(forEachFixture.expressions[e], ctx);
          if (typeof out === 'string') checksum += out.length;
          else if (typeof out === 'number') checksum += Math.round(out * 100);
          else if (out === true) checksum += 1;
          evalCount += 1;
        } catch {
          errors += 1;
        }
      }
    }
    const stats = getKernelExprCacheStats();
    return { checksum, evalCount, errors, stats };
  };

  const parseOnlyBatch = (forceCold) => {
    let nodesSum = 0;
    let parseCount = 0;
    clearKernelExprCache();
    for (let i = 0; i < forEachFixture.items.length; i++) {
      for (let e = 0; e < forEachFixture.expressions.length; e++) {
        if (forceCold) clearKernelExprCache();
        const ast = parseKernelExpr(forEachFixture.expressions[e]);
        nodesSum += ast.paths.length;
        parseCount += 1;
      }
    }
    const stats = getKernelExprCacheStats();
    return { nodesSum, parseCount, stats };
  };

  // Warmup V8 JIT on interleaved cold + warm runs
  for (let w = 0; w < 4; w++) {
    evalBatch(true);
    evalBatch(false);
    parseOnlyBatch(true);
    parseOnlyBatch(false);
  }

  const exprTrials = 35;
  const coldEvalSamples = [];
  const warmEvalSamples = [];
  const coldParseSamples = [];
  const warmParseSamples = [];
  let coldChecksum = null;
  let warmChecksum = null;
  let exprErrors = 0;
  let warmLastStats = null;

  // Measure clearKernelExprCache() overhead for 1000 calls to prove cold timing is not inflated by harness calls.
  const clearStart = process.hrtime.bigint();
  for (let i = 0; i < 1000; i++) clearKernelExprCache();
  const clearOverheadMs = round(Number(process.hrtime.bigint() - clearStart) / 1_000_000, 4);

  for (let t = 0; t < exprTrials; t++) {
    const tCold0 = process.hrtime.bigint();
    const coldRes = evalBatch(true);
    coldEvalSamples.push(Number(process.hrtime.bigint() - tCold0) / 1_000_000);
    exprErrors += coldRes.errors;
    coldChecksum = coldRes.checksum;

    const tWarm0 = process.hrtime.bigint();
    const warmRes = evalBatch(false);
    warmEvalSamples.push(Number(process.hrtime.bigint() - tWarm0) / 1_000_000);
    exprErrors += warmRes.errors;
    warmChecksum = warmRes.checksum;
    warmLastStats = warmRes.stats;

    const pCold0 = process.hrtime.bigint();
    parseOnlyBatch(true);
    coldParseSamples.push(Number(process.hrtime.bigint() - pCold0) / 1_000_000);

    const pWarm0 = process.hrtime.bigint();
    parseOnlyBatch(false);
    warmParseSamples.push(Number(process.hrtime.bigint() - pWarm0) / 1_000_000);
  }

  if (coldChecksum !== warmChecksum || exprErrors !== 0) {
    throw new Error(`Expression benchmark integrity failure: cold=${coldChecksum} warm=${warmChecksum} errors=${exprErrors}`);
  }

  const exprColdBatch = summarizeSamplesMs(coldEvalSamples, 1);
  const exprWarmBatch = summarizeSamplesMs(warmEvalSamples, 1);
  const exprColdPerEval = summarizeSamplesMs(coldEvalSamples, 1000);
  const exprWarmPerEval = summarizeSamplesMs(warmEvalSamples, 1000);
  const parseColdBatch = summarizeSamplesMs(coldParseSamples, 1);
  const parseWarmBatch = summarizeSamplesMs(warmParseSamples, 1);
  const evalSpeedupFactor = round(exprColdBatch.p50Ms / exprWarmBatch.p50Ms, 2);
  const parseSpeedupFactor = round(parseColdBatch.p50Ms / parseWarmBatch.p50Ms, 2);

  // 2. validateFlowDefinition across all 32 shipped examples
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

  // 3. simulateFlowDryRun across all 10 standalone examples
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

  // 4. importShopifyFlow + importN8nWorkflow across all 12 migration-corpus fixtures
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

  // 5. diffFlowDefinitions on realistic multi-step commerce workflows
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

  // 6. Rust WASM validateFlow across all 32 shipped examples (optional when dist is built)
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
    schema: 'archway.flows.bench.v1',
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
      kernelExprForEach250: {
        itemsPerBatch: forEachFixture.items.length,
        expressionsPerItem: forEachFixture.expressions.length,
        evalsPerBatch: forEachFixture.items.length * forEachFixture.expressions.length,
        errors: exprErrors,
        checksumVerified: coldChecksum === warmChecksum,
        warmCacheHitRate: warmLastStats
          ? round((warmLastStats.hits / (warmLastStats.hits + warmLastStats.misses)) * 100, 2)
          : 0,
        speedupFactor: evalSpeedupFactor,
        parseOnlySpeedupFactor: parseSpeedupFactor,
        clearOverheadMs,
        coldBatch: exprColdBatch,
        warmBatch: exprWarmBatch,
        coldPerEval: exprColdPerEval,
        warmPerEval: exprWarmPerEval,
        parseOnlyColdBatch: parseColdBatch,
        parseOnlyWarmBatch: parseWarmBatch,
      },
      validateExamples32: {
        flowCount: allExamples.length,
        errors: validateErrors,
        batch: validateBatch,
        perFlow: validatePerFlow,
      },
      simulateStandalone10: {
        flowCount: standaloneExamples.length,
        stepsPerBatch: simulateTotalSteps,
        errors: simulateErrors,
        batch: simulateBatch,
        perFlow: simulatePerFlow,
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
  };

  if (JSON_MODE) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  const b = report.benchmarks;
  const rows = [
    [
      'kernelExpr 250x4 (cold, uncached)',
      `${b.kernelExprForEach250.coldBatch.p50Ms.toFixed(3)} ms`,
      `${b.kernelExprForEach250.coldBatch.p95Ms.toFixed(3)} ms`,
      `${b.kernelExprForEach250.coldBatch.p99Ms.toFixed(3)} ms`,
      `${b.kernelExprForEach250.coldPerEval.opsPerSec.toLocaleString()} eval/s`,
    ],
    [
      'kernelExpr 250x4 (warm, cached AST)',
      `${b.kernelExprForEach250.warmBatch.p50Ms.toFixed(3)} ms`,
      `${b.kernelExprForEach250.warmBatch.p95Ms.toFixed(3)} ms`,
      `${b.kernelExprForEach250.warmBatch.p99Ms.toFixed(3)} ms`,
      `${b.kernelExprForEach250.warmPerEval.opsPerSec.toLocaleString()} eval/s`,
    ],
    [
      'parseKernelExpr 250x4 (cold -> warm)',
      `${b.kernelExprForEach250.parseOnlyColdBatch.p50Ms.toFixed(3)} -> ${b.kernelExprForEach250.parseOnlyWarmBatch.p50Ms.toFixed(3)} ms`,
      `${b.kernelExprForEach250.parseOnlyWarmBatch.p95Ms.toFixed(3)} ms`,
      `${b.kernelExprForEach250.parseOnlyWarmBatch.p99Ms.toFixed(3)} ms`,
      `${b.kernelExprForEach250.parseOnlySpeedupFactor}x parse`,
    ],
    [
      `validateFlowDefinition (${b.validateExamples32.flowCount} examples)`,
      `${b.validateExamples32.perFlow.p50Ms.toFixed(3)} ms/flow`,
      `${b.validateExamples32.perFlow.p95Ms.toFixed(3)} ms`,
      `${b.validateExamples32.perFlow.p99Ms.toFixed(3)} ms`,
      `${b.validateExamples32.perFlow.opsPerSec.toLocaleString()} flow/s`,
    ],
    [
      `simulateFlowDryRun (${b.simulateStandalone10.flowCount} standalone)`,
      `${b.simulateStandalone10.perFlow.p50Ms.toFixed(3)} ms/flow`,
      `${b.simulateStandalone10.perFlow.p95Ms.toFixed(3)} ms`,
      `${b.simulateStandalone10.perFlow.p99Ms.toFixed(3)} ms`,
      `${b.simulateStandalone10.perFlow.opsPerSec.toLocaleString()} sim/s`,
    ],
    [
      `importMigrationCorpus (${b.importMigrationCorpus12.fixtureCount} fixtures)`,
      `${b.importMigrationCorpus12.perFixture.p50Ms.toFixed(3)} ms/fix`,
      `${b.importMigrationCorpus12.perFixture.p95Ms.toFixed(3)} ms`,
      `${b.importMigrationCorpus12.perFixture.p99Ms.toFixed(3)} ms`,
      `${b.importMigrationCorpus12.perFixture.opsPerSec.toLocaleString()} fix/s`,
    ],
    [
      `diffFlowDefinitions (${b.diffWorkflows.pairCount} commerce flows)`,
      `${b.diffWorkflows.perWorkflow.p50Ms.toFixed(3)} ms/diff`,
      `${b.diffWorkflows.perWorkflow.p95Ms.toFixed(3)} ms`,
      `${b.diffWorkflows.perWorkflow.p99Ms.toFixed(3)} ms`,
      `${b.diffWorkflows.perWorkflow.opsPerSec.toLocaleString()} diff/s`,
    ],
    b.wasmValidateExamples32.wasmAvailable
      ? [
          `wasm validateFlow (${b.wasmValidateExamples32.flowCount} examples)`,
          `${b.wasmValidateExamples32.perFlow.p50Ms.toFixed(3)} ms/flow`,
          `${b.wasmValidateExamples32.perFlow.p95Ms.toFixed(3)} ms`,
          `${b.wasmValidateExamples32.perFlow.p99Ms.toFixed(3)} ms`,
          `${b.wasmValidateExamples32.perFlow.opsPerSec.toLocaleString()} flow/s`,
        ]
      : ['wasm validateFlow (32 examples)', 'unavailable', '-', '-', 'wasmAvailable=false'],
  ];

  const headers = ['Benchmark', 'p50', 'p95', 'p99', 'Throughput'];
  const widths = headers.map((h, idx) => Math.max(h.length, ...rows.map((r) => r[idx].length)));
  const fmt = (cols) => cols.map((c, idx) => c.padEnd(widths[idx])).join('  ');

  process.stdout.write(
    [
      `Archway Flows Core Benchmark (${report.environment.nodeVersion}, ${report.environment.platform}/${report.environment.arch}, ${report.environment.cpuCount} cores, load1m=${report.environment.loadAvg1m})`,
      '',
      fmt(headers),
      widths.map((w) => '-'.repeat(w)).join('  '),
      ...rows.map(fmt),
      '',
      `AST parse cache speedup (250-item for_each x4 exprs): ${b.kernelExprForEach250.speedupFactor}x end-to-end (${b.kernelExprForEach250.parseOnlySpeedupFactor}x parse-only, ${b.kernelExprForEach250.warmCacheHitRate}% hit rate, 0 errors)`,
      `Errors: expr=${b.kernelExprForEach250.errors}, validate=${b.validateExamples32.errors}, simulate=${b.simulateStandalone10.errors}, import=${b.importMigrationCorpus12.errors}, diff=${b.diffWorkflows.errors}${b.wasmValidateExamples32.wasmAvailable ? `, wasm=${b.wasmValidateExamples32.errors}` : ''}`,
    ].join('\n') + '\n',
  );
}

await main();
