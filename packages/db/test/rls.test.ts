import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { applyControlPlaneSchema, assertNonPrivilegedRuntimeRole, createPool, loadMigrationsManifest, lookupSubscriptionByTokenHash, withOrgTx, RunsRepository } from '../dist/index.js';

const url = process.env.FLOWS_TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://flows_admin:flows_dev_password@127.0.0.1:15439/archway_flows_dev';
const password = process.env.FLOWS_TEST_APP_PASSWORD ?? 'flows_test_app_password_2026';
const required = process.env.FLOWS_REQUIRE_PG === '1' || Boolean(process.env.FLOWS_TEST_DATABASE_URL);
const tables = ['fl_flows', 'fl_flow_versions', 'fl_trigger_subscriptions', 'fl_runs', 'fl_run_steps', 'fl_state_kv', 'fl_dedupe_keys', 'fl_pinned_data', 'fl_config_revisions', 'fl_org_quotas', 'fl_usage_meters', 'fl_audit_log'];

test('Postgres 18 enforces tenant isolation and immutable records', async (t) => {
  const admin = createPool(url, { connectionTimeoutMillis: 2000 });
  try {
    try { await admin.query('SELECT 1'); } catch (error) {
      if (required) throw error;
      t.skip('Postgres unavailable; set FLOWS_REQUIRE_PG=1 to require it');
      return;
    }
    const version = await admin.query("SELECT current_setting('server_version_num')::integer AS version");
    assert.ok(version.rows[0].version >= 180000, 'Postgres 18 or newer is required');
    const roleExists = await admin.query("SELECT 1 FROM pg_roles WHERE rolname='flows_app'");
    if (!roleExists.rowCount || process.env.FLOWS_TEST_BOOTSTRAP === '1') {
      await applyControlPlaneSchema(admin, { appPassword: password });
      // Re-applying all migrations through 0010 + setup-app-role must be cleanly idempotent.
      await applyControlPlaneSchema(admin, { appPassword: password });
    } else {
      const schema = await admin.query("SELECT to_regclass('public.fl_flows') AS table_name");
      if (!schema.rows[0].table_name) throw new Error('flows_app already exists but this database has not been initialized; use an isolated cluster or explicitly set FLOWS_TEST_BOOTSTRAP=1 to reset its password and initialize it');
    }
    const migration = await admin.query(`SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='fl_runs' AND column_name IN ('person_key', 'cancel_on_withdrawal', 'is_error_handler', 'is_embedded_child')`);
    assert.equal(migration.rowCount, 4, '0002 migration must be applied');
    assert.equal((await admin.query("SELECT to_regclass('public.idx_fl_runs_active_person_withdrawal') AS index_name")).rows[0].index_name, 'idx_fl_runs_active_person_withdrawal');
    const rls = await admin.query("SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = ANY($1::regclass[])", [tables.map(table => `public.${table}`)]);
    assert.equal(rls.rowCount, tables.length);
    for (const row of rls.rows) assert.ok(row.relrowsecurity && row.relforcerowsecurity, row.relname);
    const runtimeUrl = new URL(url);
    runtimeUrl.username = 'flows_app';
    runtimeUrl.password = password;
    const pool = createPool(runtimeUrl.toString(), { connectionTimeoutMillis: 2000 });
    const unscoped = await pool.connect();
    try {
      const role = await pool.query(`SELECT session_user AS login, current_user AS username,
        rolcanlogin, rolinherit, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication
        FROM pg_roles WHERE rolname = current_user`);
      assert.deepEqual(role.rows[0], {
        login: 'flows_app', username: 'flows_app', rolcanlogin: true, rolinherit: true,
        rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false,
      });
      await assertNonPrivilegedRuntimeRole(pool);
      await assert.rejects(assertNonPrivilegedRuntimeRole(admin), /Runtime role must not be privileged/);
      const suffix = randomUUID().replaceAll('-', '');
      const orgA = `a_${suffix}`;
      const orgB = `b_${suffix}`;
      const ids = (org: string) => ({ flow: `f_${org}`, version: `v_${org}`, sub: `s_${org}`, run: `r_${org}`, step: `st_${org}`, rev: `c_${org}`, audit: `au_${org}`, token: `hash_${org}` });
      async function seed(org: string) {
        const id = ids(org);
        await withOrgTx(pool, org, async (c) => {
          await c.query('INSERT INTO fl_flows (id,org_id,slug,title) VALUES ($1,$2,$3,$4)', [id.flow, org, `flow-${suffix}`, 'test']);
          await c.query("INSERT INTO fl_flow_versions (id,org_id,flow_id,version_num,definition_json,content_sha256,published_by) VALUES ($1,$2,$3,1,'{}','hash','test')", [id.version, org, id.flow]);
          await c.query("INSERT INTO fl_trigger_subscriptions (id,org_id,flow_id,flow_version_id,trigger_kind,subscription_token_hash) VALUES ($1,$2,$3,$4,'webhook',$5)", [id.sub, org, id.flow, id.version, id.token]);
          const runs = new RunsRepository(c);
          const inserted = await runs.insert({ id: id.run, org_id: org, flow_id: id.flow, flow_version_id: id.version, workflow_id: `wf_${org}`, run_id: 'run', status: 'running', person_key: `person_${org}`, cancel_on_withdrawal: true, is_error_handler: false });
          assert.equal(inserted.person_key, `person_${org}`);
          assert.equal(inserted.cancel_on_withdrawal, true);
          assert.equal(inserted.is_error_handler, false);
          assert.ok((await runs.list()).some(run => run.id === id.run));
          await c.query("INSERT INTO fl_run_steps (id,org_id,run_record_id,node_id,status) VALUES ($1,$2,$3,'node','running')", [id.step, org, id.run]);
          await c.query("INSERT INTO fl_state_kv (org_id,namespace,key,value_json) VALUES ($1,'ns','key','{}')", [org]);
          await c.query("INSERT INTO fl_dedupe_keys (org_id,scope,dedupe_key) VALUES ($1,'scope','key')", [org]);
          await c.query("INSERT INTO fl_pinned_data (org_id,flow_id,node_id,payload_json,updated_by) VALUES ($1,$2,'node','{}','test')", [org, id.flow]);
          await c.query("INSERT INTO fl_config_revisions (id,org_id,revision,plan_hash,content_sha256,snapshot_json,applied_by) VALUES ($1,$2,'rev','plan','sha','{}','test')", [id.rev, org]);
          await c.query("INSERT INTO fl_org_quotas (org_id,max_runs_per_day,max_runs_per_month,max_steps_per_month,max_concurrent_runs,updated_by) VALUES ($1,100,1000,10000,10,'test')", [org]);
          await c.query("INSERT INTO fl_usage_meters (org_id,period_kind,period_key,runs_started,steps_recorded) VALUES ($1,'day','2026-12-20',1,5)", [org]);
          await c.query("INSERT INTO fl_audit_log (id,org_id,actor_id,actor_role,action,resource_type,resource_id,summary,metadata_json) VALUES ($1,$2,'actor','admin','flow.created','flow',$3,'created','{}')", [id.audit, org, id.flow]);
        });
      }
      // Hold a fresh connection before any transaction assigns this custom GUC.
      assert.equal((await unscoped.query("SELECT current_setting('app.org_id', true) AS org")).rows[0].org, null);
      await seed(orgA);
      await seed(orgB);
      const upgradeClient = await admin.connect();
      try {
        await upgradeClient.query('BEGIN');
        await upgradeClient.query('GRANT UPDATE (content_sha256) ON fl_flow_versions TO PUBLIC, flows_app');
        await upgradeClient.query(`DO $$ BEGIN EXECUTE pg_catalog.format('GRANT TEMPORARY ON DATABASE %I TO PUBLIC, flows_app', pg_catalog.current_database()); END $$`);
        await upgradeClient.query('ALTER FUNCTION public.fl_lookup_subscription_by_token_hash(text) SET search_path = public, pg_temp');
        await upgradeClient.query('ALTER FUNCTION public.fl_reject_immutable_change() SET search_path = pg_catalog');
        await upgradeClient.query('ALTER FUNCTION public.fl_consume_run_quota(text, double precision, double precision, text, boolean, integer, integer, bigint, integer) SET search_path = pg_catalog');
        await upgradeClient.query('ALTER FUNCTION public.fl_record_step_usage(text, double precision, integer) SET search_path = pg_catalog');
        const harden0010 = await readFile(new URL('../../../sql/0010_harden_definer_search_path_and_temp.sql', import.meta.url), 'utf8');
        // Applying 0010 twice standalone on an upgraded database must be idempotent and preserve flows_app EXECUTE.
        await upgradeClient.query(harden0010);
        await upgradeClient.query(harden0010);
        assert.equal((await upgradeClient.query("SELECT has_database_privilege('public', current_database(), 'TEMP') AS allowed")).rows[0].allowed, false);
        assert.equal((await upgradeClient.query("SELECT has_database_privilege('flows_app', current_database(), 'TEMP') AS allowed")).rows[0].allowed, false);
        assert.equal((await upgradeClient.query("SELECT has_function_privilege('public', 'public.fl_lookup_subscription_by_token_hash(text)', 'EXECUTE') AS allowed")).rows[0].allowed, false);
        assert.equal((await upgradeClient.query("SELECT has_function_privilege('flows_app', 'public.fl_lookup_subscription_by_token_hash(text)', 'EXECUTE') AS allowed")).rows[0].allowed, true);
        const upgradedProcs = await upgradeClient.query<{ sig: string; proconfig: string[] | null }>(
          `SELECT p.oid::regprocedure::text AS sig, p.proconfig
           FROM pg_catalog.pg_proc p
           JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'public' AND (p.prosecdef OR p.proname LIKE 'fl\\_%' ESCAPE '\\')
           ORDER BY sig`,
        );
        assert.ok(upgradedProcs.rows.length >= 4);
        for (const row of upgradedProcs.rows) {
          assert.ok(row.proconfig?.includes('search_path=pg_catalog, pg_temp'), `expected pg_catalog, pg_temp on ${row.sig}, got ${JSON.stringify(row.proconfig)}`);
        }
        await upgradeClient.query(`DO $$ BEGIN EXECUTE pg_catalog.format('GRANT TEMPORARY ON DATABASE %I TO PUBLIC, flows_app', pg_catalog.current_database()); END $$`);
        await upgradeClient.query("SELECT set_config('flows.app_role','flows_app',true), set_config('flows.app_password',$1,true)", [password]);
        const setup = await readFile(new URL('../../../sql/setup-app-role.sql', import.meta.url), 'utf8');
        await upgradeClient.query(setup);
        const privilege = await upgradeClient.query("SELECT has_column_privilege('flows_app','public.fl_flow_versions','content_sha256','UPDATE') AS allowed");
        assert.equal(privilege.rows[0].allowed, false);
        assert.equal((await upgradeClient.query("SELECT has_database_privilege('public', current_database(), 'TEMP') AS allowed")).rows[0].allowed, false);
        assert.equal((await upgradeClient.query("SELECT has_database_privilege('flows_app', current_database(), 'TEMP') AS allowed")).rows[0].allowed, false);
      } finally {
        await upgradeClient.query('ROLLBACK');
        upgradeClient.release();
      }
      const b = ids(orgB);
      const inserts: Array<[string, string, string[]]> = [
        ['fl_flows', "(id,org_id,slug,title) VALUES ('missing_f',$1,'missing','test')", [orgB]],
        ['fl_flow_versions', "(id,org_id,flow_id,version_num,definition_json,content_sha256,published_by) VALUES ('missing_v',$1,$2,9,'{}','x','test')", [orgB,b.flow]],
        ['fl_trigger_subscriptions', "(id,org_id,flow_id,flow_version_id,trigger_kind) VALUES ('missing_s',$1,$2,$3,'webhook')", [orgB,b.flow,b.version]],
        ['fl_runs', "(id,org_id,flow_id,flow_version_id,workflow_id,run_id,status) VALUES ('missing_r',$1,$2,$3,'missing','run','running')", [orgB,b.flow,b.version]],
        ['fl_run_steps', "(id,org_id,run_record_id,node_id,status) VALUES ('missing_st',$1,$2,'other','running')", [orgB,b.run]],
        ['fl_state_kv', "(org_id,namespace,key,value_json) VALUES ($1,'missing','key','{}')", [orgB]],
        ['fl_dedupe_keys', "(org_id,scope,dedupe_key) VALUES ($1,'missing','key')", [orgB]],
        ['fl_pinned_data', "(org_id,flow_id,node_id,payload_json,updated_by) VALUES ($1,$2,'missing','{}','test')", [orgB,b.flow]],
        ['fl_config_revisions', "(id,org_id,revision,plan_hash,content_sha256,snapshot_json,applied_by) VALUES ('missing_rev',$1,'rev','plan','sha','{}','test')", [orgB]],
        ['fl_org_quotas', "(org_id,updated_by) VALUES ($1,'test')", [orgB]],
        ['fl_usage_meters', "(org_id,period_kind,period_key) VALUES ($1,'day','2026-12-21')", [orgB]],
        ['fl_audit_log', "(id,org_id,actor_id,actor_role,action,resource_type,resource_id) VALUES ('missing_au',$1,'actor','admin','flow.created','flow','f')", [orgB]],
      ];
      for (const setting of [null, '', '   ']) {
        const client = unscoped;
        if (setting !== null) await client.query("SELECT set_config('app.org_id', $1, false)", [setting]);
        assert.equal((await client.query("SELECT current_setting('app.org_id', true) AS org")).rows[0].org, setting);
        for (const [table, clause, params] of inserts) {
          const result = await client.query(`SELECT * FROM ${table}`);
          assert.equal(result.rowCount, 0, `${table} without org`);
          await assert.rejects(client.query(`INSERT INTO ${table} ${clause}`, params), /row-level security/);
        }
      }
      await withOrgTx(pool, orgA, async (c) => {
        const a = ids(orgA);
        const secondFlow = `f2_${orgA}`;
        const secondVersion = `v2_${orgA}`;
        await c.query('INSERT INTO fl_flows (id,org_id,slug,title) VALUES ($1,$2,$3,$4)', [secondFlow, orgA, `flow2-${suffix}`, 'test 2']);
        await c.query("INSERT INTO fl_flow_versions (id,org_id,flow_id,version_num,definition_json,content_sha256,published_by) VALUES ($1,$2,$3,1,'{}','hash2','test')", [secondVersion, orgA, secondFlow]);
        await c.query('UPDATE fl_flows SET error_flow_id=$1 WHERE id=$2', [secondFlow, a.flow]);
        await c.query('SAVEPOINT bad_err_flow');
        await assert.rejects(c.query('UPDATE fl_flows SET error_flow_id=$1 WHERE id=$2', ['nonexistent-flow', a.flow]), /fl_flows_error_flow_fk|foreign key/);
        await c.query('ROLLBACK TO SAVEPOINT bad_err_flow');
        await c.query('SAVEPOINT bad_sub_ver');
        await assert.rejects(c.query('INSERT INTO fl_trigger_subscriptions (id,org_id,flow_id,flow_version_id,trigger_kind) VALUES ($1,$2,$3,$4,$5)', [`badsub_${orgA}`, orgA, a.flow, secondVersion, 'manual']), /fl_subscriptions_flow_version_fk|foreign key/);
        await c.query('ROLLBACK TO SAVEPOINT bad_sub_ver');
        await c.query('SAVEPOINT bad_secret_ref');
        await assert.rejects(c.query('INSERT INTO fl_trigger_subscriptions (id,org_id,flow_id,flow_version_id,trigger_kind,webhook_secret_ref) VALUES ($1,$2,$3,$4,$5,$6)', [`badref_${orgA}`, orgA, a.flow, a.version, 'webhook', 'env:1invalid']), /webhook_secret_ref|check constraint/);
        await c.query('ROLLBACK TO SAVEPOINT bad_secret_ref');
      });
      await assert.rejects(withOrgTx(pool, orgA, async (c) => {
        const a = ids(orgA);
        await c.query('UPDATE fl_flows SET active_version_id=$1 WHERE id=$2', [`v2_${orgA}`, a.flow]);
      }), /fl_flows_active_version_fk|foreign key/);
      await assert.rejects(
        admin.query("INSERT INTO fl_flows (id,org_id,slug,title) VALUES ($1,'bad org','bad-org','test')", [`badorg_${suffix}`]),
        /fl_flows_org_id_valid|check constraint/,
      );
      await withOrgTx(pool, orgA, async (snapshot) => {
        const mode = await snapshot.query("SELECT current_setting('transaction_isolation') AS iso, current_setting('transaction_read_only') AS ro, current_setting('app.org_id') AS org");
        assert.deepEqual(mode.rows[0], { iso: 'repeatable read', ro: 'on', org: orgA });
        const before = await snapshot.query('SELECT count(*)::int AS n FROM fl_flows');
        const snapFlow = `snap_${orgA}`;
        await withOrgTx(pool, orgA, c => c.query('INSERT INTO fl_flows (id,org_id,slug,title) VALUES ($1,$2,$3,$4)', [snapFlow, orgA, `snap-${suffix}`, 'snap']));
        const after = await snapshot.query('SELECT count(*)::int AS n FROM fl_flows');
        assert.equal(after.rows[0].n, before.rows[0].n);
        await assert.rejects(snapshot.query('DELETE FROM fl_flows WHERE id=$1', [snapFlow]), /read-only transaction/);
      }, { isolationLevel: 'repeatable_read', readOnly: true });
      await withOrgTx(pool, orgA, async (c) => {
        const mode = await c.query("SELECT current_setting('transaction_isolation') AS iso, current_setting('transaction_read_only') AS ro");
        assert.deepEqual(mode.rows[0], { iso: 'read committed', ro: 'off' });
        assert.equal((await c.query('SELECT count(*)::int AS n FROM fl_flows WHERE id=$1', [`snap_${orgA}`])).rows[0].n, 1);
      });
      await withOrgTx(pool, orgA, async (c) => {
        const visibleRuns = await new RunsRepository(c).list();
        assert.ok(visibleRuns.some(run => run.org_id === orgA && run.person_key === `person_${orgA}`));
        assert.ok(visibleRuns.every(run => run.org_id === orgA));
        for (const table of tables) {
          assert.equal((await c.query(`SELECT * FROM ${table} WHERE org_id=$1`, [orgB])).rowCount, 0, table);
          if (!['fl_flow_versions', 'fl_config_revisions', 'fl_audit_log'].includes(table)) {
            assert.equal((await c.query(`UPDATE ${table} SET org_id=org_id WHERE org_id=$1`, [orgB])).rowCount, 0, table);
            assert.equal((await c.query(`DELETE FROM ${table} WHERE org_id=$1`, [orgB])).rowCount, 0, table);
          }
        }
      });
      for (const table of ['fl_flow_versions', 'fl_config_revisions', 'fl_audit_log']) {
        for (const verb of ['UPDATE', 'DELETE']) {
          await assert.rejects(withOrgTx(pool, orgA, (c) => c.query(verb === 'UPDATE' ? `UPDATE ${table} SET org_id=org_id` : `DELETE FROM ${table}`)), /permission denied/);
          await assert.rejects(withOrgTx(pool, orgA, (c) => c.query(verb === 'UPDATE' ? `UPDATE ${table} SET org_id=org_id WHERE org_id=$1` : `DELETE FROM ${table} WHERE org_id=$1`, [orgB])), /permission denied/);
          const clause = verb === 'UPDATE' ? `UPDATE ${table} SET org_id=org_id WHERE org_id=$1` : `DELETE FROM ${table} WHERE org_id=$1`;
          await assert.rejects(admin.query(clause, [orgA]), /immutable|append-only/);
        }
        if (table === 'fl_audit_log') {
          await assert.rejects(
            withOrgTx(pool, orgA, (c) => c.query("INSERT INTO fl_audit_log (id,org_id,actor_id,actor_role,action,resource_type,resource_id,created_at) VALUES ($1,$2,'actor','admin','flow.created','flow','f','2020-01-01T00:00:00Z')", [`backdate_${orgA}`, orgA])),
            /permission denied/,
          );
        }
        // The version table is referenced by other tables, so PostgreSQL rejects
        // TRUNCATE before firing its trigger unless referencing tables are included.
        // Inspect its trigger instead of issuing a multi-table destructive command.
        if (table === 'fl_config_revisions' || table === 'fl_audit_log') {
          const adminClient = await admin.connect();
          try {
            await adminClient.query('BEGIN');
            await assert.rejects(adminClient.query(`TRUNCATE ${table}`), /append-only/);
          } finally {
            await adminClient.query('ROLLBACK');
            adminClient.release();
          }
        }
      }
      const truncateTrigger = await admin.query("SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.fl_flow_versions'::regclass AND tgname = 'fl_flow_versions_no_truncate' AND tgenabled <> 'D'");
      assert.equal(truncateTrigger.rowCount, 1);
      const lookupFnSig = 'public.fl_lookup_subscription_by_token_hash(text)';
      const quotaFnSig = 'public.fl_consume_run_quota(text, double precision, double precision, text, boolean, integer, integer, bigint, integer)';
      const stepFnSig = 'public.fl_record_step_usage(text, double precision, integer)';
      const orgHelperFnSig = 'public.archway_org_id()';
      for (const fnSig of [lookupFnSig, quotaFnSig, stepFnSig, orgHelperFnSig]) {
        assert.equal((await admin.query("SELECT has_function_privilege('public', $1, 'EXECUTE') AS allowed", [fnSig])).rows[0].allowed, false, fnSig);
        assert.equal((await admin.query("SELECT has_function_privilege('flows_app', $1, 'EXECUTE') AS allowed", [fnSig])).rows[0].allowed, true, fnSig);
      }
      const hardenedProcs = await admin.query<{ sig: string; prosecdef: boolean; proconfig: string[] | null }>(
        `SELECT p.oid::regprocedure::text AS sig, p.prosecdef, p.proconfig
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND (p.prosecdef OR p.proname LIKE 'fl\\_%' ESCAPE '\\' OR p.proname = 'archway_org_id')
         ORDER BY sig`,
      );
      assert.ok(hardenedProcs.rows.length >= 5, 'expected all 5 control-plane functions including public.archway_org_id()');
      for (const row of hardenedProcs.rows) {
        assert.ok(
          row.proconfig?.includes('search_path=pg_catalog, pg_temp'),
          `function ${row.sig} must pin search_path=pg_catalog, pg_temp (got ${JSON.stringify(row.proconfig)})`,
        );
      }
      assert.equal((await admin.query("SELECT has_database_privilege('public', current_database(), 'TEMP') AS allowed")).rows[0].allowed, false);
      assert.equal((await admin.query("SELECT has_database_privilege('flows_app', current_database(), 'TEMP') AS allowed")).rows[0].allowed, false);
      await assert.rejects(
        pool.query('CREATE TEMP TABLE _flows_temp_privilege_denied (id int)'),
        /permission denied/,
      );
      await assert.rejects(
        pool.query('SELECT * FROM public.fl_consume_run_quota(NULL,1797768000,300,NULL,true,10,100,1000,5)'),
        /tenant context mismatch/,
      );
      await assert.rejects(
        unscoped.query("SELECT * FROM public.fl_consume_run_quota('   ',1797768000,300,NULL,true,10,100,1000,5)"),
        /tenant context mismatch/,
      );
      await assert.rejects(
        withOrgTx(pool, orgA, (c) => c.query('SELECT * FROM public.fl_consume_run_quota($1,1797768000,300,NULL,true,10,100,1000,5)', [orgB])),
        /tenant context mismatch/,
      );
      await assert.rejects(
        withOrgTx(pool, orgA, (c) => c.query('SELECT * FROM public.fl_consume_run_quota($1,1797768000,300,NULL,true,NULL,100,1000,5)', [orgA])),
        /invalid quota arguments/,
      );
      await assert.rejects(
        withOrgTx(pool, orgA, (c) => c.query("SELECT * FROM public.fl_consume_run_quota($1,'NaN'::double precision,300,NULL,true,10,100,1000,5)", [orgA])),
        /invalid quota arguments/,
      );
      await assert.rejects(
        withOrgTx(pool, orgA, (c) => c.query('SELECT * FROM public.fl_consume_run_quota($1,1797768000,-1,NULL,true,10,100,1000,5)', [orgA])),
        /invalid quota arguments/,
      );
      await assert.rejects(
        pool.query('SELECT public.fl_record_step_usage(NULL,1797768000,1)'),
        /tenant context mismatch/,
      );
      await assert.rejects(
        withOrgTx(pool, orgA, (c) => c.query('SELECT public.fl_record_step_usage($1,1797768000,1)', [orgB])),
        /tenant context mismatch/,
      );
      await assert.rejects(
        withOrgTx(pool, orgA, (c) => c.query('SELECT public.fl_record_step_usage($1,1797768000,0)', [orgA])),
        /invalid step usage arguments/,
      );
      assert.deepEqual(await lookupSubscriptionByTokenHash(pool, b.token), { org_id: orgB, flow_id: b.flow, subscription_id: b.sub });
      assert.equal(await lookupSubscriptionByTokenHash(pool, 'unknown'), null);
      await withOrgTx(pool, orgB, (c) => c.query('UPDATE fl_trigger_subscriptions SET enabled=false WHERE id=$1', [b.sub]));
      assert.equal(await lookupSubscriptionByTokenHash(pool, b.token), null);
    } finally { unscoped.release(); await pool.end(); }
  } finally { await admin.end(); }
});

