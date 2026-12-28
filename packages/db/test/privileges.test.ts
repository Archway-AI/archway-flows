import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { assertPrivilegePolicy, comparePrivileges } from '../../../scripts/db-privileges.mjs';

const baseline = JSON.parse(readFileSync(new URL('../../../sql/privileges.json', import.meta.url), 'utf8'));

test('empty catalog arrays cannot be replaced with objects', () => {
  for (const key of ['defaults', 'memberships', 'sequences']) {
    assert.match(comparePrivileges(baseline, { ...baseline, [key]: {} })[0]!, new RegExp(key));
  }
});

test('policy requires full columns, direct audit grants and self access independently of comparison', () => {
  assert.throws(() => assertPrivilegePolicy({ ...baseline, columns: [] }), /column inventory/);
  const missing = structuredClone(baseline);
  missing.columns = missing.columns.filter((c: {relation: string, name: string}) =>
    c.relation !== 'fl_audit_log' || c.name !== 'summary');
  assert.throws(() => assertPrivilegePolicy(missing), /column inventory/);
  assert.throws(() => assertPrivilegePolicy({ ...baseline, roleAccess: [] }), /runtime role membership/);
  for (const change of [{ grantor: 'other' }, { grantable: true }]) {
    const altered = structuredClone(baseline);
    const summary = altered.columns.find((c: {relation: string, name: string}) =>
      c.relation === 'fl_audit_log' && c.name === 'summary');
    Object.assign(summary.acl[0], change);
    assert.throws(() => assertPrivilegePolicy(altered), /fl_audit_log.summary grants/);
  }
});
