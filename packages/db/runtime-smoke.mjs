#!/usr/bin/env node
// Run inside flows-api to check the configured runtime connection after db-init.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createPool, withOrgTx } from './dist/index.js';

export async function runSmoke(pool, tempPool) {
  const suffix = randomUUID().replaceAll('-', '');
  const orgA = `smoke_a_${suffix}`;
  const orgB = `smoke_b_${suffix}`;
  const idA = `smoke_flow_a_${suffix}`;
  const idB = `smoke_flow_b_${suffix}`;
  const committed = [];
  const errors = [];
  try {
    const identity = await pool.query(`SELECT session_user AS session_user, current_user AS current_user,
      r.rolcanlogin AND r.rolinherit AND NOT r.rolsuper AND NOT r.rolbypassrls AND NOT r.rolcreatedb AND NOT r.rolcreaterole AND NOT r.rolreplication AS safe,
      c.relowner <> r.oid AND NOT pg_has_role(r.oid, c.relowner, 'MEMBER') AS nonowner,
      row_security_active(c.oid) AS rls
      FROM pg_catalog.pg_roles r JOIN pg_catalog.pg_class c ON c.oid = 'public.fl_flows'::regclass
      WHERE r.rolname = current_user`);
    assert.deepEqual(identity.rows, [{ session_user: 'flows_app', current_user: 'flows_app', safe: true, nonowner: true, rls: true }]);
    for (const [org, id] of [[orgA, idA], [orgB, idB]]) {
      await withOrgTx(pool, org, async (c) => {
        await c.query('INSERT INTO public.fl_flows (id, org_id, slug, title) VALUES ($1, $2, $1, $3)', [id, org, org]);
        await c.query("INSERT INTO public.fl_state_kv (org_id, namespace, key, value_json) VALUES ($1, 'runtime-smoke', $2, '{}'::jsonb)", [org, suffix]);
      });
      committed.push([org, id]);
    }
    await withOrgTx(pool, orgA, async (c) => {
      assert.equal((await c.query('SELECT id FROM public.fl_flows WHERE id = $1', [idA])).rowCount, 1);
      assert.equal((await c.query("SELECT key FROM public.fl_state_kv WHERE org_id = $1 AND namespace = 'runtime-smoke' AND key = $2", [orgA, suffix])).rowCount, 1);
    });
    await withOrgTx(pool, orgB, async (c) => {
      assert.equal((await c.query('SELECT id FROM public.fl_flows WHERE id = $1', [idB])).rowCount, 1);
      assert.equal((await c.query('SELECT id FROM public.fl_flows WHERE id = $1', [idA])).rowCount, 0);
      assert.equal((await c.query("UPDATE public.fl_flows SET title = 'wrong' WHERE id = $1", [idA])).rowCount, 0);
      assert.equal((await c.query("SELECT key FROM public.fl_state_kv WHERE org_id = $1 AND namespace = 'runtime-smoke' AND key = $2", [orgA, suffix])).rowCount, 0);
      await c.query('SAVEPOINT wrong_org');
      await assert.rejects(c.query('INSERT INTO public.fl_flows (id, org_id, slug, title) VALUES ($1, $2, $1, $1)', [`bad_${suffix}`, orgA]), { code: '42501' });
      await c.query('ROLLBACK TO SAVEPOINT wrong_org');
    });
    assert.equal((await pool.query('SELECT id FROM public.fl_flows WHERE id = $1', [idA])).rowCount, 0);
    const unscoped = await pool.connect();
    let rolledBack = false;
    try {
      await unscoped.query('BEGIN');
      try {
        await assert.rejects(unscoped.query('INSERT INTO public.fl_flows (id, org_id, slug, title) VALUES ($1, $2, $1, $1)', [`unscoped_${suffix}`, orgA]), { code: '42501' });
      } finally {
        await unscoped.query('ROLLBACK');
        rolledBack = true;
      }
    } finally {
      unscoped.release(!rolledBack);
    }
    await withOrgTx(pool, orgA, async (c) => {
      assert.equal((await c.query('SELECT title FROM public.fl_flows WHERE id = $1', [idA])).rows[0]?.title, orgA);
    });
    await assert.rejects(tempPool.query('CREATE TEMP TABLE flows_runtime_smoke (id integer)'), { code: '42501' });
  } catch (error) {
    errors.push(error);
  } finally {
    for (const [org, id] of committed) {
      try {
        await withOrgTx(pool, org, async (c) => {
          const state = await c.query("DELETE FROM public.fl_state_kv WHERE org_id = $1 AND namespace = 'runtime-smoke' AND key = $2", [org, suffix]);
          assert.equal(state.rowCount, 1, 'Expected to delete one runtime smoke row from fl_state_kv');
          const flow = await c.query('DELETE FROM public.fl_flows WHERE id = $1 AND org_id = $2', [id, org]);
          assert.equal(flow.rowCount, 1, 'Expected to delete one runtime smoke row from fl_flows');
        });
      } catch (error) {
        errors.push(error);
      }
    }
    for (const connectionPool of [pool, tempPool]) {
      try {
        await connectionPool.end();
      } catch (error) {
        errors.push(error);
      }
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, 'Runtime smoke and cleanup errors');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  const options = { max: 1, connectionTimeoutMillis: 5000, statement_timeout: 5000, query_timeout: 10000 };
  await runSmoke(createPool(process.env.DATABASE_URL, options), createPool(process.env.DATABASE_URL, options));
  console.log('flows-api runtime tenant isolation smoke passed');
}