test('invalid org IDs fail before acquiring a connection', async () => {
  let connected = false;
  const pool = { connect: async () => { connected = true; throw new Error('unexpected connection'); } } as unknown as Pool;
  for (const org of ['', ' ', ' a', 'a.b', 'a'.repeat(129)]) {
    await assert.rejects(withOrgTx(pool, org, async () => undefined), /invalid orgId/);
  }
  assert.equal(connected, false);
});

test('withOrgTx destroys broken connections on rollback failure and preserves original error', async () => {
  const original = new Error('query failed');
  const rollbackFailure = new Error('connection terminated');
  let releasedWith: unknown = 'not-called';
  const client = {
    async query(sql: string) {
      if (sql === 'ROLLBACK') throw rollbackFailure;
      return { rows: [] };
    },
    release(err?: Error | boolean) { releasedWith = err; },
  };
  const pool = { connect: async () => client } as unknown as Pool;
  await assert.rejects(withOrgTx(pool, 'org_1', async () => { throw original; }), (err) => err === original);
  assert.equal(releasedWith, rollbackFailure);

  let healthyReleasedWith: unknown = 'not-called';
  const healthyClient = {
    async query() { return { rows: [] }; },
    release(err?: Error | boolean) { healthyReleasedWith = err; },
  };
  const healthyPool = { connect: async () => healthyClient } as unknown as Pool;
  await assert.rejects(withOrgTx(healthyPool, 'org_1', async () => { throw original; }), (err) => err === original);
  assert.equal(healthyReleasedWith, undefined);
});

