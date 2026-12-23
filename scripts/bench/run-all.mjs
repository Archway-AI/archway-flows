#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const benchDir = path.join(repoRoot, 'scripts', 'bench');
const targetDir = process.env.CARGO_TARGET_DIR ?? path.join(repoRoot, 'target');
const env = { ...process.env, CARGO_TARGET_DIR: targetDir };
const skipFair = process.env.FLOWS_BENCH_SKIP_FAIR_QUEUE === '1';

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    ...options,
  });
  assert.equal(result.status, 0, `${command} ${args.join(' ')} failed with status ${result.status}\n${result.stderr}`);
  return result.stdout;
}

function version(command, args) {
  return run(command, args).trim().split('\n')[0];
}

const loadAverageBefore = os.loadavg();

run('cargo', ['build', '--release', '--example', 'bench_js_sandbox', '-p', 'flows-sandbox']);
run('cargo', ['build', '--release', '--example', 'bench_kernel_eval', '-p', 'flows-kernel']);
run('cargo', ['build', '--release', '-p', 'flows-js-runner']);

const configDist = path.join(repoRoot, 'packages', 'config', 'dist', 'index.js');
if (!existsSync(configDist)) {
  const localTsc = path.join(repoRoot, 'packages', 'config', 'node_modules', 'typescript', 'bin', 'tsc');
  assert.ok(existsSync(localTsc), 'run pnpm install so packages/config can build');
  run(process.execPath, [localTsc, '-b', 'packages/config']);
}

function runBench(file) {
  const stdout = run(process.execPath, [path.join(benchDir, file)]);
  return JSON.parse(stdout);
}

const jsIsolation = runBench('bench-js-isolation.mjs');
const kernel = runBench('bench-kernel-throughput.mjs');
const fairQueue = skipFair ? null : runBench('bench-fair-queue.mjs');

let hotpaths = null;
if (process.env.FLOWS_BENCH_DATABASE_URL) {
  const stdout = run(process.execPath, [path.join(repoRoot, 'scripts', 'bench-hotpaths.mjs')]);
  hotpaths = stdout
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line));
  assert.ok(hotpaths.length > 0, 'bench-hotpaths produced no results');
}

const jsA = jsIsolation.sideA.avgMsPerOp;
const jsB = jsIsolation.sideB.avgMsPerOp;
const benchmarks = [
  {
    name: 'js-isolation',
    runs: jsIsolation.alternatingRounds,
    median: jsA.median,
    min: jsA.min,
    max: jsA.max,
    unit: 'ms per call, sandbox warm',
    comparisonMedian: jsB.median,
    comparisonUnit: 'ms per call, fresh node subprocess',
    errorCount: jsIsolation.errorCount,
    workDone: jsIsolation.workDone,
  },
  ...kernel.sections.map((section) => ({
    name: `kernel-${section.benchmark}`,
    runs: kernel.alternatingRounds,
    median: section.rustRelease.totalMs.median,
    min: section.rustRelease.totalMs.min,
    max: section.rustRelease.totalMs.max,
    unit: `ms per ${section.opsPerPass} ops, Rust release`,
    comparisonMedian: section.typescript.totalMs.median,
    comparisonUnit: 'ms, TypeScript',
    errorCount: kernel.errorCount,
    workDone: kernel.workDone,
  })),
];
if (fairQueue) {
  benchmarks.push({
    name: 'fair-queue',
    runs: fairQueue.runs,
    median: fairQueue.quietTenantLastCompletionMs.median,
    min: fairQueue.quietTenantLastCompletionMs.min,
    max: fairQueue.quietTenantLastCompletionMs.max,
    unit: 'ms until last quiet tenant run completes',
    comparisonMedian: fairQueue.noisyTenantLastCompletionMs.median,
    comparisonUnit: 'ms until last noisy tenant run completes',
    errorCount: fairQueue.errorCount,
    workDone: fairQueue.workDone,
  });
}

const totalErrors = benchmarks.reduce((sum, b) => sum + b.errorCount, 0);
assert.equal(totalErrors, 0, 'benchmarks reported errors');

const summary = {
  generatedAt: new Date().toISOString(),
  environment: {
    cpu: os.cpus()[0]?.model,
    cpuCount: os.cpus().length,
    memoryGiB: Math.round(os.totalmem() / 1024 ** 3),
    os: `${os.type()} ${os.release()}`,
    arch: os.arch(),
    loadAverageBefore: loadAverageBefore.map((v) => Number(v.toFixed(2))),
    loadAverageAfter: os.loadavg().map((v) => Number(v.toFixed(2))),
    rustc: version('rustc', ['--version']),
    cargo: version('cargo', ['--version']),
    node: process.version,
    releaseProfile: 'cargo release profile, lto thin, opt-level 3 (workspace default)',
  },
  benchmarks,
  postgresHotpaths: hotpaths ?? 'skipped, set FLOWS_BENCH_DATABASE_URL and FLOWS_BENCH_APP_PASSWORD to include',
  totalErrorCount: totalErrors,
  details: { jsIsolation, kernel, fairQueue },
};
console.log(JSON.stringify(summary, null, 2));
