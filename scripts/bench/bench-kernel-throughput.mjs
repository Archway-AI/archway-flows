#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const targetDir = process.env.CARGO_TARGET_DIR ?? path.join(repoRoot, 'target');
const exampleBin = path.join(targetDir, 'release', 'examples', 'bench_kernel_eval');
const configDist = path.join(repoRoot, 'packages', 'config', 'dist', 'index.js');

function positiveInt(name, fallback) {
  const raw = process.env[name] ?? String(fallback);
  assert.match(raw, /^\d+$/, `${name} must be a positive integer`);
  const value = Number(raw);
  assert.ok(value >= 1, `${name} must be at least 1`);
  return value;
}

const rounds = positiveInt('FLOWS_BENCH_ROUNDS', 7);
const flowIterations = positiveInt('FLOWS_BENCH_KERNEL_FLOW_ITERATIONS', 2000);
const contextCount = positiveInt('FLOWS_BENCH_KERNEL_CONTEXTS', 5000);
assert.ok(rounds >= 7, 'FLOWS_BENCH_ROUNDS must be at least 7 for micro benchmarks');

for (const file of [exampleBin, configDist]) {
  assert.ok(
    existsSync(file),
    `missing ${file}; run cargo build --release --example bench_kernel_eval -p flows-kernel and build packages/config`,
  );
}

const config = await import(pathToFileURL(configDist).href);
const flow = JSON.parse(readFileSync(path.join(repoRoot, 'examples', 'commerce-order-review.flow.json'), 'utf8'));

const expressions = [
  "concat('Approved manual hold for order ', trigger.properties.order_id)",
  "concat('declined:', trigger.event_id)",
  'coalesce(trigger.properties.missing, trigger.properties.currency)',
  'upper(trigger.properties.currency)',
  'len(trigger.properties.line_items)',
  'int(trigger.properties.total_cents)',
  "concat('Order review not approved (', steps.approve_hold.output.decision, '): ', trigger.properties.order_id)",
];
const triggerFilter = flow.trigger.filter;
const branchFilter = flow.nodes.find((node) => node.id === 'check_preorder_or_first').condition;

function makeContext(n) {
  const lineCount = 1 + (n % 5);
  return {
    trigger: {
      event_id: `evt_${n}`,
      identity: { user_id: `user_${n % 41}` },
      properties: {
        order_id: `ord_${n}`,
        currency: n % 3 === 0 ? 'usd' : 'eur',
        total_cents: 1000 + ((n * 7919) % 90000),
        risk_level: n % 5 === 0 ? 'high' : 'low',
        is_first_order: n % 4 === 0,
        line_items: Array.from({ length: lineCount }, (_, i) => ({
          sku: `sku_${n}_${i}`,
          tags: (n + i) % 6 === 0 ? ['pre-order', 'gift'] : ['gift'],
        })),
      },
    },
    steps: { approve_hold: { output: { decision: n % 2 === 0 ? 'approved' : 'rejected' } } },
  };
}

const contexts = Array.from({ length: contextCount }, (_, i) => makeContext(i + 1));

function tsPass() {
  let errors = 0;
  const flowStart = performance.now();
  let flowValid = 0;
  let flowIssues = 0;
  for (let i = 0; i < flowIterations; i += 1) {
    const result = config.validateFlowDefinition(flow);
    if (result.ok) flowValid += 1;
    flowIssues += result.findings.length;
  }
  const flowMs = performance.now() - flowStart;

  const exprStart = performance.now();
  let exprBytes = 0;
  let exprEvals = 0;
  for (const ctx of contexts) {
    for (const source of expressions) {
      try {
        exprBytes += Buffer.byteLength(JSON.stringify(config.evaluateKernelExpr(source, ctx)));
        exprEvals += 1;
      } catch {
        errors += 1;
      }
    }
  }
  const exprMs = performance.now() - exprStart;

  const filterStart = performance.now();
  let filterMatches = 0;
  let filterEvals = 0;
  for (const ctx of contexts) {
    for (const [raw, target] of [
      [triggerFilter, ctx.trigger],
      [branchFilter, ctx],
    ]) {
      try {
        if (config.evaluateKernelFilter(raw, target)) filterMatches += 1;
        filterEvals += 1;
      } catch {
        errors += 1;
      }
    }
  }
  const filterMs = performance.now() - filterStart;
  return { flowMs, exprMs, filterMs, flowValid, flowIssues, exprBytes, exprEvals, filterMatches, filterEvals, errors };
}

