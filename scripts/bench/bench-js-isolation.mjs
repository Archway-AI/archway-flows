#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const targetDir = process.env.CARGO_TARGET_DIR ?? path.join(repoRoot, 'target');
const exampleBin = path.join(targetDir, 'release', 'examples', 'bench_js_sandbox');
const runnerBin = path.join(targetDir, 'release', 'flows-js-runner');

function positiveInt(name, fallback) {
  const raw = process.env[name] ?? String(fallback);
  assert.match(raw, /^\d+$/, `${name} must be a positive integer`);
  const value = Number(raw);
  assert.ok(value >= 1, `${name} must be at least 1`);
  return value;
}

const rounds = positiveInt('FLOWS_BENCH_ROUNDS', 7);
const iterations = positiveInt('FLOWS_BENCH_JS_ITERATIONS', 100);
const coldIterations = positiveInt('FLOWS_BENCH_JS_COLD_ITERATIONS', 20);
assert.ok(rounds >= 7, 'FLOWS_BENCH_ROUNDS must be at least 7 for isolation benchmarks');

const functionSource = `function run(input) {
  const TAX_BPS = { US_CA: 725, US_NY: 888, US_TX: 625, DE: 1900, GB: 2000 };
  const TIER_DISCOUNT_BPS = { standard: 0, silver: 500, gold: 1000, platinum: 1500 };
  const lines = input.items.map((item) => {
    const gross = item.priceCents * item.qty;
    const bulk = item.qty >= 10 ? Math.floor(gross * 0.05) : 0;
    return { sku: item.sku.toUpperCase(), qty: item.qty, netCents: gross - bulk, bulkCents: bulk };
  });
  const subtotal = lines.reduce((acc, line) => acc + line.netCents, 0);
  const tierBps = TIER_DISCOUNT_BPS[input.customer.tier] ?? 0;
  const discount = Math.floor((subtotal * tierBps) / 10000);
  const taxable = subtotal - discount;
  const tax = Math.round((taxable * (TAX_BPS[input.shipTo.region] ?? 0)) / 10000);
  const shipping = taxable >= 15000 ? 0 : 495 + 75 * lines.length;
  const total = taxable + tax + shipping;
  const flags = [];
  if (total >= 50000) flags.push('high_value');
  if (input.customer.ordersLast30d >= 5) flags.push('velocity');
  if (input.shipTo.region !== input.billTo.region) flags.push('region_mismatch');
  if (lines.some((line) => line.qty >= 25)) flags.push('bulk_quantity');
  const action = flags.length >= 2 ? 'manual_review' : flags.length === 1 ? 'verify' : 'auto_approve';
  return {
    orderId: input.id,
    lineCount: lines.length,
    skus: lines.map((line) => line.sku),
    subtotalCents: subtotal,
    discountCents: discount,
    taxCents: tax,
    shippingCents: shipping,
    totalCents: total,
    flags,
    action,
    summary: input.customer.name.trim() + ' / ' + input.shipTo.region + ' / ' + (total / 100).toFixed(2),
  };
}`;

const regions = ['US_CA', 'US_NY', 'US_TX', 'DE', 'GB'];
const tiers = ['standard', 'silver', 'gold', 'platinum'];

function makeOrder(n) {
  const itemCount = 3 + (n % 6);
  return {
    id: `ord_${String(n).padStart(5, '0')}`,
    customer: {
      name: `  Customer ${n}  `,
      tier: tiers[n % tiers.length],
      ordersLast30d: n % 8,
    },
    shipTo: { region: regions[n % regions.length] },
    billTo: { region: regions[(n * 3) % regions.length] },
    items: Array.from({ length: itemCount }, (_, i) => ({
      sku: `sku-${n % 17}-${i}`,
      priceCents: 499 + ((n * 37 + i * 211) % 9000),
      qty: 1 + ((n + i * 7) % 28),
    })),
  };
}

const reference = new Function(`${functionSource}; return run;`)();
const inputs = Array.from({ length: 32 }, (_, i) => makeOrder(i + 1));
const expected = inputs.map((input) => JSON.parse(JSON.stringify(reference(input))));
const distinctActions = new Set(expected.map((out) => out.action));
assert.ok(distinctActions.size >= 2, 'workload must exercise more than one business rule outcome');
const nodeCode = `${functionSource}\nprocess.stdout.write(JSON.stringify(run(JSON.parse(process.argv[1]))));`;
const sandboxCode = `export default ${functionSource};`;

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

