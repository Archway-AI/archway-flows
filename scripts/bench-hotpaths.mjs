#!/usr/bin/env node
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { applyControlPlaneSchema, createPool, withOrgTx } from '../packages/db/dist/index.js';
import { consumeRunQuota, recordStepUsage } from '../apps/api/dist/governance.js';

const url = process.env.FLOWS_BENCH_DATABASE_URL;
if (!url) {
  console.error('Set FLOWS_BENCH_DATABASE_URL pointing to a dedicated Postgres 18 benchmark database');
  process.exit(1);
}
const appPassword = process.env.FLOWS_BENCH_APP_PASSWORD;
if (!appPassword || appPassword.length < 16) {
  console.error('Set FLOWS_BENCH_APP_PASSWORD (at least 16 characters) for the benchmark runtime role');
  process.exit(1);
}
const appRole = process.env.FLOWS_BENCH_APP_ROLE ?? 'flows_app';
if (!/^[a-z_][a-z0-9_]{0,62}$/.test(appRole)) {
  console.error(`FLOWS_BENCH_APP_ROLE must be a valid lowercase SQL identifier (got ${appRole})`);
  process.exit(1);
}
const rawOps = process.env.FLOWS_BENCH_OPS ?? '400';
if (!/^\d+$/.test(rawOps)) {
  console.error(`FLOWS_BENCH_OPS must be a positive integer (got ${rawOps})`);
  process.exit(1);
}
const totalOps = Number(rawOps);
if (!Number.isSafeInteger(totalOps) || totalOps < 1 || totalOps > 100_000) {
  console.error(`FLOWS_BENCH_OPS must be between 1 and 100000 (got ${rawOps})`);
  process.exit(1);
}
const poolMax = 32;
const fixedNow = 1797768000;

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx];
}

function summarize(name, latencies, elapsedMs, sqlCount, requestedConcurrency) {
  const sorted = [...latencies].sort((a, b) => a - b);
  const opsSec = (latencies.length / (elapsedMs / 1000)).toFixed(1);
  console.log(
    JSON.stringify({
      benchmark: name,
      ops: latencies.length,
      requested_concurrency: requestedConcurrency,
      pool_max: poolMax,
      elapsed_ms: Number(elapsedMs.toFixed(1)),
      ops_per_sec: Number(opsSec),
      p50_ms: Number(percentile(sorted, 0.5).toFixed(2)),
      p95_ms: Number(percentile(sorted, 0.95).toFixed(2)),
      p99_ms: Number(percentile(sorted, 0.99).toFixed(2)),
      avg_sql_queries_per_op: Number((sqlCount / latencies.length).toFixed(2)),
    }),
  );
}

async function runPool(concurrency, count, worker) {
  let next = 0;
  let failed = false;
  const latencies = [];
  const t0 = performance.now();
  const settled = await Promise.allSettled(
    Array.from({ length: concurrency }, async () => {
      while (!failed) {
        const idx = next++;
        if (idx >= count) return;
        const s0 = performance.now();
        try {
          await worker(idx);
        } catch (err) {
          failed = true;
          throw err;
        }
        latencies.push(performance.now() - s0);
      }
    }),
  );
  const firstRejection = settled.find((r) => r.status === 'rejected');
  if (firstRejection && firstRejection.status === 'rejected') {
    throw firstRejection.reason;
  }
  return { latencies, elapsedMs: performance.now() - t0 };
}

function instrumentPool(pool) {
  let queries = 0;
  return {
    async connect() {
      const client = await pool.connect();
      const origQuery = client.query;
      const origRelease = client.release;
      client.query = function instrumentedQuery(...args) {
        queries++;
        return Reflect.apply(origQuery, this, args);
      };
      client.release = function instrumentedRelease(...args) {
        client.query = origQuery;
        client.release = origRelease;
        return Reflect.apply(origRelease, this, args);
      };
      return client;
    },
    resetCount() {
      const c = queries;
      queries = 0;
      return c;
    },
  };
}

const admin = createPool(url, { max: 4 });
let rawPool;
const suffix = randomUUID().replaceAll('-', '').slice(0, 10);
const org = `bench_${suffix}`;
let seeded = false;
let primaryError = null;

