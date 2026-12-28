import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { runSmoke } from '../runtime-smoke.mjs';

function recordingPools(failure: 'identity' | 'unexpected insert' | 'cleanup' | 'second commit' | 'fl_state_kv' | 'fl_flows') {
  const statements: string[] = [];
  const closed: string[] = [];
  let commits = 0;
  const pool = {
    async query(sql: string) {
      statements.push(sql);
      if (sql.includes('session_user')) {
        return { rows: [{ session_user: 'flows_app', current_user: 'flows_app', safe: failure !== 'identity', nonowner: true, rls: true }] };
      }
      if (sql.startsWith('CREATE TEMP')) throw Object.assign(new Error('denied'), { code: '42501' });
      return { rowCount: 0 };
    },
    async connect() {
      let scope: string | undefined;
      return {
        async query(sql: string, values: string[] = []) {
          statements.push(sql);
          if (sql.startsWith('SELECT set_config')) scope = values[0];
          if (sql === 'COMMIT' && ++commits === 2 && failure === 'second commit') throw new Error('commit failed');
          if (sql.startsWith('INSERT INTO public.fl_flows') && values[1] !== scope && (scope || failure !== 'unexpected insert')) {
            throw Object.assign(new Error('denied'), { code: '42501' });
          }
          if (sql.startsWith('DELETE')) {
            if (scope?.startsWith('smoke_a_')) {
              if (failure === 'cleanup') throw new Error('cleanup failed');
              if (sql.startsWith(`DELETE FROM public.${failure} `)) return { rowCount: 0 };
            }
            return { rowCount: 1 };
          }
          if (sql.startsWith('SELECT title')) return { rows: [{ title: scope }] };
          if (sql.startsWith('SELECT id')) return { rowCount: Number(values[0] === scope?.replace('smoke_', 'smoke_flow_')) };
          if (sql.startsWith('SELECT key')) return { rowCount: Number(values[0] === scope) };
          return { rowCount: 0 };
        },
        release() { statements.push('release'); },
      };
    },
    async end() { closed.push('app'); },
  };
  const tempPool = { query: pool.query, async end() { closed.push('temp'); } };
  const run = () => runSmoke(pool as unknown as Pool, tempPool as unknown as Pool);
  return { run, statements, closed };
}

test('smoke rejects unsafe identity before issuing any DML', async () => {
  const { run, statements, closed } = recordingPools('identity');
  await assert.rejects(run(), { code: 'ERR_ASSERTION' });
  assert.equal(statements.length, 1);
  assert.deepEqual(closed, ['app', 'temp']);
});

test('smoke rolls back a successful unscoped insert and cleans both committed pairs', async () => {
  const { run, statements, closed } = recordingPools('unexpected insert');
  await assert.rejects(run(), /Missing expected rejection/);
  const insert = statements.findLastIndex(sql => sql.startsWith('INSERT'));
  assert.equal(statements[insert - 1], 'BEGIN');
  assert.deepEqual(statements.slice(insert + 1, insert + 3), ['ROLLBACK', 'release']);
  assert.equal(statements.filter(sql => sql.startsWith('DELETE')).length, 4);
  assert.deepEqual(closed, ['app', 'temp']);
});

test('smoke only cleans committed pairs after a commit failure', async () => {
  const { run, statements, closed } = recordingPools('second commit');
  await assert.rejects(run(), /commit failed/);
  assert.equal(statements.filter(sql => sql.startsWith('DELETE')).length, 2);
  assert.deepEqual(closed, ['app', 'temp']);
});

test('smoke attempts the second cleanup after the first fails and reports failure', async () => {
  const { run, statements, closed } = recordingPools('cleanup');
  await assert.rejects(run(), /cleanup failed/);
  assert.equal(statements.filter(sql => sql.startsWith('DELETE FROM public.fl_state_kv')).length, 2);
  assert.equal(statements.filter(sql => sql.startsWith('DELETE FROM public.fl_flows')).length, 1);
  assert.deepEqual(closed, ['app', 'temp']);
});

for (const table of ['fl_state_kv', 'fl_flows'] as const) {
  test(`smoke fails when cleanup deletes no row from ${table}`, async () => {
    const { run, closed } = recordingPools(table);
    await assert.rejects(run(), { code: 'ERR_ASSERTION', actual: 0, expected: 1 });
    assert.deepEqual(closed, ['app', 'temp']);
  });
}