test('assertNonPrivilegedRuntimeRole rejects unsafe roles and missing tables', async () => {
  const unsafePool = { query: async () => ({ rows: [{ safe: false }] }) } as unknown as Pool;
  await assert.rejects(assertNonPrivilegedRuntimeRole(unsafePool), /Runtime role must not be privileged/);
  const safePool = { query: async () => ({ rows: [{ safe: true }] }) } as unknown as Pool;
  await assertNonPrivilegedRuntimeRole(safePool);
});


test('bootstrap applies migrations before refreshing app role grants in one transaction and builds concurrent indexes after commit', async () => {
  const statements: string[] = [];
  const client = {
    async query(sql: string) {
      statements.push(sql);
      if (sql.includes('i.indisvalid')) return { rows: [{ indisvalid: true, indisready: true }] };
      return { rows: [] };
    },
    release() {},
  };
  const pool = { async connect() { return client; } } as unknown as Pool;
  await applyControlPlaneSchema(pool, { appPassword: 'test-password' });
  assert.equal(statements[0], 'BEGIN');
  const schemaIndex = statements.findIndex(sql => sql.includes('CREATE TABLE IF NOT EXISTS public.fl_runs'));
  const migrationIndex = statements.findIndex(sql => sql.includes('idx_fl_runs_active_person_withdrawal'));
  const phase4Index = statements.findIndex(sql => sql.includes('CREATE TABLE IF NOT EXISTS public.fl_audit_log'));
  const quotaRpcIndex = statements.findIndex(sql => sql.includes('CREATE OR REPLACE FUNCTION public.fl_record_step_usage'));
  const quotaReapIndex = statements.findIndex(sql => sql.includes('app.last_reaped_run_ids'));
  const encKvIndex = statements.findIndex(sql => sql.includes('enc_kv:whs_') && !sql.includes('CREATE TABLE IF NOT EXISTS public.fl_runs'));
  const hardenIndex = statements.findIndex(sql => sql.includes('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC') && sql.includes('ALTER FUNCTION public.fl_reject_immutable_change()'));
  const tableCommentsIndex = statements.findIndex(sql => sql.includes('COMMENT ON TABLE public.fl_flows'));
  const rlsHelperIndex = statements.findIndex(sql => sql.includes('CREATE OR REPLACE FUNCTION public.archway_org_id()'));
  const setupIndex = statements.findIndex(sql => sql.includes('flows.app_password') && !sql.startsWith('SELECT set_config'));
  const commitIndex = statements.indexOf('COMMIT');
  const concurrentIndex = statements.findIndex(sql => sql.includes('CREATE INDEX CONCURRENTLY IF NOT EXISTS fl_state_kv_agent_cb_outbox_due_idx'));
  const replayConcurrentIndex = statements.findIndex(sql => sql.includes('CREATE INDEX CONCURRENTLY IF NOT EXISTS fl_audit_log_replay_org_resource_idx'));
  const agentTriggerConcurrentIndex = statements.findIndex(sql => sql.includes('CREATE INDEX CONCURRENTLY IF NOT EXISTS fl_audit_log_agent_trigger_org_resource_idx'));
  const callbackDeliveredConcurrentIndex = statements.findIndex(sql => sql.includes('CREATE INDEX CONCURRENTLY IF NOT EXISTS fl_audit_log_callback_delivered_idx'));
  const sentRunConcurrentIndex = statements.findIndex(sql => sql.includes('CREATE INDEX CONCURRENTLY IF NOT EXISTS fl_dedupe_keys_agent_cb_sent_run_idx'));
  const outboxRunConcurrentIndex = statements.findIndex(sql => sql.includes('CREATE INDEX CONCURRENTLY IF NOT EXISTS fl_state_kv_agent_cb_outbox_run_idx'));
  const runListConcurrentIndex = statements.findIndex(sql => sql.includes('CREATE INDEX CONCURRENTLY IF NOT EXISTS fl_runs_org_started_idx'));
  const unlockIndex = statements.findIndex(sql => sql.includes("pg_advisory_unlock(hashtextextended('archway-flows:schema-bootstrap-concurrent', 0))"));
  assert.ok(schemaIndex > 0 && migrationIndex > schemaIndex && phase4Index > migrationIndex && quotaRpcIndex > phase4Index && quotaReapIndex > quotaRpcIndex && encKvIndex > quotaReapIndex && hardenIndex > encKvIndex && tableCommentsIndex > hardenIndex && rlsHelperIndex > tableCommentsIndex && setupIndex > rlsHelperIndex && commitIndex > setupIndex);
  assert.ok(
    concurrentIndex > commitIndex &&
    replayConcurrentIndex > commitIndex &&
    agentTriggerConcurrentIndex > commitIndex &&
    callbackDeliveredConcurrentIndex > commitIndex &&
    sentRunConcurrentIndex > commitIndex &&
    outboxRunConcurrentIndex > commitIndex &&
    unlockIndex > outboxRunConcurrentIndex,
  );

  const recoveryStatements: string[] = [];
  let droppedInvalid = false;
  let droppedReplayInvalid = false;
  const recoveryClient = {
    async query(sql: string, params?: unknown[]) {
      recoveryStatements.push(sql);
      if (sql.includes('DROP INDEX CONCURRENTLY IF EXISTS public."fl_runs_org_terminal_finished_idx"')) {
        droppedInvalid = true;
      }
      if (sql.includes('DROP INDEX CONCURRENTLY IF EXISTS public."fl_dedupe_keys_agent_cb_sent_run_idx"')) {
        droppedReplayInvalid = true;
      }
      if (sql.includes('i.indisvalid')) {
        if (params?.[0] === 'fl_runs_org_terminal_finished_idx') {
          return { rows: [{ indisvalid: droppedInvalid, indisready: true }] };
        }
        if (params?.[0] === 'fl_dedupe_keys_agent_cb_sent_run_idx') {
          return { rows: [{ indisvalid: droppedReplayInvalid, indisready: true }] };
        }
        return { rows: [{ indisvalid: true, indisready: true }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const recoveryPool = { async connect() { return recoveryClient; } } as unknown as Pool;
  await applyControlPlaneSchema(recoveryPool, { appPassword: 'test-password' });
  assert.equal(droppedInvalid, true);
  assert.equal(droppedReplayInvalid, true);
  assert.ok(recoveryStatements.some(sql => sql.includes('DROP INDEX CONCURRENTLY IF EXISTS public."fl_runs_org_terminal_finished_idx"')));
  assert.ok(recoveryStatements.some(sql => sql.includes('DROP INDEX CONCURRENTLY IF EXISTS public."fl_dedupe_keys_agent_cb_sent_run_idx"')));

  // The run list's file starts with a comment, and its index is still found by name and built again.
  assert.ok(runListConcurrentIndex > commitIndex && unlockIndex > runListConcurrentIndex);
  let droppedRunList = false;
  const runListClient = {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('DROP INDEX CONCURRENTLY IF EXISTS public."fl_runs_org_started_idx"')) droppedRunList = true;
      if (sql.includes('i.indisvalid')) return { rows: [{ indisvalid: true, indisready: params?.[0] !== 'fl_runs_org_started_idx' || droppedRunList }] };
      return { rows: [] };
    },
    release() {},
  };
  const runListPool = { async connect() { return runListClient; } } as unknown as Pool;
  await applyControlPlaneSchema(runListPool, { appPassword: 'test-password' });
  assert.equal(droppedRunList, true);
});

test('SQL static guardrail: every function latest definition pins search_path = pg_catalog, pg_temp and setup-app-role revokes TEMPORARY', async () => {
  const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
  const sqlDir = path.join(repoRoot, 'sql');
  const sqlFiles = (await readdir(sqlDir)).filter(f => f.endsWith('.sql')).sort();
  const migrationFiles = sqlFiles.filter(f => /^\d{4}_/.test(f));
  assert.ok(migrationFiles.includes('0010_harden_definer_search_path_and_temp.sql'));

  const stripCommentsAndBodies = (sql: string): string[] => {
    const out: string[] = [];
    let current = '';
    for (let i = 0; i < sql.length; ) {
      if (sql[i] === '-' && sql[i + 1] === '-') {
        while (i < sql.length && sql[i] !== '\n') i++;
        current += ' ';
        continue;
      }
      if (sql[i] === '/' && sql[i + 1] === '*') {
        i += 2;
        while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
        i += 2;
        current += ' ';
        continue;
      }
      if (sql[i] === "'") {
        i++;
        while (i < sql.length) {
          if (sql[i] === "'" && sql[i + 1] === "'") { i += 2; continue; }
          if (sql[i] === "'") { i++; break; }
          i++;
        }
        current += "''";
        continue;
      }
      if (sql[i] === '$') {
        const tag = sql.slice(i).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/);
        if (tag) {
          const end = sql.indexOf(tag[0], i + tag[0].length);
          i = end === -1 ? sql.length : end + tag[0].length;
          current += '$$';
          continue;
        }
      }
      if (sql[i] === ';') {
        const trimmed = current.trim();
        if (trimmed) out.push(trimmed);
        current = '';
        i++;
        continue;
      }
      current += sql[i++];
    }
    if (current.trim()) out.push(current.trim());
    return out;
  };

  const normalizeKey = (rawName: string, rawArgs: string): string => {
    const name = rawName.replace(/"/g, '').trim().toLowerCase();
    const qualified = name.includes('.') ? name : `public.${name}`;
    const trimmed = rawArgs.trim();
    if (!trimmed) return `${qualified}()`;
    const types = trimmed.split(',').map(part => {
      const cleaned = part
        .replace(/^\s*(?:in|out|inout|variadic)\s+/i, '')
        .replace(/(?:\s+default\b|\s*=)[\s\S]*$/i, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
      const match = cleaned.match(
        /(?:double precision|character varying|bit varying|(?:timestamp|time) with(?:out)? time zone|[a-z_][a-z0-9_.]*(?:\s*\([^)]*\))?)(?:\s*\[\s*\])*$/i,
      );
      return (match ? match[0] : cleaned).replace(/\s+/g, ' ').trim();
    });
    return `${qualified}(${types.join(', ')})`;
  };

  const parseSearchPath = (stmt: string): string[] | null => {
    const match = stmt.match(
      /\bSET\s+search_path\s*(?:=|TO)\s*([\s\S]*?)(?=\b(?:AS|LANGUAGE|SECURITY|VOLATILE|STABLE|IMMUTABLE|STRICT|CALLED|RETURNS|COST|ROWS|PARALLEL|SET|RESET|LEAKPROOF|NOT|EXTERNAL|WINDOW|SUPPORT|BEGIN)\b|$)/i,
    );
    if (!match || match[1] === undefined) return null;
    return match[1]
      .split(',')
      .map(s => s.replace(/["']/g, '').trim().toLowerCase())
      .filter(Boolean);
  };

  const funcs = new Map<string, { file: string; securityDefiner: boolean; searchPath: string[] | null; revokedFromPublic: boolean }>();
  const composeSource = await readFile(path.join(repoRoot, 'compose.quickstart.yml'), 'utf8');
  const deployReadme = await readFile(path.join(repoRoot, 'deploy/single-host/README.md'), 'utf8');
  const manifest = loadMigrationsManifest();
  const manifestFiles = manifest.migrations.map((entry) => entry.file);
  assert.deepEqual([...manifestFiles].sort(), [...migrationFiles].sort(), 'sql/migrations.json must list every sql/NNNN_*.sql file');
  assert.ok(composeSource.includes('/sql/migrations.json'), 'compose.quickstart.yml must drive migrations from /sql/migrations.json');
  assert.ok(composeSource.includes("'transactional'") && composeSource.includes("'concurrent'"), 'compose.quickstart.yml must execute both transactional and concurrent manifest phases');

  // Execute real applyControlPlaneSchema against a recording admin pool to prove every
  // sql/NNNN_*.sql migration and setup-app-role.sql is actually applied at runtime.
  const txQueries: string[] = [];
  const concurrentQueries: string[] = [];
  let inTx = false;
  let inConcurrentLock = false;
  let releaseCount = 0;
  const mockAdminPool = {
    async connect() {
      return {
        async query(sql: string) {
          const trimmed = sql.trim();
          if (trimmed === 'BEGIN') {
            inTx = true;
            return { rows: [] };
          }
          if (trimmed === 'COMMIT') {
            inTx = false;
            return { rows: [] };
          }
          if (trimmed.includes('pg_advisory_lock(')) {
            inConcurrentLock = true;
            return { rows: [] };
          }
          if (trimmed.includes('pg_advisory_unlock(')) {
            inConcurrentLock = false;
            return { rows: [] };
          }
          if (trimmed.includes('FROM pg_catalog.pg_class c') && trimmed.includes('JOIN pg_catalog.pg_index i')) {
            return { rows: [{ indisvalid: true, indisready: true }] };
          }
          if (inTx) txQueries.push(sql);
          else if (inConcurrentLock) concurrentQueries.push(trimmed);
          return { rows: [] };
        },
        release() {
          releaseCount += 1;
        },
      };
    },
  } as unknown as Parameters<typeof applyControlPlaneSchema>[0];

  await applyControlPlaneSchema(mockAdminPool, { appPassword: 'test-bootstrap-password' });
  assert.equal(releaseCount, 1, 'applyControlPlaneSchema must release its client cleanly');
  const setupAppRoleSql = await readFile(path.join(sqlDir, 'setup-app-role.sql'), 'utf8');
  assert.ok(txQueries.includes(setupAppRoleSql), 'applyControlPlaneSchema must execute sql/setup-app-role.sql inside the bootstrap transaction');

  for (const file of migrationFiles) {
    const content = await readFile(path.join(sqlDir, file), 'utf8');
    // Every migration file must be executed by applyControlPlaneSchema and wired into deployment manifests.
    if (/CREATE\s+INDEX\s+CONCURRENTLY\b/i.test(content)) {
      const stmts = content
        .replace(/^\s*--.*$/gm, '')
        .split(';')
        .map(s => s.trim())
        .filter(s => s.length > 0);
      assert.ok(stmts.length > 0, `sql/${file} must contain at least one concurrent index statement`);
      for (const stmt of stmts) {
        assert.ok(
          concurrentQueries.includes(stmt),
          `applyControlPlaneSchema must execute every statement from sql/${file} under the concurrent index advisory lock`,
        );
      }
    } else {
      assert.ok(
        txQueries.includes(content),
        `applyControlPlaneSchema must execute sql/${file} inside the bootstrap transaction`,
      );
    }
    assert.ok(deployReadme.includes(`sql/${file}`), `deploy/single-host/README.md must list sql/${file}`);

    for (const stmt of stripCommentsAndBodies(content)) {
      const createMatch = stmt.match(/^CREATE\s+(OR\s+REPLACE\s+)?FUNCTION\s+([a-z0-9_."]+)\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)([\s\S]*)$/i);
      if (createMatch) {
        const [, replaceClause, rawName = '', rawArgs = '', rest = ''] = createMatch;
        const key = normalizeKey(rawName, rawArgs);
        const prev = replaceClause ? funcs.get(key) : undefined;
        funcs.set(key, {
          file,
          securityDefiner: /\bSECURITY\s+DEFINER\b/i.test(rest),
          searchPath: parseSearchPath(rest),
          revokedFromPublic: prev?.revokedFromPublic ?? false,
        });
        continue;
      }
      const alterMatch = stmt.match(/^ALTER\s+FUNCTION\s+([a-z0-9_."]+)\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)([\s\S]*)$/i);
      if (alterMatch) {
        const [, rawName = '', rawArgs = '', rest = ''] = alterMatch;
        const key = normalizeKey(rawName, rawArgs);
        const entry = funcs.get(key) ?? { file, securityDefiner: false, searchPath: null, revokedFromPublic: false };
        if (/\bSECURITY\s+DEFINER\b/i.test(rest)) entry.securityDefiner = true;
        if (/\bSECURITY\s+INVOKER\b/i.test(rest)) entry.securityDefiner = false;
        if (/\bRESET\s+(?:search_path|ALL)\b/i.test(rest)) entry.searchPath = null;
        const sp = parseSearchPath(rest);
        if (sp !== null) entry.searchPath = sp;
        entry.file = file;
        funcs.set(key, entry);
        continue;
      }
      const revokeMatch = stmt.match(/^REVOKE\s+(?:ALL(?:\s+PRIVILEGES)?|EXECUTE)\s+ON\s+FUNCTION\s+([a-z0-9_."]+)\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)\s+FROM\s+[\s\S]*\bPUBLIC\b/i);
      if (revokeMatch) {
        const [, rawName = '', rawArgs = ''] = revokeMatch;
        const entry = funcs.get(normalizeKey(rawName, rawArgs));
        if (entry) entry.revokedFromPublic = true;
      }
    }
  }

  assert.equal(funcs.size, 5, `expected 5 control-plane functions across sql/*.sql, found ${[...funcs.keys()].join(', ')}`);
  for (const [sig, meta] of funcs) {
    assert.deepEqual(
      meta.searchPath,
      ['pg_catalog', 'pg_temp'],
      `function ${sig} (latest in sql/${meta.file}) must pin search_path = pg_catalog, pg_temp`,
    );
    if (meta.securityDefiner) {
      assert.equal(meta.revokedFromPublic, true, `SECURITY DEFINER function ${sig} must revoke EXECUTE from PUBLIC`);
    }
  }
  const definer = funcs.get('public.fl_lookup_subscription_by_token_hash(text)');
  assert.ok(definer?.securityDefiner, 'fl_lookup_subscription_by_token_hash(text) must be tracked as SECURITY DEFINER');

  const setupRoleSql = await readFile(path.join(sqlDir, 'setup-app-role.sql'), 'utf8');
  assert.match(
    setupRoleSql,
    /EXECUTE\s+format\(\s*'REVOKE\s+TEMPORARY\s+ON\s+DATABASE\s+%I\s+FROM\s+PUBLIC,\s*%I'\s*,\s*current_database\(\)\s*,\s*app_role\s*\)/i,
    'sql/setup-app-role.sql must revoke TEMPORARY ON DATABASE from PUBLIC and app_role',
  );
  const mig0010Sql = await readFile(path.join(sqlDir, '0010_harden_definer_search_path_and_temp.sql'), 'utf8');
  assert.match(mig0010Sql, /REVOKE\s+TEMPORARY\s+ON\s+DATABASE\s+%I\s+FROM\s+PUBLIC/i);
  assert.match(mig0010Sql, /REVOKE\s+TEMPORARY\s+ON\s+DATABASE\s+%I\s+FROM\s+%I/i);
});
