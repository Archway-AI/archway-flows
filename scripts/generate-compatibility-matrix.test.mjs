/**
 * Behavioral tests for strict measured migration corpus reports:
 * - Valid verify-migration-corpus.mjs --json-out -> generate-compatibility-matrix.mjs --corpus-report round-trip
 * - Tampered aggregate counts fail closed
 * - "unknown" / malformed commitSha fails closed in both verifier (--json-out) and matrix generator
 * - Duplicate, unknown, and missing fixture IDs fail closed
 * - Mismatched strict vs expected-blocker outcomes fail closed
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateMeasuredCorpusReport } from './generate-compatibility-matrix.mjs';
import { resolveCommitSha } from './verify-migration-corpus.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERIFY_SCRIPT = path.join(ROOT, 'scripts', 'verify-migration-corpus.mjs');
const MATRIX_SCRIPT = path.join(ROOT, 'scripts', 'generate-compatibility-matrix.mjs');
const MANIFEST_PATH = path.join(ROOT, 'examples', 'migration-corpus', 'manifest.json');

const manifestFixtures = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')).fixtures;

function cloneReport(report) {
  return JSON.parse(JSON.stringify(report));
}

test('valid --json-out -> --corpus-report round-trip renders measured commit-bound matrix and passes validation', () => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'archway-matrix-roundtrip-'));
  try {
    const reportPath = path.join(workDir, 'corpus-report.json');
    const matrixOutPath = path.join(workDir, 'COMPATIBILITY-MATRIX.measured.md');
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: ROOT,
      encoding: 'utf8',
    }).trim().toLowerCase();

    const verifyRun = spawnSync(
      process.execPath,
      [VERIFY_SCRIPT, '--json-out', reportPath],
      {
        cwd: ROOT,
        encoding: 'utf8',
        env: { ...process.env, FLOWS_REQUIRE_WASM: '1' },
      },
    );
    assert.equal(verifyRun.status, 0, `verify-migration-corpus failed:\n${verifyRun.stderr || verifyRun.stdout}`);
    assert.equal(existsSync(reportPath), true);

    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.equal(report.schema, 'archway.flows.migration-corpus-report.v1');
    assert.equal(report.commitSha, headSha);
    assert.match(report.commitSha, /^[0-9a-f]{40}$/);
    assert.equal(report.wasmVerified, true);
    assert.equal(report.totalFixtures, manifestFixtures.length);
    assert.equal(report.strictDryRunPassed, 9);
    assert.equal(report.expectedActivationBlockersPassed, 3);

    const renderRun = spawnSync(
      process.execPath,
      [MATRIX_SCRIPT, '--corpus-report', reportPath, '--out', matrixOutPath],
      { cwd: ROOT, encoding: 'utf8' },
    );
    assert.equal(renderRun.status, 0, `generate-compatibility-matrix failed:\n${renderRun.stderr || renderRun.stdout}`);

    const checkRun = spawnSync(
      process.execPath,
      [MATRIX_SCRIPT, '--check', '--corpus-report', reportPath, '--out', matrixOutPath],
      { cwd: ROOT, encoding: 'utf8' },
    );
    assert.equal(checkRun.status, 0, `matrix --check failed:\n${checkRun.stderr || checkRun.stdout}`);

    const markdown = readFileSync(matrixOutPath, 'utf8');
    assert.ok(markdown.includes(`Measured on \`${headSha.slice(0, 12)}\``));
    assert.ok(markdown.includes(`at commit \`${headSha}\``));
    assert.ok(markdown.includes('9 strict dry-run passed, 3 expected activation blockers passed, WASM=verified'));
    assert.ok(markdown.includes('PASS: strict dry-run (0 writes)'));
    assert.ok(markdown.includes('PASS: expected activation blocker'));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('verify-migration-corpus fails closed on invalid or unresolvable commitSha when --json-out is requested', () => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'archway-corpus-commit-fail-'));
  try {
    const outPath = path.join(workDir, 'should-not-exist.json');

    // Explicit "unknown" commit must fail closed and never emit a report file.
    const unknownRun = spawnSync(
      process.execPath,
      [VERIFY_SCRIPT, '--commit', 'unknown', '--json-out', outPath],
      { cwd: ROOT, encoding: 'utf8' },
    );
    assert.notEqual(unknownRun.status, 0);
    assert.equal(existsSync(outPath), false);

    // Invalid GITHUB_SHA must fail closed.
    assert.throws(
      () => resolveCommitSha({ env: { GITHUB_SHA: 'not-a-sha' }, root: workDir }),
      /Invalid GITHUB_SHA/,
    );

    // Outside a git checkout without --commit or GITHUB_SHA returns null (never "unknown").
    assert.equal(resolveCommitSha({ env: {}, root: workDir }), null);

    // Valid explicit --commit overrides git/env cleanly.
    const validSha = 'a'.repeat(40);
    assert.equal(resolveCommitSha({ explicitCommit: validSha.toUpperCase(), env: {}, root: workDir }), validSha);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('measured corpus report validation rejects tampered aggregates, unknown commitSha, duplicates, and mismatched strict/blocker statuses', () => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'archway-matrix-tamper-'));
  try {
    const tamperedPath = path.join(workDir, 'tampered.json');
    const validSha = '0123456789abcdef0123456789abcdef01234567';
    const baseResults = manifestFixtures.map((fixture) => ({
      id: fixture.id,
      source: fixture.source,
      file: fixture.file,
      expectDryRunStrict: Boolean(fixture.expectDryRunStrict),
      migrationStatus: fixture.expectedMigrationStatus,
      blockers: fixture.expectedBlockerCount,
      postWaitRefresh: Boolean(fixture.expectPostWaitRefresh),
      wasmValidated: true,
      secrets: 0,
      dryRun: fixture.expectDryRunStrict ? 'PASS (0 writes)' : 'skipped (blocker fixture)',
      dryRunOutcome: fixture.expectDryRunStrict ? 'passed_zero_writes' : 'expected_activation_blocker',
      passed: true,
      errors: [],
    }));
    const strictCount = manifestFixtures.filter((f) => Boolean(f.expectDryRunStrict)).length;
    const blockerCount = manifestFixtures.length - strictCount;
    const validReport = {
      schema: 'archway.flows.migration-corpus-report.v1',
      generatedAt: '2027-01-01T00:00:00.000Z',
      commitSha: validSha,
      wasmVerified: true,
      totalFixtures: manifestFixtures.length,
      total: manifestFixtures.length,
      passed: manifestFixtures.length,
      failed: 0,
      strictDryRunExpected: strictCount,
      strictDryRunPassed: strictCount,
      expectedActivationBlockers: blockerCount,
      expectedActivationBlockersPassed: blockerCount,
      results: baseResults,
    };

    // Baseline synthetic valid report passes cleanly.
    const validated = validateMeasuredCorpusReport(validReport, manifestFixtures, 'baseline');
    assert.equal(validated.byId.size, manifestFixtures.length);

    // 1. "unknown" commitSha fails closed (both directly and via CLI --corpus-report).
    const unknownShaReport = cloneReport(validReport);
    unknownShaReport.commitSha = 'unknown';
    assert.throws(
      () => validateMeasuredCorpusReport(unknownShaReport, manifestFixtures, 'unknown-sha'),
      /Invalid commitSha/,
    );
    writeFileSync(tamperedPath, JSON.stringify(unknownShaReport), 'utf8');
    const cliUnknown = spawnSync(process.execPath, [MATRIX_SCRIPT, '--check', '--corpus-report', tamperedPath], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.notEqual(cliUnknown.status, 0);
    assert.match(cliUnknown.stderr, /Invalid commitSha/);

    // Uppercase or short SHA also fails closed.
    const shortShaReport = cloneReport(validReport);
    shortShaReport.commitSha = validSha.slice(0, 12);
    assert.throws(
      () => validateMeasuredCorpusReport(shortShaReport, manifestFixtures, 'short-sha'),
      /Invalid commitSha/,
    );

    // 2. Tampered aggregates fail closed.
    for (const [field, badValue] of [
      ['totalFixtures', manifestFixtures.length + 1],
      ['passed', manifestFixtures.length - 1],
      ['failed', 1],
      ['strictDryRunPassed', strictCount - 1],
      ['expectedActivationBlockersPassed', blockerCount + 1],
    ]) {
      const tampered = cloneReport(validReport);
      tampered[field] = badValue;
      assert.throws(
        () => validateMeasuredCorpusReport(tampered, manifestFixtures, `tampered-${field}`),
        new RegExp(`aggregate mismatch.*${field}`),
      );
    }

    // 3. Duplicate fixture ID fails closed.
    const duplicateReport = cloneReport(validReport);
    duplicateReport.results.push(cloneReport(duplicateReport.results[0]));
    assert.throws(
      () => validateMeasuredCorpusReport(duplicateReport, manifestFixtures, 'duplicate-id'),
      /Duplicate fixture ID/,
    );

    // Unknown fixture ID fails closed.
    const unknownFixtureReport = cloneReport(validReport);
    unknownFixtureReport.results.push({
      ...cloneReport(unknownFixtureReport.results[0]),
      id: 'shopify-99-unknown-fixture',
    });
    assert.throws(
      () => validateMeasuredCorpusReport(unknownFixtureReport, manifestFixtures, 'unknown-id'),
      /Unknown fixture ID/,
    );

    // Missing manifest fixture fails closed.
    const missingFixtureReport = cloneReport(validReport);
    missingFixtureReport.results.pop();
    assert.throws(
      () => validateMeasuredCorpusReport(missingFixtureReport, manifestFixtures, 'missing-id'),
      /missing manifest fixture/,
    );

    // 4. Mismatched blocker/strict outcomes fail closed.
    const strictIndex = validReport.results.findIndex((r) => r.expectDryRunStrict);
    const blockerIndex = validReport.results.findIndex((r) => !r.expectDryRunStrict);
    assert.ok(strictIndex >= 0 && blockerIndex >= 0);

    // Strict fixture claiming expected_activation_blocker fails closed.
    const wrongStrictOutcome = cloneReport(validReport);
    wrongStrictOutcome.results[strictIndex].dryRunOutcome = 'expected_activation_blocker';
    assert.throws(
      () => validateMeasuredCorpusReport(wrongStrictOutcome, manifestFixtures, 'wrong-strict-outcome'),
      /expected "passed_zero_writes"/,
    );

    // Blocker fixture claiming passed_zero_writes fails closed.
    const wrongBlockerOutcome = cloneReport(validReport);
    wrongBlockerOutcome.results[blockerIndex].dryRunOutcome = 'passed_zero_writes';
    assert.throws(
      () => validateMeasuredCorpusReport(wrongBlockerOutcome, manifestFixtures, 'wrong-blocker-outcome'),
      /expected "expected_activation_blocker"/,
    );

    // Flipped expectDryRunStrict flag vs manifest fails closed.
    const flippedStrictFlag = cloneReport(validReport);
    flippedStrictFlag.results[blockerIndex].expectDryRunStrict = true;
    assert.throws(
      () => validateMeasuredCorpusReport(flippedStrictFlag, manifestFixtures, 'flipped-strict'),
      /expected false from manifest/,
    );

    // Passed=true with dryRunOutcome="failed" or non-empty errors fails closed.
    const failedOutcomeOnPass = cloneReport(validReport);
    failedOutcomeOnPass.results[strictIndex].dryRunOutcome = 'failed';
    assert.throws(
      () => validateMeasuredCorpusReport(failedOutcomeOnPass, manifestFixtures, 'failed-on-pass'),
      /expected "passed_zero_writes"/,
    );

    const errorsOnPass = cloneReport(validReport);
    errorsOnPass.results[strictIndex].errors = ['hidden failure'];
    assert.throws(
      () => validateMeasuredCorpusReport(errorsOnPass, manifestFixtures, 'errors-on-pass'),
      /marked passed=true but contains 1 error/,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
