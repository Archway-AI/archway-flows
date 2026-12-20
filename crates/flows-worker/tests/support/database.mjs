import assert from 'node:assert/strict';
import { applyControlPlaneSchema, assertNonPrivilegedRuntimeRole, createPool } from '../../../../packages/db/dist/index.js';

const admin = createPool(process.env.FLOWS_TEST_DATABASE_URL);
try {
  const version = await admin.query("SELECT current_setting('server_version_num')::int / 10000 AS major");
  assert.equal(version.rows[0].major, 18);
  const role = await admin.query("SELECT 1 FROM pg_roles WHERE rolname='flows_app'");
  if (!role.rowCount || process.env.FLOWS_TEST_BOOTSTRAP === '1') {
    await applyControlPlaneSchema(admin, { appPassword: process.env.FLOWS_TEST_APP_PASSWORD });
  }
} finally {
  await admin.end();
}

const pool = createPool(process.env.DATABASE_URL);
try {
  await assertNonPrivilegedRuntimeRole(pool);
  const { rows } = await pool.query(`
    SELECT current_user AS role, relrowsecurity AND relforcerowsecurity AS forced
    FROM pg_class WHERE oid IN ('public.fl_runs'::regclass, 'public.fl_run_steps'::regclass)`);
  assert.equal(rows.length, 2);
  for (const row of rows) assert.deepEqual(row, { role: 'flows_app', forced: true });
} finally {
  await pool.end();
}
