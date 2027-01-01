import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool, PoolClient } from 'pg';
import {
  DEFAULT_POOL_CONNECTION_TIMEOUT_MS,
  DEFAULT_POOL_IDLE_TIMEOUT_MS,
  MIN_POSTGRES_SERVER_VERSION_NUM,
  assertPostgresVersionSupported,
  createPool,
} from '../dist/index.js';

test('createPool sets safe default timeouts, forwards statement_timeout, and handles idle errors without crashing', async () => {
  const received: Array<{ message: string; client: unknown }> = [];
  const pool = createPool('postgresql://user:pass@127.0.0.1:5432/nonexistent', {
    statement_timeout: 15_000,
    onError: (err, client) => {
      received.push({ message: err.message, client });
    },
  });
  try {
    const opts = pool.options as {
      connectionTimeoutMillis?: number;
      idleTimeoutMillis?: number;
      statement_timeout?: number;
      max?: number;
    };
    assert.equal(opts.max, 32);
    assert.equal(opts.connectionTimeoutMillis, DEFAULT_POOL_CONNECTION_TIMEOUT_MS);
    assert.equal(opts.idleTimeoutMillis, DEFAULT_POOL_IDLE_TIMEOUT_MS);
    assert.equal(opts.statement_timeout, 15_000);
    assert.ok(pool.listenerCount('error') >= 1);

    const fakeClient = {} as PoolClient;
    assert.doesNotThrow(() => {
      pool.emit('error', new Error('terminating connection due to administrator command'), fakeClient);
    });
    assert.equal(received.length, 1);
    assert.equal(received[0]?.message, 'terminating connection due to administrator command');
    assert.equal(received[0]?.client, fakeClient);
  } finally {
    await pool.end();
  }
});

test('createPool default error listener logs structured JSON to stderr and survives throwing onError hooks', async () => {
  const chunks: string[] = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stderr.write;

  const defaultPool = createPool('postgresql://user:pass@127.0.0.1:5432/nonexistent', {
    connectionTimeoutMillis: 2_500,
    idleTimeoutMillis: 5_000,
  });
  const throwingHookPool = createPool('postgresql://user:pass@127.0.0.1:5432/nonexistent', {
    onError: () => {
      throw new Error('hook exploded');
    },
  });
  try {
    assert.equal(defaultPool.options.connectionTimeoutMillis, 2_500);
    assert.equal(defaultPool.options.idleTimeoutMillis, 5_000);
    assert.doesNotThrow(() => {
      defaultPool.emit('error', new Error('idle socket closed'), {} as PoolClient);
      throwingHookPool.emit('error', new Error('idle socket closed'), {} as PoolClient);
    });
  } finally {
    process.stderr.write = origWrite;
    await defaultPool.end();
    await throwingHookPool.end();
  }

  const parsed = JSON.parse(chunks.join('').trim()) as Record<string, unknown>;
  assert.equal(parsed.level, 'error');
  assert.equal(parsed.component, 'flows_db_pool');
  assert.equal(parsed.error, 'idle socket closed');
});

test('assertPostgresVersionSupported accepts PostgreSQL 18+ and fails clearly on older or invalid versions', async () => {
  const mockPool = (server_version_num: string, server_version: string): Pool =>
    ({
      query: async () => ({ rows: [{ server_version_num, server_version }] }),
    }) as unknown as Pool;

  const ok18 = await assertPostgresVersionSupported(mockPool('180000', '18.0'));
  assert.deepEqual(ok18, { serverVersionNum: 180000, serverVersion: '18.0' });

  const ok19 = await assertPostgresVersionSupported(mockPool('190001', '19.1 (Debian)'));
  assert.deepEqual(ok19, { serverVersionNum: 190001, serverVersion: '19.1 (Debian)' });

  await assert.rejects(
    assertPostgresVersionSupported(mockPool('170004', '17.4')),
    /PostgreSQL 18\+.*180000.*RETURNING OLD\.\*.*17\.4.*170004/,
  );

  await assert.rejects(
    assertPostgresVersionSupported(mockPool('160002', '16.2')),
    /PostgreSQL 18\+.*16\.2/,
  );

  await assert.rejects(
    assertPostgresVersionSupported(mockPool('', '')),
    new RegExp(`>= ${MIN_POSTGRES_SERVER_VERSION_NUM}`),
  );
});

test('assertPostgresVersionSupported succeeds against live PostgreSQL 18 when configured', async (t) => {
  const url = process.env.FLOWS_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) {
    t.skip('DATABASE_URL not configured');
    return;
  }
  const pool = createPool(url, { connectionTimeoutMillis: 2_000 });
  t.after(async () => {
    await pool.end();
  });
  try {
    await pool.query('SELECT 1');
  } catch (error) {
    if (process.env.FLOWS_REQUIRE_PG === '1' || process.env.FLOWS_TEST_DATABASE_URL) throw error;
    t.skip('Postgres unavailable');
    return;
  }
  const version = await assertPostgresVersionSupported(pool);
  assert.ok(version.serverVersionNum >= MIN_POSTGRES_SERVER_VERSION_NUM);
});
