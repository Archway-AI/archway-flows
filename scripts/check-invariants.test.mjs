import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  checkNoEnterpriseDirs,
  checkNpmLicenses,
  checkSqlMultiTenancyAndCredentials,
  checkWorkflowDeterminism,
} from './check-invariants.mjs';

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'flows-invariants-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('repository passes all invariant checks cleanly', () => {
  assert.deepEqual(checkNoEnterpriseDirs(), []);
  assert.deepEqual(checkSqlMultiTenancyAndCredentials(), []);
  assert.deepEqual(checkWorkflowDeterminism(), []);
  const npm = checkNpmLicenses();
  assert.deepEqual(npm.errors, []);
  assert.ok(npm.count > 100);
});

test('enterprise directory check fails on ee/ or enterprise/', () => {
  withTempDir(dir => {
    mkdirSync(path.join(dir, 'packages/ee'), { recursive: true });
    const errors = checkNoEnterpriseDirs(dir);
    assert.ok(errors.some(e => e.includes('Forbidden enterprise directory')));
  });
});

test('SQL check fails when a table lacks FORCE ROW LEVEL SECURITY or adds raw credential columns', () => {
  withTempDir(dir => {
    writeFileSync(path.join(dir, '0001_bad.sql'), 'CREATE TABLE public.fl_leaky (id text PRIMARY KEY, org_id text NOT NULL, api_key text);');
    writeFileSync(path.join(dir, 'setup-app-role.sql'), 'CREATE ROLE flows_app LOGIN SUPERUSER;');
    const errors = checkSqlMultiTenancyAndCredentials(dir);
    assert.ok(errors.some(e => e.includes('public.fl_leaky') && e.includes('FORCE ROW LEVEL SECURITY')));
    assert.ok(errors.some(e => e.includes('api_key')));
    assert.ok(errors.some(e => e.includes('NOSUPERUSER NOBYPASSRLS')));
    assert.ok(errors.some(e => e.includes('TEMPORARY ON DATABASE')));
  });
});

test('SQL check enforces canonical archway_org_id() RLS helper, pg_catalog, pg_temp search_path, PUBLIC revokes, and TEMPORARY revoke', () => {
  const legacyTable = `
CREATE TABLE public.fl_items (id text PRIMARY KEY, org_id text NOT NULL);
ALTER TABLE public.fl_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fl_items FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.fl_items USING (org_id = NULLIF(btrim(current_setting('app.org_id', true)), ''));
`;
  const safeRole = `
DO $$ BEGIN
  -- rolsuper rolbypassrls
  EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER NOBYPASSRLS', 'flows_app');
  EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC, %I', current_database(), 'flows_app');
  EXECUTE format('GRANT EXECUTE ON FUNCTION public.archway_org_id() TO %I', 'flows_app');
END $$;
`;
  withTempDir(dir => {
    writeFileSync(
      path.join(dir, '0001_init.sql'),
      `${legacyTable}
CREATE OR REPLACE FUNCTION public.fl_bad_definer(p_id text) RETURNS text
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$ SELECT p_id $$;
CREATE OR REPLACE FUNCTION public.fl_bad_invoker(p_id text) RETURNS text
LANGUAGE sql SECURITY INVOKER SET search_path = pg_catalog AS $$ SELECT p_id $$;
`,
    );
    writeFileSync(path.join(dir, 'setup-app-role.sql'), safeRole);
    const badErrors = checkSqlMultiTenancyAndCredentials(dir);
    assert.ok(badErrors.some(e => e.includes('public.fl_items') && e.includes('archway_org_id()')));
    assert.ok(badErrors.some(e => e.includes('Missing canonical RLS helper function public.archway_org_id()')));
    assert.ok(badErrors.some(e => e.includes('public.fl_bad_definer(text)') && e.includes('pg_catalog, pg_temp')));
    assert.ok(badErrors.some(e => e.includes('public.fl_bad_definer(text)') && e.includes('REVOKE ALL/EXECUTE FROM PUBLIC')));
    assert.ok(badErrors.some(e => e.includes('public.fl_bad_invoker(text)') && e.includes('pg_catalog, pg_temp')));

    writeFileSync(
      path.join(dir, '0002_harden.sql'),
      `CREATE OR REPLACE FUNCTION public.archway_org_id() RETURNS text
LANGUAGE sql STABLE SECURITY INVOKER PARALLEL RESTRICTED SET search_path = pg_catalog, pg_temp AS $$
  SELECT NULLIF(pg_catalog.btrim(pg_catalog.current_setting('app.org_id', true)), '');
$$;
REVOKE ALL ON FUNCTION public.archway_org_id() FROM PUBLIC;
DROP POLICY IF EXISTS tenant_isolation ON public.fl_items;
CREATE POLICY tenant_isolation ON public.fl_items USING (org_id = (SELECT public.archway_org_id())) WITH CHECK (org_id = (SELECT public.archway_org_id()));
CREATE OR REPLACE FUNCTION public.fl_bad_definer(p_id text) RETURNS text
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$ SELECT p_id $$;
REVOKE ALL ON FUNCTION public.fl_bad_definer(text) FROM PUBLIC;
ALTER FUNCTION public.fl_bad_invoker(text) SET search_path = pg_catalog, pg_temp;
`,
    );
    assert.deepEqual(checkSqlMultiTenancyAndCredentials(dir), []);
  });
});

test('Temporal workflow determinism check fails on SystemTime::now, reqwest, and Uuid::new_v4', () => {
  withTempDir(dir => {
    mkdirSync(path.join(dir, 'workflow'), { recursive: true });
    writeFileSync(path.join(dir, 'workflow.rs'), 'pub fn bad() { let _ = std::time::SystemTime::now(); }\n#[cfg(test)]\nmod tests { fn ok() { let _ = reqwest::Client::new(); } }\n');
    writeFileSync(path.join(dir, 'workflow/bad.rs'), 'pub fn worse() { let _ = uuid::Uuid::new_v4(); let _ = reqwest::Client::new(); }\n');
    const errors = checkWorkflowDeterminism(dir);
    assert.ok(errors.some(e => e.includes('SystemTime::now') && e.includes('ctx.workflow_time()')));
    assert.ok(errors.some(e => e.includes('Uuid::new_v4')));
    assert.ok(errors.some(e => e.includes('reqwest HTTP I/O')));
    assert.equal(errors.length, 3);
  });
});