function tsSamples() {
  return contexts.slice(0, 3).flatMap((ctx) => expressions.map((source) => config.evaluateKernelExpr(source, ctx)));
}

function rustPass() {
  const workload = { flow, expressions, contexts, triggerFilter, branchFilter, flowIterations, runs: 1, warmups: 1 };
  const result = spawnSync(exampleBin, [], { input: JSON.stringify(workload), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  assert.equal(result.status, 0, `bench_kernel_eval exited ${result.status}: ${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.equal(report.profile, 'release');
  assert.equal(report.passes.length, 1);
  return { pass: report.passes[0], samples: report.samples };
}

const WORK_KEYS = ['flowValid', 'flowIssues', 'exprBytes', 'exprEvals', 'filterMatches', 'filterEvals'];

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function stats(values) {
  const min = Math.min(...values);
  const max = Math.max(...values);
  return {
    runs: values.length,
    median: Number(median(values).toFixed(4)),
    min: Number(min.toFixed(4)),
    max: Number(max.toFixed(4)),
    range: Number((max - min).toFixed(4)),
  };
}

for (let i = 0; i < 3; i += 1) tsPass();

const rust = { flowMs: [], exprMs: [], filterMs: [] };
const ts = { flowMs: [], exprMs: [], filterMs: [] };
let errors = 0;
let work;
let checksumsEqual = true;

for (let round = 0; round < rounds; round += 1) {
  const a = rustPass();
  const b = tsPass();
  errors += a.pass.errors + b.errors;
  assert.deepEqual(a.samples, tsSamples(), 'expression outputs differ between Rust and TypeScript');
  for (const key of WORK_KEYS) {
    if (a.pass[key] !== b[key]) checksumsEqual = false;
    assert.equal(a.pass[key], b[key], `work checksum ${key} differs between Rust and TypeScript`);
  }
  assert.equal(a.pass.flowValid, flowIterations, 'every flow validation must report valid');
  assert.equal(a.pass.exprEvals, contextCount * expressions.length);
  assert.equal(a.pass.filterEvals, contextCount * 2);
  work = Object.fromEntries(WORK_KEYS.map((key) => [key, a.pass[key]]));
  for (const key of ['flowMs', 'exprMs', 'filterMs']) {
    rust[key].push(a.pass[key]);
    ts[key].push(b[key]);
  }
}
assert.equal(errors, 0);

const opCounts = { flow: flowIterations, expr: contextCount * expressions.length, filter: contextCount * 2 };

function section(label, key, ops) {
  const r = stats(rust[key]);
  const t = stats(ts[key]);
  return {
    benchmark: label,
    opsPerPass: ops,
    rustRelease: { totalMs: r, opsPerSecMedian: Math.round(ops / (r.median / 1000)) },
    typescript: { totalMs: t, opsPerSecMedian: Math.round(ops / (t.median / 1000)) },
    speedupMedianTsOverRust: Number((t.median / r.median).toFixed(2)),
    rangesOverlap: !(r.max < t.min || t.max < r.min),
  };
}

const summary = {
  benchmark: 'kernel-throughput',
  hardware: { cpu: os.cpus()[0]?.model, cores: os.cpus().length, platform: `${os.type()} ${os.release()}`, arch: os.arch() },
  loadAverageAtStart: os.loadavg(),
  node: process.version,
  alternatingRounds: rounds,
  sections: [
    section('flow validation (examples/commerce-order-review.flow.json)', 'flowMs', opCounts.flow),
    section('expression parse and evaluate (7 expressions)', 'exprMs', opCounts.expr),
    section('filter parse and evaluate (trigger filter and branch condition)', 'filterMs', opCounts.filter),
  ],
  errorCount: errors,
  workDone: { ...work, sampleOutputsEqual: true, checksumsEqual, contexts: contextCount },
};
console.log(JSON.stringify(summary, null, 2));
