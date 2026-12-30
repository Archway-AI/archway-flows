import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  readPrivileges,
  serializePrivileges,
  comparePrivileges,
  assertPrivilegePolicy,
  withFixture,
} from '../../../../scripts/db-privileges.mjs';
import { test } from 'node:test';
import type { Pool, PoolClient } from 'pg';
import {
  applyControlPlaneSchema,
  assertNonPrivilegedRuntimeRole,
  createPool,
  getConcurrentIndexNames,
  getConcurrentMigrations,
  getTransactionalMigrations,
  loadMigrationsManifest,
  readSqlAsset,
  validateMigrationsManifest,
  withOrgTx,
} from '../../dist/index.js';

const ADMIN_URL =
  process.env.FLOWS_TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  'postgres://flows_admin:flows_dev_password@127.0.0.1:15439/archway_flows_dev';
const REQUIRED = process.env.FLOWS_REQUIRE_PG === '1' || Boolean(process.env.FLOWS_TEST_DATABASE_URL);

const EXPECTED_TABLES = [
  'fl_audit_log',
  'fl_config_revisions',
  'fl_dedupe_keys',
  'fl_flow_versions',
  'fl_flows',
  'fl_org_quotas',
  'fl_pinned_data',
  'fl_run_steps',
  'fl_runs',
  'fl_state_kv',
  'fl_trigger_subscriptions',
  'fl_usage_meters',
] as const;

const CANONICAL_POLICY_EXPRESSIONS = new Set([
  '(org_id = ( SELECT public.archway_org_id() AS archway_org_id))',
  '(org_id = ( SELECT archway_org_id() AS archway_org_id))',
]);

async function assertCanonicalCatalogPolicies(pool: Pool): Promise<void> {
  const { rows: policies } = await pool.query<{
    tablename: string;
    policyname: string;
    permissive: string;
    roles: string[];
    cmd: string;
    qual: string | null;
    with_check: string | null;
  }>(`
    SELECT tablename, policyname, permissive, roles::text[] AS roles, cmd, qual, with_check
    FROM pg_catalog.pg_policies
    WHERE schemaname = 'public'
    ORDER BY tablename, policyname
  `);

  assert.equal(
    policies.length,
    EXPECTED_TABLES.length,
    `expected exactly ${EXPECTED_TABLES.length} tenant_isolation policies (zero duplicates), found ${policies.length}`,
  );
  assert.deepEqual(
    policies.map((p) => p.tablename),
    [...EXPECTED_TABLES],
    'every fl_* table must have a single canonical RLS policy',
  );

  for (const policy of policies) {
    assert.equal(policy.policyname, 'tenant_isolation', `${policy.tablename} unexpected policy ${policy.policyname}`);
    assert.equal(policy.permissive, 'PERMISSIVE', `${policy.tablename} policy must be PERMISSIVE`);
    assert.equal(policy.cmd, 'ALL', `${policy.tablename} policy must apply to ALL commands`);
    assert.deepEqual(policy.roles, ['public'], `${policy.tablename} policy must target PUBLIC`);
    assert.ok(
      policy.qual !== null && CANONICAL_POLICY_EXPRESSIONS.has(policy.qual),
      `${policy.tablename} USING clause must call (SELECT public.archway_org_id()), got ${JSON.stringify(policy.qual)}`,
    );
    assert.ok(
      policy.with_check !== null && CANONICAL_POLICY_EXPRESSIONS.has(policy.with_check),
      `${policy.tablename} WITH CHECK clause must call (SELECT public.archway_org_id()), got ${JSON.stringify(policy.with_check)}`,
    );
    assert.ok(!policy.qual.includes('current_setting'), `${policy.tablename} USING clause must not contain raw current_setting`);
    assert.ok(!policy.with_check.includes('current_setting'), `${policy.tablename} WITH CHECK clause must not contain raw current_setting`);
  }
}

test('unified migration manifest separates transactional and concurrent phases cleanly', () => {
  const manifest = loadMigrationsManifest();
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.roleSetup, 'setup-app-role.sql');
  assert.equal(manifest.backupRoleSetup, 'setup-backup-role.sql');

  const txFiles = getTransactionalMigrations(manifest).map((m) => m.file);
  const concFiles = getConcurrentMigrations(manifest).map((m) => m.file);
  const concIndexes = getConcurrentIndexNames(manifest);

  assert.deepEqual(txFiles, [
    '0001_init.sql',
    '0002_phase1_runtime.sql',
    '0003_phase4_quotas_audit.sql',
    '0004_perf_quota_rpcs.sql',
    '0005_agent_ops_quota_reap_ids.sql',
    '0009_enc_kv_webhook_secret_ref.sql',
    '0010_harden_definer_search_path_and_temp.sql',
    '0011_table_comments.sql',
    '0012_rls_org_helper.sql',
  ]);
  assert.deepEqual(concFiles, [
    '0006_agent_callback_indexes.sql',
    '0007_replay_audit_index.sql',
    '0008_run_list_indexes.sql',
    '0013_callback_provenance_audit_index.sql',
  ]);
  assert.equal(concIndexes.length, 12);
  assert.ok(concIndexes.includes('fl_audit_log_callback_provenance_idx'));

  assert.throws(
    () =>
      validateMigrationsManifest({
        ...manifest,
        migrations: [
          { id: '0006', file: '0006_agent_callback_indexes.sql', phase: 'concurrent', indexes: ['idx_a'] },
          { id: '0001', file: '0001_init.sql', phase: 'transactional' },
        ],
      }),
    /cannot appear after concurrent/,
  );
  assert.throws(
    () =>
      validateMigrationsManifest({
        ...manifest,
        migrations: [
          { id: '0001', file: '0001_init.sql', phase: 'transactional' },
          { id: '0001', file: '0001_dup.sql', phase: 'transactional' },
        ],
      }),
    /duplicate migration id/,
  );
  assert.throws(
    () =>
      validateMigrationsManifest({
        ...manifest,
        migrations: [{ id: '0006', file: '0006_agent_callback_indexes.sql', phase: 'concurrent', indexes: [] }],
      }),
    /non-empty indexes array/,
  );
});