try {
  if (process.env.FLOWS_BENCH_BOOTSTRAP === '1') {
    await applyControlPlaneSchema(admin, { appRole, appPassword });
  }
  const runtimeUrl = new URL(url);
  runtimeUrl.username = appRole;
  runtimeUrl.password = appPassword;
  rawPool = createPool(runtimeUrl.toString(), { max: poolMax });
  const admitPool = instrumentPool(rawPool);
  const stepPool = instrumentPool(rawPool);

  const warmupRuns = 10;
  const requiredRuns = warmupRuns + 4 * totalOps + 1000;
  const requiredSteps = totalOps * 3 + 1000;
  await withOrgTx(rawPool, org, async (client) => {
    await client.query(
      `INSERT INTO fl_org_quotas (org_id,max_runs_per_day,max_runs_per_month,max_steps_per_month,max_concurrent_runs,updated_by)
       VALUES ($1,$2,$3,$4,10000,'bench')`,
      [org, requiredRuns, requiredRuns * 2, requiredSteps * 10],
    );
  });
  seeded = true;

  for (let i = 0; i < warmupRuns; i++) {
    await withOrgTx(rawPool, org, (client) => consumeRunQuota(client, org, fixedNow));
  }
  let expectedRuns = warmupRuns;
  let expectedSteps = 0;

  for (const concurrency of [1, 16, 64]) {
    admitPool.resetCount();
    const { latencies, elapsedMs } = await runPool(concurrency, totalOps, async () => {
      await withOrgTx(admitPool, org, (client) => consumeRunQuota(client, org, fixedNow));
    });
    const sqlCount = admitPool.resetCount();
    expectedRuns += totalOps;
    summarize(`consumeRunQuota_hot_org_c${concurrency}`, latencies, elapsedMs, sqlCount, concurrency);
  }

  admitPool.resetCount();
  stepPool.resetCount();
  const mixOps = totalOps;
  const [admitSettled, stepSettled] = await Promise.allSettled([
    runPool(16, mixOps, async () => {
      await withOrgTx(admitPool, org, (client) => consumeRunQuota(client, org, fixedNow));
    }),
    runPool(16, mixOps, async () => {
      await withOrgTx(stepPool, org, (client) => recordStepUsage(client, org, 3, fixedNow));
    }),
  ]);
  if (admitSettled.status === 'rejected') throw admitSettled.reason;
  if (stepSettled.status === 'rejected') throw stepSettled.reason;
  const admitRes = admitSettled.value;
  const stepRes = stepSettled.value;
  const admitSql = admitPool.resetCount();
  const stepSql = stepPool.resetCount();
  expectedRuns += mixOps;
  expectedSteps += mixOps * 3;
  summarize('mixed_admit_c16_under_step_load', admitRes.latencies, admitRes.elapsedMs, admitSql, 16);
  summarize('mixed_step_c16_under_admit_load', stepRes.latencies, stepRes.elapsedMs, stepSql, 16);

  const verify = await withOrgTx(rawPool, org, (client) =>
    client.query("SELECT period_kind, runs_started::text, steps_recorded::text FROM fl_usage_meters ORDER BY period_kind"),
  );
  assert.equal(verify.rows.length, 2);
  for (const row of verify.rows) {
    assert.equal(Number(row.runs_started), expectedRuns, `runs_started mismatch for ${row.period_kind}`);
    assert.equal(Number(row.steps_recorded), expectedSteps, `steps_recorded mismatch for ${row.period_kind}`);
  }
  console.log(JSON.stringify({ parity_ok: true, expectedRuns, expectedSteps }));
} catch (err) {
  primaryError = err;
  throw err;
} finally {
  let cleanupError = null;
  if (rawPool && seeded) {
    try {
      await withOrgTx(rawPool, org, async (client) => {
        await client.query('DELETE FROM fl_usage_meters WHERE org_id=$1', [org]);
        await client.query('DELETE FROM fl_org_quotas WHERE org_id=$1', [org]);
      });
    } catch (err) {
      cleanupError = err;
    }
  }
  if (rawPool) {
    await rawPool.end().catch((err) => {
      cleanupError ??= err;
    });
  }
  await admin.end().catch((err) => {
    cleanupError ??= err;
  });
  if (cleanupError) {
    console.error('Benchmark cleanup failed:', cleanupError);
    if (!primaryError) throw cleanupError;
  }
}