function runSandbox(mode, count, warmups) {
  const workload = { mode, code: sandboxCode, inputs, expected, iterations: count, warmups };
  const result = spawnSync(exampleBin, [], {
    input: JSON.stringify(workload),
    encoding: 'utf8',
    env: { ...process.env, ARCHWAY_FLOWS_JS_RUNNER_BIN: runnerBin },
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(result.status, 0, `bench_js_sandbox exited ${result.status}: ${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.equal(report.profile, 'release');
  assert.equal(report.errors, 0);
  assert.equal(report.mismatches, 0);
  assert.equal(report.completed, count);
  return report;
}

function runNodeSubprocesses(count) {
  let errors = 0;
  let completed = 0;
  const latencies = [];
  const started = process.hrtime.bigint();
  for (let i = 0; i < count; i += 1) {
    const k = i % inputs.length;
    const one = process.hrtime.bigint();
    const result = spawnSync(process.execPath, ['--no-warnings', '-e', nodeCode, JSON.stringify(inputs[k])], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '' },
    });
    latencies.push(Number(process.hrtime.bigint() - one) / 1e6);
    if (result.status !== 0) {
      errors += 1;
      continue;
    }
    try {
      assert.deepEqual(JSON.parse(result.stdout), expected[k]);
      completed += 1;
    } catch {
      errors += 1;
    }
  }
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(errors, 0, 'node subprocess side reported errors');
  assert.equal(completed, count);
  latencies.sort((a, b) => a - b);
  return { elapsedMs, avgMs: elapsedMs / count, p50Ms: latencies[Math.floor((count - 1) / 2)], maxMs: latencies[count - 1], errors, completed };
}

function timedCpu(args, input) {
  const result = spawnSync('/usr/bin/time', ['-p', ...args], {
    input,
    encoding: 'utf8',
    env: { ...process.env, ARCHWAY_FLOWS_JS_RUNNER_BIN: runnerBin },
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(result.status, 0, `profile run failed: ${result.stderr}`);
  const read = (key) => Number(new RegExp(`^${key}\\s+([0-9.]+)`, 'm').exec(result.stderr)?.[1] ?? 'NaN');
  const real = read('real');
  const cpu = read('user') + read('sys');
  assert.ok(Number.isFinite(real) && Number.isFinite(cpu));
  return { wallMs: real * 1000, cpuMs: cpu * 1000 };
}

function profileLimiters() {
  const n = iterations;
  const sandboxN = 3000;
  const sandbox = timedCpu(
    [exampleBin],
    JSON.stringify({ mode: 'warm', code: sandboxCode, inputs, expected, iterations: sandboxN, warmups: 5 }),
  );
  const nodeLoop = `const { spawnSync } = require('node:child_process'); for (let i = 0; i < ${n}; i += 1) { const r = spawnSync(process.execPath, ['--no-warnings', '-e', ${JSON.stringify(nodeCode)}, ${JSON.stringify(JSON.stringify(inputs[0]))}]); if (r.status !== 0) process.exit(1); }`;
  const node = timedCpu([process.execPath, '--no-warnings', '-e', nodeLoop]);
  const empty = [];
  for (let i = 0; i < 30; i += 1) {
    const t = process.hrtime.bigint();
    const r = spawnSync(process.execPath, ['--no-warnings', '-e', ''], { env: { PATH: process.env.PATH ?? '' } });
    assert.equal(r.status, 0);
    empty.push(Number(process.hrtime.bigint() - t) / 1e6);
  }
  const direct = [];
  for (let i = 0; i < 2000; i += 1) {
    const t = process.hrtime.bigint();
    reference(inputs[i % inputs.length]);
    direct.push(Number(process.hrtime.bigint() - t) / 1e6);
  }
  return {
    sandboxWarmWallMsPerOp: sandbox.wallMs / sandboxN,
    sandboxWarmCpuMsPerOp: sandbox.cpuMs / sandboxN,
    nodeSubprocessWallMsPerOp: node.wallMs / n,
    nodeSubprocessCpuMsPerOp: node.cpuMs / n,
    nodeEmptyStartupMedianMs: median(empty),
    inProcessNodeCallMedianMs: median(direct),
  };
}

for (const bin of [exampleBin, runnerBin]) {
  assert.ok(existsSync(bin), `missing ${bin}; run cargo build --release --example bench_js_sandbox -p flows-sandbox and cargo build --release -p flows-js-runner`);
}

const warmAvg = [];
const warmP50 = [];
const warmMax = [];
const coldAvg = [];
const nodeAvg = [];
const nodeP50 = [];
const nodeMax = [];
let errors = 0;
let sandboxOps = 0;
let nodeOps = 0;
let standbyHits = 0;
let cacheHits = 0;
let fuelTotal = 0;
let limits;

for (let round = 0; round < rounds; round += 1) {
  const warm = runSandbox('warm', iterations, 5);
  warmAvg.push(warm.avgMs);
  warmP50.push(warm.p50Ms);
  warmMax.push(warm.maxMs);
  sandboxOps += warm.completed;
  errors += warm.errors + warm.mismatches;
  standbyHits += warm.standbyHits;
  cacheHits += warm.cacheHits;
  fuelTotal += warm.fuelTotal;
  limits = warm.limits;
  assert.equal(warm.cacheHits, iterations, 'every timed warm iteration must hit the compiled source cache');

  const node = runNodeSubprocesses(iterations);
  nodeAvg.push(node.avgMs);
  nodeP50.push(node.p50Ms);
  nodeMax.push(node.maxMs);
  nodeOps += node.completed;
  errors += node.errors;

  const cold = runSandbox('cold', coldIterations, 0);
  coldAvg.push(cold.avgMs);
  sandboxOps += cold.completed;
  errors += cold.errors + cold.mismatches;
  assert.equal(cold.cacheHits, 0, 'cold iterations must start with an empty source cache');
  assert.equal(cold.cacheMisses, coldIterations);
}

assert.equal(errors, 0);
const warmStats = stats(warmAvg);
const nodeStats = stats(nodeAvg);
const limiter = profileLimiters();

const summary = {
  benchmark: 'js-isolation',
  hardware: { cpu: os.cpus()[0]?.model, cores: os.cpus().length, platform: `${os.type()} ${os.release()}`, arch: os.arch() },
  loadAverageAtStart: os.loadavg(),
  node: process.version,
  alternatingRounds: rounds,
  iterationsPerRound: { warmSandbox: iterations, nodeSubprocess: iterations, coldSandbox: coldIterations },
  sandboxLimits: limits,
  sideA: {
    name: 'flows-sandbox execute_js, warm source cache and standby runner pool, fresh QuickJS context per call, release build',
    avgMsPerOp: warmStats,
    p50MsPerOp: stats(warmP50),
    worstSingleCallMs: stats(warmMax),
    opsPerSecMedian: Number((1000 / warmStats.median).toFixed(1)),
  },
  sideACold: {
    name: 'new WasmSandbox per call, empty source cache, release build',
    avgMsPerOp: stats(coldAvg),
    opsPerSecMedian: Number((1000 / median(coldAvg)).toFixed(1)),
  },
  sideB: {
    name: 'fresh node --no-warnings -e subprocess per call, same function source',
    avgMsPerOp: nodeStats,
    p50MsPerOp: stats(nodeP50),
    worstSingleCallMs: stats(nodeMax),
    opsPerSecMedian: Number((1000 / nodeStats.median).toFixed(1)),
  },
  speedupMedianBOverA: Number((nodeStats.median / warmStats.median).toFixed(2)),
  rangesOverlap: !(warmStats.max < nodeStats.min || nodeStats.max < warmStats.min),
  errorCount: errors,
  workDone: {
    sandboxCompletedOps: sandboxOps,
    nodeCompletedOps: nodeOps,
    outputsEqualExpected: true,
    standbyHitsInTimedWarmLoops: standbyHits,
    sourceCacheHitsInTimedWarmLoops: cacheHits,
    sandboxFuelReportedTotal: fuelTotal,
  },
  limiterProfile: Object.fromEntries(Object.entries(limiter).map(([k, v]) => [k, Number(v.toFixed(4))])),
};
console.log(JSON.stringify(summary, null, 2));
