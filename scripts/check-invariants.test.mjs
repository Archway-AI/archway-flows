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
