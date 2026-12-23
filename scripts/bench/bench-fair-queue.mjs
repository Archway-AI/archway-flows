#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const workerDir = path.join(repoRoot, 'crates', 'flows-worker');
const testName = 'wave2_4_phase2_e2e';

function positiveInt(name, fallback) {
  const raw = process.env[name] ?? String(fallback);
  assert.match(raw, /^\d+$/, `${name} must be a positive integer`);
  const value = Number(raw);
  assert.ok(value >= 1, `${name} must be at least 1`);
  return value;
}

const runs = positiveInt('FLOWS_BENCH_FAIR_RUNS', 5);
assert.ok(runs >= 5, 'FLOWS_BENCH_FAIR_RUNS must be at least 5 for end to end benchmarks');

const temporalCheck = spawnSync('temporal', ['--version'], { encoding: 'utf8' });
assert.equal(temporalCheck.status, 0, 'the temporal CLI must be on PATH to start a local dev server');

function buildTestBinary() {
  const build = spawnSync(
    'cargo',
    ['test', '--release', '-p', 'flows-worker', '--test', testName, '--no-run', '--message-format=json'],
    { cwd: repoRoot, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
  );
  assert.equal(build.status, 0, `cargo build failed: ${build.stderr}`);
  const artifacts = build.stdout
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line))
    .filter((msg) => msg.reason === 'compiler-artifact' && msg.target?.name === testName && msg.executable);
  assert.ok(artifacts.length > 0, 'no test executable found');
  return artifacts[artifacts.length - 1].executable;
}

function toMs(value, unit) {
  const n = Number(value);
  if (unit === 'ms') return n;
  if (unit === 's') return n * 1000;
  if (unit === 'µs' || unit === 'us') return n / 1000;
  if (unit === 'ns') return n / 1e6;
  throw new Error(`unknown duration unit ${unit}`);
}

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
    median: Number(median(values).toFixed(2)),
    min: Number(min.toFixed(2)),
    max: Number(max.toFixed(2)),
    range: Number((max - min).toFixed(2)),
  };
}

const executable = buildTestBinary();
const line =
  /(\d+) runs completed with noisy peak (\d+), quiet last ([\d.]+)(ms|µs|us|ns|s), noisy last ([\d.]+)(ms|µs|us|ns|s)/;

const quiet = [];
const noisy = [];
const wall = [];
const peaks = [];
let errors = 0;
let completedRuns = 0;

for (let i = 0; i < runs; i += 1) {
  const started = process.hrtime.bigint();
  const result = spawnSync(executable, ['--exact', testName, '--nocapture', '--test-threads=1'], {
    cwd: workerDir,
    encoding: 'utf8',
    env: { ...process.env },
    maxBuffer: 64 * 1024 * 1024,
  });
  wall.push(Number(process.hrtime.bigint() - started) / 1e6);
  const output = `${result.stdout}\n${result.stderr}`;
  const match = line.exec(output);
  if (result.status !== 0 || !/test result: ok\. 1 passed; 0 failed/.test(output) || !match) {
    errors += 1;
    continue;
  }
  assert.equal(Number(match[1]), 20);
  completedRuns += Number(match[1]);
  peaks.push(Number(match[2]));
  quiet.push(toMs(match[3], match[4]));
  noisy.push(toMs(match[5], match[6]));
}

assert.equal(errors, 0, `${errors} of ${runs} fair queue runs failed`);
assert.equal(completedRuns, runs * 20);
for (let i = 0; i < runs; i += 1) assert.ok(quiet[i] < noisy[i], 'quiet tenant must finish before the noisy burst');

const noisyDelayMs = 120;
const noisyRuns = 16;
const perTenantLimit = 2;
const noisyFloorMs = (noisyRuns / perTenantLimit) * noisyDelayMs;
const quietStats = stats(quiet);
const noisyStats = stats(noisy);

const summary = {
  benchmark: 'fair-queue',
  hardware: { cpu: os.cpus()[0]?.model, cores: os.cpus().length, platform: `${os.type()} ${os.release()}`, arch: os.arch() },
  loadAverageAtStart: os.loadavg(),
  node: process.version,
  runs,
  workload: {
    test: `cargo test --release -p flows-worker --test ${testName}`,
    noisyTenantRuns: noisyRuns,
    quietTenantRuns: 4,
    perTenantConcurrencyLimit: perTenantLimit,
    noisyConnectDelayMs: noisyDelayMs,
    quietConnectDelayMs: 10,
    burstStartedTogether: true,
  },
  quietTenantLastCompletionMs: quietStats,
  noisyTenantLastCompletionMs: noisyStats,
  noisyFloorMsFromLimitAndDelay: noisyFloorMs,
  noisyOverFloorMsMedian: Number((noisyStats.median - noisyFloorMs).toFixed(2)),
  quietToNoisyRatioMedian: Number((quietStats.median / noisyStats.median).toFixed(3)),
  peakInFlightNoisyPerRun: peaks,
  testProcessWallMs: stats(wall),
  errorCount: errors,
  workDone: {
    completedRunsTotal: completedRuns,
    expectedRunsTotal: runs * 20,
    testAssertedNoisyConnectCalls: 16,
    testAssertedQuietConnectCalls: 4,
    testAssertedReplayOfEveryRun: true,
  },
};
console.log(JSON.stringify(summary, null, 2));