test('PG18 contract gate: catalog invariants, least-privilege isolation, single-backend pool reuse, and bootstrap replay', async (t) => {
  const serverPool = createPool(ADMIN_URL, { connectionTimeoutMillis: 2000, max: 2 });
  const suffix = randomBytes(5).toString('hex');
  const scratchDb = `flows_gate_${suffix}`;
  const appRole = `flows_gate_app_${suffix}`;
  const appPassword = `flows_gate_pw_${randomBytes(12).toString('hex')}`;
  t.after(() => serverPool.end());

  try {
    await serverPool.query('SELECT 1');
  } catch (error) {
    if (REQUIRED) throw error;
    t.skip('Postgres unavailable; set FLOWS_REQUIRE_PG=1 to require it');
    return;
  }

  await withFixture(serverPool, scratchDb, appRole, runGate, ADMIN_URL);

  async function runGate(scratchAdminPool: Pool) {
    const ownerRole = (await scratchAdminPool.query<{ owner: string }>('SELECT current_user AS owner')).rows[0]!.owner;
    await applyControlPlaneSchema(scratchAdminPool, { appRole, appPassword });
    const baseline = await readFile(new URL('../../../../sql/privileges.json', import.meta.url), 'utf8');
    const expectedManifest = JSON.parse(baseline);
    const snapshot = async (client: PoolClient, role = appRole) => readPrivileges(client, { appRole: role, ownerRole });
    const checkManifest = async (pool: Pool, role = appRole) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const actual = await snapshot(client, role);
        assertPrivilegePolicy(actual);
        assert.deepEqual(comparePrivileges(actual, expectedManifest), [], 'privilege manifest must match baseline');
        const bytes = serializePrivileges(actual);
        assert.ok(bytes === baseline, 'privilege manifest formatting differs despite identical JSON values');
        await client.query('COMMIT');
        return bytes;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    };
    const freshManifest = await checkManifest(scratchAdminPool);

    const target = new URL(ADMIN_URL);
    target.pathname = '/' + scratchDb;
    target.searchParams.set('options', '-c default_transaction_read_only=on');
    const spacedRole = ` test_role_${suffix} `;
    const existing = await serverPool.query("SELECT 1 FROM pg_roles WHERE rolname = 'flows_app'");
    if (!existing.rowCount) await serverPool.query('CREATE ROLE flows_app LOGIN');
    try {
      await serverPool.query(`CREATE ROLE "${spacedRole}" LOGIN`);
      try {
        for (const override of [undefined, '', '   ', 'flows_app', appRole, spacedRole]) {
          const env: NodeJS.ProcessEnv = {
            ...process.env,
            FLOWS_TEST_DATABASE_URL: target.href,
            FLOWS_APP_PASSWORD: appPassword,
          };
          if (override === undefined) delete env.FLOWS_APP_ROLE;
          else env.FLOWS_APP_ROLE = override;
          await assert.rejects(
            promisify(execFile)(process.execPath, ['scripts/db-privileges.mjs', '--provision'], {
              cwd: fileURLToPath(new URL('../../../../', import.meta.url)),
              env,
              timeout: 30000,
            }),
            { code: 1, stderr: /Fixture role already exists/ },
            `provision must reject existing login before bootstrap for override ${JSON.stringify(override)}`,
          );
        }
      } finally {
        await serverPool.query(`DROP ROLE "${spacedRole}"`);
      }
    } finally {
      if (!existing.rowCount) await serverPool.query('DROP ROLE flows_app');
    }

    const checkCli = () => promisify(execFile)('pnpm', ['db:privileges:check'], {
      cwd: fileURLToPath(new URL('../../../../', import.meta.url)),
      env: { ...process.env, FLOWS_TEST_DATABASE_URL: target.href, FLOWS_APP_ROLE: appRole },
      timeout: 30000,
    });
    assert.match((await checkCli()).stdout, /snapshot matches/);
    await scratchAdminPool.query('ALTER TABLE public.fl_flows NO FORCE ROW LEVEL SECURITY');
    try {
      await assert.rejects(checkCli(), (error: Error & { code?: number, stderr?: string }) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr ?? '', /Privilege policy: fl_flows owner, RLS or effective table grants/);
        return true;
      });
    } finally {
      await scratchAdminPool.query('ALTER TABLE public.fl_flows FORCE ROW LEVEL SECURITY');
    }
    assert.equal(await checkManifest(scratchAdminPool), freshManifest);

    const identity = await scratchAdminPool.connect();
    try {
      await identity.query('BEGIN');
      await identity.query('CREATE ROLE id');
      await identity.query('CREATE TABLE public.identity_probe (id integer)');
      await identity.query('ALTER TABLE public.identity_probe OWNER TO id');
      const named = await readPrivileges(identity, { appRole, ownerRole: 'id' });
      assert.equal(named.owner.name, 'flows_owner');
      assert.ok(named.columns.some(c => c.relation === 'identity_probe' && c.name === 'id'));
      await identity.query('CREATE ROLE flows_owner');
      await identity.query('GRANT SELECT ON public.identity_probe TO flows_owner');
      await assert.rejects(readPrivileges(identity, { appRole, ownerRole: 'id' }), /reserved principal: flows_owner/);
    } finally {
      try { await identity.query('ROLLBACK'); } finally { identity.release(); }
    }

    // Compare a second independent install, not just a replay of the same database.
    const secondDb = `flows_gate_second_${suffix}`;
    const secondRole = `flows_gate_second_app_${suffix}`;
    await withFixture(serverPool, secondDb, secondRole, async (secondPool) => {
      await applyControlPlaneSchema(secondPool, { appRole: secondRole, appPassword });
      assert.equal(await checkManifest(secondPool, secondRole), freshManifest, 'fresh installs must be byte-identical');
    }, ADMIN_URL);

    const sentinel = () => serverPool.query('SELECT oid, rolcanlogin FROM pg_roles WHERE rolname = $1', [appRole]);
    const before = await sentinel();
    assert.equal(before.rowCount, 1);
    await assert.rejects(withFixture(serverPool, secondDb, appRole, async () => {
      assert.fail('setup ran with an existing login');
    }, ADMIN_URL), /already exists/);
    assert.deepEqual((await sentinel()).rows, before.rows);

    await assert.rejects(withFixture(serverPool, secondDb, secondRole, async (pool) => {
      await applyControlPlaneSchema(pool, { appRole: secondRole, appPassword });
      throw new Error('simulated setup failure');
    }, ADMIN_URL), /simulated setup failure/);
    assert.equal((await serverPool.query('SELECT 1 FROM pg_database WHERE datname = $1', [secondDb])).rowCount, 0);
    assert.equal((await serverPool.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [secondRole])).rowCount, 0);

    // Future objects are made by the same creator and discarded after probing defaults.
    const probe = await scratchAdminPool.connect();
    try {
      await probe.query('BEGIN');
      await probe.query('CREATE TABLE public.fl_default_probe (id integer)');
      await probe.query('CREATE SEQUENCE public.fl_default_probe_seq');
      const rights = await probe.query<{ table_select: boolean; sequence_usage: boolean }>(
        "SELECT has_table_privilege($1, 'public.fl_default_probe', 'SELECT') AS table_select, has_sequence_privilege($1, 'public.fl_default_probe_seq', 'USAGE') AS sequence_usage", [appRole],
      );
      assert.deepEqual(rights.rows[0], { table_select: false, sequence_usage: false });
      assert.deepEqual((await snapshot(probe)).sequences, [{
        schema: 'public',
        name: 'fl_default_probe_seq',
        owner: 'flows_owner',
        acl_null: true,
        acl: ['SELECT', 'UPDATE', 'USAGE'].map(privilege => ({
          grantor: 'flows_owner', grantee: 'flows_owner', privilege, grantable: false,
        })),
        effective: [],
        public_effective: [],
      }]);
    } finally {
      try {
        await probe.query('ROLLBACK');
      } finally {
        probe.release();
      }
    }
    assert.equal(await checkManifest(scratchAdminPool), freshManifest);

    // Each drift is introduced and inspected on the same client, then rolled back.
    const lookup = 'fl_lookup_subscription_by_token_hash(text)';
    const appGrant = (privilege: string) => JSON.stringify([{
      grantee: 'flows_app', grantor: 'flows_owner', grantable: false, privilege,
    }]);
    const drifts = [
      [`ALTER TABLE public.fl_flows OWNER TO ${appRole}`,
        'relations.public.fl_flows.owner', '"flows_app"', 'fl_flows owner, RLS or effective table grants'],
      [`GRANT pg_read_all_data TO ${appRole}`,
        'memberships.flows_app.pg_read_all_data.', '"member":"flows_app"', 'runtime role membership'],
      [`GRANT TEMPORARY ON DATABASE ${scratchDb} TO PUBLIC`,
        'database.public_temp', 'true', 'database owner or access'],
      [`GRANT INSERT (created_at) ON public.fl_audit_log TO ${appRole}`,
        'columns.public.fl_audit_log.created_at.acl', appGrant('INSERT'), 'fl_audit_log.created_at grants'],
      [`GRANT INSERT ON public.fl_audit_log TO ${appRole}`,
        'relations.public.fl_audit_log.effective', '["INSERT","SELECT"]', 'fl_audit_log owner, RLS or effective table grants'],
      [`REVOKE UPDATE ON public.fl_flows FROM ${appRole}`,
        'relations.public.fl_flows.effective', '["DELETE","INSERT","SELECT"]', 'fl_flows owner, RLS or effective table grants'],
      [`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO ${appRole}`,
        'defaults.flows_owner.public.r', appGrant('SELECT'), 'creator default ACLs'],
      ['ALTER TABLE public.fl_flows NO FORCE ROW LEVEL SECURITY',
        'relations.public.fl_flows.force_rls', 'false', 'fl_flows owner, RLS or effective table grants'],
      [`ALTER FUNCTION public.${lookup} SET search_path = public, pg_temp`,
        `routines.public.${lookup}.config`, 'search_path=public, pg_temp', `${lookup} owner, mode or path`],
      [`GRANT EXECUTE ON FUNCTION public.${lookup} TO PUBLIC`,
        `routines.public.${lookup}.public_execute`, 'true', `${lookup} execute access`],
    ] as const;
    const driftClient = await scratchAdminPool.connect();
    try {
      for (const [sql, field, value, reason] of drifts) {
        await driftClient.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        try {
          await driftClient.query(sql);
          const drift = await snapshot(driftClient);
          const differences = comparePrivileges(drift, expectedManifest);
          assert.ok(differences.some(line => line.startsWith(`catalog.${field}`) && line.split('; actual ')[1]?.includes(value)),
            `Expected ${field} to change to ${value}, got ${differences.join('\n')}`);
          assert.throws(() => assertPrivilegePolicy(drift), { message: `Privilege policy: ${reason}` });
        } finally {
          await driftClient.query('ROLLBACK');
        }
        assert.equal(await checkManifest(scratchAdminPool), freshManifest, `${field} must roll back`);
      }
    } finally {
      driftClient.release();
    }

    const runtimeUrl = new URL(ADMIN_URL);
    runtimeUrl.pathname = `/${scratchDb}`;
    runtimeUrl.username = appRole;
    runtimeUrl.password = appPassword;
    // Pin max: 1 to guarantee single-backend connection reuse across commit, rollback, and savepoints.
    const singleBackendPool = createPool(runtimeUrl.toString(), { max: 1, connectionTimeoutMillis: 2000 });
    try {
      await checkRuntime(scratchAdminPool, singleBackendPool, runtimeUrl, checkManifest, freshManifest);
    } finally {
      await singleBackendPool.end();
    }
  }

  async function checkRuntime(
    scratchAdminPool: Pool,
    singleBackendPool: Pool,
    runtimeUrl: URL,
    checkManifest: (pool: Pool) => Promise<string>,
    freshManifest: string,
  ) {
    singleBackendPool.on('error', () => {});

    // Verify the actual login and RLS activation through the runtime connection.
    const identity = await singleBackendPool.query<{ session_user: string; current_user: string; active: boolean }>(
      "SELECT session_user, current_user, row_security_active('public.fl_flows') AS active",
    );
    assert.deepEqual(identity.rows[0], { session_user: appRole, current_user: appRole, active: true });
    const freshRuntime = createPool(runtimeUrl.toString(), { max: 1, connectionTimeoutMillis: 2000 });
    try {
      await assert.rejects(freshRuntime.query('CREATE TEMP TABLE forbidden_temp (id integer)'), { code: '42501' });
    } finally {
      await freshRuntime.end();
    }

    // --- 1. Least-privilege role verification ---
    const roleCheck = await singleBackendPool.query<{
      username: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
      rolreplication: boolean;
    }>(
      'SELECT current_user AS username, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication FROM pg_catalog.pg_roles WHERE rolname = current_user',
    );
    assert.deepEqual(roleCheck.rows[0], {
      username: appRole,
      rolsuper: false,
      rolbypassrls: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolreplication: false,
    });
    await assertNonPrivilegedRuntimeRole(singleBackendPool);
    await assert.rejects(assertNonPrivilegedRuntimeRole(scratchAdminPool), /Runtime role must not be privileged/);

    // --- 2. Catalog invariants ---
    // 2a. 100% of fl_* tables have ENABLE + FORCE RLS and COMMENT ON TABLE
    const { rows: tableRows } = await scratchAdminPool.query<{
      tablename: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
      description: string | null;
    }>(`
      SELECT
        c.relname AS tablename,
        c.relrowsecurity,
        c.relforcerowsecurity,
        pg_catalog.obj_description(c.oid, 'pg_class') AS description
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p')
      ORDER BY c.relname
    `);
    assert.deepEqual(
      tableRows.map((r) => r.tablename),
      [...EXPECTED_TABLES],
      'public schema must contain exactly the 12 fl_* control-plane tables',
    );
    for (const row of tableRows) {
      assert.equal(row.relrowsecurity, true, `${row.tablename} must ENABLE ROW LEVEL SECURITY`);
      assert.equal(row.relforcerowsecurity, true, `${row.tablename} must FORCE ROW LEVEL SECURITY`);
      assert.ok(
        row.description && row.description.trim().length >= 10,
        `${row.tablename} must have a catalog COMMENT ON TABLE`,
      );
    }

    // 2b. 100% of org policies use public.archway_org_id() with zero raw current_setting and zero duplicates
    await assertCanonicalCatalogPolicies(scratchAdminPool);

    // 2c. public.archway_org_id() signature, volatility, security, parallel safety, search_path, and grants
    const { rows: helperRows } = await scratchAdminPool.query<{
      provolatile: string;
      prosecdef: boolean;
      proparallel: string;
      proconfig: string[] | null;
      public_exec: boolean;
      app_exec: boolean;
    }>(
      `
      SELECT
        p.provolatile,
        p.prosecdef,
        p.proparallel,
        p.proconfig,
        pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
        pg_catalog.has_function_privilege($1, p.oid, 'EXECUTE') AS app_exec
      FROM pg_catalog.pg_proc p
      WHERE p.oid = 'public.archway_org_id()'::pg_catalog.regprocedure
      `,
      [appRole],
    );
    assert.equal(helperRows.length, 1, 'public.archway_org_id() must exist');
    assert.equal(helperRows[0]?.provolatile, 's', 'public.archway_org_id() must be STABLE');
    assert.equal(helperRows[0]?.prosecdef, false, 'public.archway_org_id() must be SECURITY INVOKER');
    assert.equal(helperRows[0]?.proparallel, 'r', 'public.archway_org_id() must be PARALLEL RESTRICTED');
    assert.ok(
      helperRows[0]?.proconfig?.includes('search_path=pg_catalog, pg_temp'),
      `public.archway_org_id() must pin search_path=pg_catalog, pg_temp (got ${JSON.stringify(helperRows[0]?.proconfig)})`,
    );
    assert.equal(helperRows[0]?.public_exec, false, 'PUBLIC must not hold EXECUTE on public.archway_org_id()');
    assert.equal(helperRows[0]?.app_exec, true, 'runtime app role must hold EXECUTE on public.archway_org_id()');

    // 2d. Zero naive timestamp without time zone columns
    const { rows: timestampCols } = await scratchAdminPool.query<{
      table_name: string;
      column_name: string;
      data_type: string;
    }>(`
      SELECT table_name, column_name, data_type
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND data_type LIKE 'timestamp%'
      ORDER BY table_name, column_name
    `);
    assert.ok(timestampCols.length > 0, 'expected timestamptz columns in control-plane schema');
    const naiveTimestamps = timestampCols.filter((c) => c.data_type === 'timestamp without time zone');
    assert.deepEqual(naiveTimestamps, [], 'zero naive timestamp without time zone columns allowed');

    // 2e. All indexes indisvalid = true and all declared concurrent indexes present
    const { rows: indexRows } = await scratchAdminPool.query<{
      indexname: string;
      indisvalid: boolean;
      indisready: boolean;
    }>(`
      SELECT c.relname AS indexname, i.indisvalid, i.indisready
      FROM pg_catalog.pg_index i
      JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
      ORDER BY c.relname
    `);
    assert.ok(indexRows.length > 0, 'expected indexes in public schema');
    const invalidIndexes = indexRows.filter((idx) => !idx.indisvalid || !idx.indisready);
    assert.deepEqual(invalidIndexes, [], 'every public index must be indisvalid = true and indisready = true');
    const validIndexSet = new Set(indexRows.map((idx) => idx.indexname));
    for (const declared of getConcurrentIndexNames()) {
      assert.ok(validIndexSet.has(declared), `declared concurrent index ${declared} must exist and be valid`);
    }

    // 2f. Representative PG18 InitPlan check under the least-privilege runtime role
    const planText = await withOrgTx(singleBackendPool, 'org-a', async (c) => {
      const explain = await c.query<{ 'QUERY PLAN': unknown }>('EXPLAIN (FORMAT JSON) SELECT id FROM public.fl_flows');
      return JSON.stringify(explain.rows[0]?.['QUERY PLAN'] ?? null);
    });
    assert.ok(planText.includes('InitPlan'), `expected PostgreSQL 18 InitPlan for (SELECT public.archway_org_id()), got ${planText}`);

    // --- 3. Behavioral isolation: two orgs (org-a vs org-b) + missing scope denied ---
    const orgA = 'org-a';
    const orgB = 'org-b';

    const seedOrg = async (org: string) => {
      await withOrgTx(singleBackendPool, org, async (c) => {
        await c.query(
          'INSERT INTO public.fl_flows (id, org_id, slug, title) VALUES ($1, $2, $3, $4)',
          [`flow_${org}`, org, `slug-${org}`, `Flow ${org}`],
        );
        await c.query(
          "INSERT INTO public.fl_flow_versions (id, org_id, flow_id, version_num, definition_json, content_sha256, published_by) VALUES ($1, $2, $3, 1, '{}'::jsonb, $4, 'gate')",
          [`ver_${org}`, org, `flow_${org}`, `sha_${org}`],
        );
        await c.query(
          "INSERT INTO public.fl_state_kv (org_id, namespace, key, value_json) VALUES ($1, 'gate', 'k1', $2::jsonb)",
          [org, JSON.stringify({ owner: org })],
        );
        await c.query(
          "INSERT INTO public.fl_audit_log (id, org_id, actor_id, actor_role, action, resource_type, resource_id, summary, metadata_json) VALUES ($1, $2, 'gate', 'admin', 'flow.created', 'flow', $3, 'seeded', '{}'::jsonb)",
          [`audit_${org}`, org, `flow_${org}`],
        );
      });
    };

    await seedOrg(orgA);
    await seedOrg(orgB);

    // The audit insert grant covers only the approved columns, not created_at or mutation.
    await withOrgTx(singleBackendPool, orgA, async (c) => {
      for (const statement of [
        "INSERT INTO public.fl_audit_log (id, org_id, actor_id, actor_role, action, resource_type, resource_id, summary, metadata_json, created_at) VALUES ('audit_bad', 'org-a', 'gate', 'admin', 'create', 'flow', 'flow_org-a', 'bad', '{}'::jsonb, now())",
        "UPDATE public.fl_audit_log SET summary = 'bad' WHERE id = 'audit_org-a'",
        "DELETE FROM public.fl_audit_log WHERE id = 'audit_org-a'",
      ]) {
        await c.query('SAVEPOINT audit_denial');
        await assert.rejects(c.query(statement), { code: '42501' });
        await c.query('ROLLBACK TO SAVEPOINT audit_denial');
        await c.query('RELEASE SAVEPOINT audit_denial');
      }
    });

    // A committed row is readable by A, and B can read its own row but not change A's.
    await withOrgTx(singleBackendPool, orgA, async (c) => {
      assert.deepEqual((await c.query('SELECT id, title FROM public.fl_flows WHERE id = $1', [`flow_${orgA}`])).rows,
        [{ id: `flow_${orgA}`, title: `Flow ${orgA}` }]);
    });
    await withOrgTx(singleBackendPool, orgB, async (c) => {
      assert.equal((await c.query('SELECT id FROM public.fl_flows WHERE id = $1', [`flow_${orgB}`])).rowCount, 1);
      assert.equal((await c.query('SELECT id FROM public.fl_flows WHERE id = $1', [`flow_${orgA}`])).rowCount, 0);
      assert.equal((await c.query("UPDATE public.fl_flows SET title = 'hijacked' WHERE id = $1", [`flow_${orgA}`])).rowCount, 0);
    });

    // Cross-org isolation (SELECT, UPDATE, DELETE, INSERT WITH CHECK)
    await withOrgTx(singleBackendPool, orgA, async (c) => {
      assert.equal((await c.query<{ id: string | null }>('SELECT public.archway_org_id() AS id')).rows[0]?.id, orgA);
      const flows = await c.query<{ org_id: string }>('SELECT org_id FROM public.fl_flows');
      assert.deepEqual(flows.rows.map((r) => r.org_id), [orgA]);
      assert.equal((await c.query('SELECT * FROM public.fl_state_kv WHERE org_id = $1', [orgB])).rowCount, 0);
      assert.equal((await c.query("UPDATE public.fl_flows SET title = 'hijack' WHERE org_id = $1", [orgB])).rowCount, 0);
      assert.equal((await c.query('DELETE FROM public.fl_state_kv WHERE org_id = $1', [orgB])).rowCount, 0);
      await c.query('SAVEPOINT sp_cross_insert');
      await assert.rejects(
        c.query("INSERT INTO public.fl_state_kv (org_id, namespace, key, value_json) VALUES ($1, 'gate', 'bad', '{}'::jsonb)", [orgB]),
        { code: '42501' },
      );
      await c.query('ROLLBACK TO SAVEPOINT sp_cross_insert');
    });

    await withOrgTx(singleBackendPool, orgB, async (c) => {
      assert.equal((await c.query<{ id: string | null }>('SELECT public.archway_org_id() AS id')).rows[0]?.id, orgB);
      const flows = await c.query<{ org_id: string }>('SELECT org_id FROM public.fl_flows');
      assert.deepEqual(flows.rows.map((r) => r.org_id), [orgB]);
      assert.equal((await c.query('SELECT * FROM public.fl_audit_log WHERE org_id = $1', [orgA])).rowCount, 0);
      await c.query('SAVEPOINT sp_cross_insert_b');
      await assert.rejects(
        c.query("INSERT INTO public.fl_flows (id, org_id, slug, title) VALUES ('bad_a', $1, 'bad-a', 'Bad')", [orgA]),
        { code: '42501' },
      );
      await c.query('ROLLBACK TO SAVEPOINT sp_cross_insert_b');
    });

    // Missing / empty / whitespace scope denied (fail-closed)
    for (const badScope of [null, '', '   '] as const) {
      const client: PoolClient = await singleBackendPool.connect();
      try {
        await client.query('BEGIN');
        if (badScope !== null) {
          await client.query("SELECT set_config('app.org_id', $1, true)", [badScope]);
        }
        assert.equal((await client.query<{ id: string | null }>('SELECT public.archway_org_id() AS id')).rows[0]?.id, null);
        assert.equal((await client.query('SELECT * FROM public.fl_flows')).rowCount, 0);
        assert.equal((await client.query('SELECT * FROM public.fl_state_kv')).rowCount, 0);
        await assert.rejects(
          client.query("INSERT INTO public.fl_state_kv (org_id, namespace, key, value_json) VALUES ($1, 'gate', 'unscoped', '{}'::jsonb)", [orgA]),
          { code: '42501' },
        );
      } finally {
        try {
          await client.query('ROLLBACK');
        } finally {
          client.release();
        }
      }
    }

    // --- 4. Single-backend pool reuse (max: 1) across commit, rollback, and savepoints ---
    const pid = (await singleBackendPool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid;
    assert.ok(typeof pid === 'number' && pid > 0, 'expected valid backend PID');

    // 4a. Commit clears transaction-local scope on the reused backend
    await withOrgTx(singleBackendPool, orgA, async (c) => {
      assert.equal((await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid, pid);
      await c.query(
        "INSERT INTO public.fl_state_kv (org_id, namespace, key, value_json) VALUES ($1, 'reuse', 'committed', '{\"ok\":true}'::jsonb)",
        [orgA],
      );
    });
    const afterCommit = await singleBackendPool.query<{ pid: number; helper: string | null; count: number }>(
      'SELECT pg_backend_pid() AS pid, public.archway_org_id() AS helper, (SELECT COUNT(*)::int FROM public.fl_flows) AS count',
    );
    assert.deepEqual(afterCommit.rows[0], { pid, helper: null, count: 0 });

    // 4b. Rollback reverts data AND clears transaction-local scope on the reused backend
    await assert.rejects(
      withOrgTx(singleBackendPool, orgB, async (c) => {
        assert.equal((await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid, pid);
        await c.query(
          "INSERT INTO public.fl_state_kv (org_id, namespace, key, value_json) VALUES ($1, 'reuse', 'rolled_back', '{\"ok\":false}'::jsonb)",
          [orgB],
        );
        assert.equal((await c.query("SELECT * FROM public.fl_state_kv WHERE namespace = 'reuse' AND key = 'rolled_back'")).rowCount, 1);
        throw new Error('intentional rollback check');
      }),
      /intentional rollback check/,
    );
    const afterRollback = await singleBackendPool.query<{ pid: number; helper: string | null; count: number }>(
      'SELECT pg_backend_pid() AS pid, public.archway_org_id() AS helper, (SELECT COUNT(*)::int FROM public.fl_flows) AS count',
    );
    assert.deepEqual(afterRollback.rows[0], { pid, helper: null, count: 0 });
    await withOrgTx(singleBackendPool, orgB, async (c) => {
      assert.equal((await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid, pid);
      assert.equal((await c.query("SELECT * FROM public.fl_state_kv WHERE namespace = 'reuse' AND key = 'rolled_back'")).rowCount, 0);
    });

    // 4c. Savepoint rollback restores prior SET LOCAL scope cleanly on the same backend
    await withOrgTx(singleBackendPool, orgA, async (c) => {
      assert.equal((await c.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid, pid);
      assert.equal((await c.query<{ id: string | null }>('SELECT public.archway_org_id() AS id')).rows[0]?.id, orgA);

      await c.query('SAVEPOINT sp_nested_scope');
      await c.query("SELECT set_config('app.org_id', $1, true)", [orgB]);
      assert.equal((await c.query<{ id: string | null }>('SELECT public.archway_org_id() AS id')).rows[0]?.id, orgB);
      assert.deepEqual(
        (await c.query<{ org_id: string }>('SELECT org_id FROM public.fl_flows')).rows.map((r) => r.org_id),
        [orgB],
      );
      await c.query('ROLLBACK TO SAVEPOINT sp_nested_scope');
      await c.query('RELEASE SAVEPOINT sp_nested_scope');

      // Outer org-a scope must be fully restored after ROLLBACK TO SAVEPOINT
      assert.equal((await c.query<{ id: string | null }>('SELECT public.archway_org_id() AS id')).rows[0]?.id, orgA);
      assert.deepEqual(
        (await c.query<{ org_id: string }>('SELECT org_id FROM public.fl_flows')).rows.map((r) => r.org_id),
        [orgA],
      );

      // Savepoint recovery after an RLS violation must keep outer tx usable
      await c.query('SAVEPOINT sp_rls_violation');
      await assert.rejects(
        c.query("INSERT INTO public.fl_state_kv (org_id, namespace, key, value_json) VALUES ($1, 'reuse', 'blocked', '{}'::jsonb)", [orgB]),
        { code: '42501' },
      );
      await c.query('ROLLBACK TO SAVEPOINT sp_rls_violation');
      await c.query('RELEASE SAVEPOINT sp_rls_violation');

      await c.query(
        "INSERT INTO public.fl_state_kv (org_id, namespace, key, value_json) VALUES ($1, 'reuse', 'after_savepoint', '{\"ok\":true}'::jsonb)",
        [orgA],
      );
    });
    const afterSavepoint = await singleBackendPool.query<{ pid: number; helper: string | null; count: number }>(
      'SELECT pg_backend_pid() AS pid, public.archway_org_id() AS helper, (SELECT COUNT(*)::int FROM public.fl_flows) AS count',
    );
    assert.deepEqual(afterSavepoint.rows[0], { pid, helper: null, count: 0 });

    // --- 5. Bootstrap replay protection (0001..0012 + setup-app-role.sql AND standalone 0001/0003 replay) ---
    // 5a. Full bootstrap replay via applyControlPlaneSchema
    await applyControlPlaneSchema(scratchAdminPool, { appRole, appPassword });
    await assertCanonicalCatalogPolicies(scratchAdminPool);
    assert.equal(await checkManifest(scratchAdminPool), freshManifest, 'full bootstrap replay must be byte-identical');

    // 5b. Standalone legacy 0001_init.sql + 0003_phase4_quotas_audit.sql replay WITHOUT re-running 0012
    const initSql = await readSqlAsset('0001_init.sql');
    const phase4Sql = await readSqlAsset('0003_phase4_quotas_audit.sql');
    const setupRoleSql = await readSqlAsset('setup-app-role.sql');
    const replayClient = await scratchAdminPool.connect();
    try {
      await replayClient.query('BEGIN');
      await replayClient.query(initSql);
      await replayClient.query(phase4Sql);
      await replayClient.query("SELECT set_config('flows.app_role', $1, true), set_config('flows.app_password', $2, true)", [appRole, appPassword]);
      await replayClient.query(setupRoleSql);
      await replayClient.query('COMMIT');
    } catch (error) {
      await replayClient.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      replayClient.release();
    }

    // Policies must STILL be canonical archway_org_id() with zero downgrade to raw current_setting!
    await assertCanonicalCatalogPolicies(scratchAdminPool);
    await assertNonPrivilegedRuntimeRole(singleBackendPool);

    // The legacy policy replay also restores two unsafe historical paths. Repair them
    // before comparing the supported installed state.
    const replayPaths = await scratchAdminPool.query<{ proname: string; proconfig: string[] }>(`
      SELECT proname, proconfig FROM pg_catalog.pg_proc
      WHERE oid IN ('public.fl_lookup_subscription_by_token_hash(text)'::regprocedure,
                    'public.fl_reject_immutable_change()'::regprocedure)
      ORDER BY proname
    `);
    assert.deepEqual(replayPaths.rows, [
      { proname: 'fl_lookup_subscription_by_token_hash', proconfig: ['search_path=public, pg_temp'] },
      { proname: 'fl_reject_immutable_change', proconfig: ['search_path=pg_catalog'] },
    ]);
    const repair = await scratchAdminPool.connect();
    try {
      await repair.query('BEGIN');
      await repair.query("SELECT set_config('flows.app_role', $1, true), set_config('flows.app_password', $2, true)", [appRole, appPassword]);
      await repair.query(await readSqlAsset('0010_harden_definer_search_path_and_temp.sql'));
      await repair.query(await readSqlAsset('0012_rls_org_helper.sql'));
      await repair.query(setupRoleSql);
      await repair.query('COMMIT');
    } catch (error) {
      await repair.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      repair.release();
    }
    const repairedPaths = await scratchAdminPool.query<{ proconfig: string[] }>(`
      SELECT proconfig FROM pg_catalog.pg_proc
      WHERE oid IN ('public.fl_lookup_subscription_by_token_hash(text)'::regprocedure,
                    'public.fl_reject_immutable_change()'::regprocedure)
    `);
    assert.deepEqual(repairedPaths.rows.map((row) => row.proconfig), [
      ['search_path=pg_catalog, pg_temp'], ['search_path=pg_catalog, pg_temp'],
    ]);
    assert.equal(await checkManifest(scratchAdminPool), freshManifest, 'hardening after legacy replay must restore manifest');
    await withOrgTx(singleBackendPool, orgA, async (c) => {
      assert.deepEqual((await c.query('SELECT title FROM public.fl_flows WHERE id = $1', [`flow_${orgA}`])).rows,
        [{ title: `Flow ${orgA}` }]);
    });

    // Existing org-a and org-b rows remain intact and strictly isolated after all replays
    const remainingA = await withOrgTx(singleBackendPool, orgA, async (c) => {
      const rows = await c.query<{ key: string }>('SELECT key FROM public.fl_state_kv ORDER BY key');
      return rows.rows.map((r) => r.key);
    });
    assert.deepEqual(remainingA, ['after_savepoint', 'committed', 'k1']);

    const remainingB = await withOrgTx(singleBackendPool, orgB, async (c) => {
      const rows = await c.query<{ key: string }>('SELECT key FROM public.fl_state_kv ORDER BY key');
      return rows.rows.map((r) => r.key);
    });
    assert.deepEqual(remainingB, ['k1']);
  }
});
