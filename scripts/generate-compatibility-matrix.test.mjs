/**
 * Behavioral tests for strict measured migration corpus reports (V13-E):
 * - Real verify-migration-corpus.mjs --json-out -> generate-compatibility-matrix.mjs --corpus-report round-trip
 *   bound to actual Git HEAD and manifest SHA-256
 * - Explicit --commit differing from Git HEAD fails closed unless --allow-commit-override is passed
 * - Mismatched commitSha vs Git HEAD, unbound commitSource, and mismatched manifestSha256 fail closed
 * - Passing fixtures with wasmValidated: false, secretsClean: false, wrong migrationStatus,
 *   wrong blockers count, or inconsistent strictDryRunExecuted/strictDryRunPassed fail closed
 * - Tampered aggregate counts, duplicate/unknown/missing fixture IDs fail closed
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  computeManifestSha256FromBytes,
  validateMeasuredCorpusReport,
} from './generate-compatibility-matrix.mjs';
import {
  resolveCommitBinding,
  resolveCommitSha,
} from './verify-migration-corpus.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERIFY_SCRIPT = path.join(ROOT, 'scripts', 'verify-migration-corpus.mjs');
const MATRIX_SCRIPT = path.join(ROOT, 'scripts', 'generate-compatibility-matrix.mjs');
const MANIFEST_PATH = path.join(ROOT, 'examples', 'migration-corpus', 'manifest.json');

const manifestRawBytes = readFileSync(MANIFEST_PATH);
const currentManifestSha256 = createHash('sha256').update(manifestRawBytes).digest('hex');
const manifestFixtures = JSON.parse(manifestRawBytes.toString('utf8')).fixtures;
const currentHeadSha = execFileSync('git', ['rev-parse', 'HEAD'], {
  cwd: ROOT,
  encoding: 'utf8',
})
  .trim()
  .toLowerCase();

function cloneReport(report) {
  return JSON.parse(JSON.stringify(report));
}

function buildValidReport({
  commitSha = currentHeadSha,
  commitSource = 'git_head',
  manifestSha256 = currentManifestSha256,
} = {}) {
  const baseResults = manifestFixtures.map((fixture) => {
    const strict = Boolean(fixture.expectDryRunStrict);
    return {
      id: fixture.id,
      source: fixture.source,
      file: fixture.file,
      expectDryRunStrict: strict,
      migrationStatus: fixture.expectedMigrationStatus,
      blockers: fixture.expectedBlockerCount,
      postWaitRefresh: Boolean(fixture.expectPostWaitRefresh),
      postWaitRefreshVerified: Boolean(fixture.expectPostWaitRefresh),
      losslessIdsVerified: Boolean(fixture.expectLossless64BitId),
      explicitForEachVerified: Boolean(fixture.expectForEach),
      codeNodeVerified: Boolean(fixture.expectCodeNode),
      wasmValidated: true,
      secrets: 0,
      secretsClean: true,
      strictDryRunExecuted: strict,
      strictDryRunPassed: strict,
      dryRun: strict ? 'PASS (0 writes)' : 'skipped (blocker fixture)',
      dryRunOutcome: strict ? 'passed_zero_writes' : 'expected_activation_blocker',
      passed: true,
      errors: [],
    };
  });
  const strictCount = manifestFixtures.filter((f) => Boolean(f.expectDryRunStrict)).length;
  const blockerCount = manifestFixtures.length - strictCount;
  return {
    schema: 'archway.flows.migration-corpus-report.v1',
    generatedAt: '2027-01-01T00:00:00.000Z',
    commitSha,
    commitSource,
    manifestSha256,
    wasmRequired: true,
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
}

test('valid --json-out -> --corpus-report round-trip renders measured Git-HEAD and manifest-bound matrix and passes validation', () => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'archway-matrix-roundtrip-'));
  try {
    const reportPath = path.join(workDir, 'corpus-report.json');
    const matrixOutPath = path.join(workDir, 'COMPATIBILITY-MATRIX.measured.md');
    assert.equal(computeManifestSha256FromBytes(manifestRawBytes), currentManifestSha256);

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
    assert.equal(report.commitSha, currentHeadSha);
    assert.equal(report.commitSource, 'git_head');
    assert.equal(report.manifestSha256, currentManifestSha256);
    assert.equal(report.wasmRequired, true);
    assert.equal(report.wasmVerified, true);
    assert.equal(report.totalFixtures, manifestFixtures.length);
    assert.equal(report.strictDryRunPassed, 9);
    assert.equal(report.expectedActivationBlockersPassed, 3);

    const manifestById = new Map(manifestFixtures.map((fixture) => [fixture.id, fixture]));
    for (const row of report.results) {
      const manifestFixture = manifestById.get(row.id);
      assert.ok(manifestFixture, `Expected manifest fixture for ${row.id}`);
      assert.equal(row.source, manifestFixture.source);
      assert.equal(row.file, manifestFixture.file);
      assert.equal(row.wasmValidated, true, `Expected wasmValidated=true for ${row.id}`);
      assert.equal(row.secretsClean, true, `Expected secretsClean=true for ${row.id}`);
      assert.equal(typeof row.postWaitRefreshVerified, 'boolean');
      assert.equal(typeof row.losslessIdsVerified, 'boolean');
      assert.equal(typeof row.explicitForEachVerified, 'boolean');
      assert.equal(typeof row.codeNodeVerified, 'boolean');
      if (manifestFixture.expectPostWaitRefresh) {
        assert.equal(row.postWaitRefreshVerified, true, `Expected postWaitRefreshVerified=true for ${row.id}`);
      }
      if (manifestFixture.expectLossless64BitId) {
        assert.equal(row.losslessIdsVerified, true, `Expected losslessIdsVerified=true for ${row.id}`);
      }
      if (manifestFixture.expectForEach) {
        assert.equal(row.explicitForEachVerified, true, `Expected explicitForEachVerified=true for ${row.id}`);
      }
      if (manifestFixture.expectCodeNode) {
        assert.equal(row.codeNodeVerified, true, `Expected codeNodeVerified=true for ${row.id}`);
      }
      if (row.expectDryRunStrict) {
        assert.equal(row.blockers, 0, `Expected blockers=0 for strict fixture ${row.id}`);
        assert.equal(row.strictDryRunExecuted, true);
        assert.equal(row.strictDryRunPassed, true);
      } else {
        assert.ok(row.blockers >= 1, `Expected blockers>=1 for blocker fixture ${row.id}`);
        assert.equal(row.strictDryRunExecuted, false);
        assert.equal(row.strictDryRunPassed, false);
      }
    }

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
    assert.ok(markdown.includes(`Measured on \`${currentHeadSha.slice(0, 12)}\``));
    assert.ok(markdown.includes(`at commit \`${currentHeadSha}\``));
    assert.ok(markdown.includes('9 strict dry-run passed, 3 expected activation blockers passed, WASM=verified'));
    assert.ok(markdown.includes('PASS: strict dry-run (0 writes)'));
    assert.ok(markdown.includes('PASS: expected activation blocker'));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('verify-migration-corpus fails closed on mismatched --commit inside a Git repo unless --allow-commit-override is passed', () => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'archway-corpus-commit-fail-'));
  try {
    const outPath = path.join(workDir, 'should-not-exist.json');
    const overrideOutPath = path.join(workDir, 'override-report.json');
    const matrixOutPath = path.join(workDir, 'override-matrix.md');
    const otherSha = currentHeadSha.startsWith('0') ? '1'.repeat(40) : '0'.repeat(40);

    // Explicit "unknown" commit must fail closed and never emit a report file.
    const unknownRun = spawnSync(
      process.execPath,
      [VERIFY_SCRIPT, '--commit', 'unknown', '--json-out', outPath],
      { cwd: ROOT, encoding: 'utf8' },
    );
    assert.notEqual(unknownRun.status, 0);
    assert.equal(existsSync(outPath), false);

    // Explicit valid SHA differing from Git HEAD MUST fail closed without --allow-commit-override.
    assert.throws(
      () => resolveCommitBinding({ explicitCommit: otherSha, root: ROOT }),
      /does not match Git HEAD/,
    );
    const mismatchCli = spawnSync(
      process.execPath,
      [VERIFY_SCRIPT, '--commit', otherSha, '--json-out', outPath],
      { cwd: ROOT, encoding: 'utf8', env: { ...process.env, FLOWS_REQUIRE_WASM: '1' } },
    );
    assert.notEqual(mismatchCli.status, 0);
    assert.match(mismatchCli.stderr, /does not match Git HEAD/);
    assert.equal(existsSync(outPath), false);

    // Passing --allow-commit-override explicitly permits overriding inside Git and records commitSource="explicit_override".
    const overrideBinding = resolveCommitBinding({
      explicitCommit: otherSha.toUpperCase(),
      allowCommitOverride: true,
      root: ROOT,
    });
    assert.equal(overrideBinding.commitSha, otherSha);
    assert.equal(overrideBinding.commitSource, 'explicit_override');

    const overrideCli = spawnSync(
      process.execPath,
      [VERIFY_SCRIPT, '--commit', otherSha, '--allow-commit-override', '--json-out', overrideOutPath],
      { cwd: ROOT, encoding: 'utf8', env: { ...process.env, FLOWS_REQUIRE_WASM: '1' } },
    );
    assert.equal(overrideCli.status, 0, overrideCli.stderr || overrideCli.stdout);
    const overrideReport = JSON.parse(readFileSync(overrideOutPath, 'utf8'));
    assert.equal(overrideReport.commitSha, otherSha);
    assert.equal(overrideReport.commitSource, 'explicit_override');

    // Matrix generator MUST reject the explicit_override report unless --expected-commit matches!
    const rejectedWithoutExpected = spawnSync(
      process.execPath,
      [MATRIX_SCRIPT, '--corpus-report', overrideOutPath, '--out', matrixOutPath],
      { cwd: ROOT, encoding: 'utf8' },
    );
    assert.notEqual(rejectedWithoutExpected.status, 0);
    assert.match(rejectedWithoutExpected.stderr, /Unbound commitSource "explicit_override"/);

    const acceptedWithExpected = spawnSync(
      process.execPath,
      [MATRIX_SCRIPT, '--corpus-report', overrideOutPath, '--expected-commit', otherSha, '--out', matrixOutPath],
      { cwd: ROOT, encoding: 'utf8' },
    );
    assert.equal(acceptedWithExpected.status, 0, acceptedWithExpected.stderr || acceptedWithExpected.stdout);

    // Invalid GITHUB_SHA must fail closed.
    assert.throws(
      () => resolveCommitSha({ env: { GITHUB_SHA: 'not-a-sha' }, root: workDir }),
      /Invalid GITHUB_SHA/,
    );

    // Outside a git checkout without --commit or GITHUB_SHA returns null (never "unknown").
    assert.equal(resolveCommitSha({ env: {}, root: workDir }), null);

    // Explicit --commit outside a git checkout succeeds and marks explicit_override.
    const outsideBinding = resolveCommitBinding({
      explicitCommit: otherSha.toUpperCase(),
      env: {},
      root: workDir,
    });
    assert.equal(outsideBinding.commitSha, otherSha);
    assert.equal(outsideBinding.commitSource, 'explicit_override');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('measured corpus report validation enforces Git HEAD binding, manifestSha256, and per-fixture consistency', () => {
  const workDir = mkdtempSync(path.join(tmpdir(), 'archway-matrix-tamper-'));
  try {
    const tamperedPath = path.join(workDir, 'tampered.json');
    const otherSha = currentHeadSha.startsWith('0') ? '1'.repeat(40) : '0'.repeat(40);
    const otherManifestSha = currentManifestSha256.startsWith('a') ? 'b'.repeat(64) : 'a'.repeat(64);
    const validReport = buildValidReport();
    const strictCount = manifestFixtures.filter((f) => Boolean(f.expectDryRunStrict)).length;
    const blockerCount = manifestFixtures.length - strictCount;

    // Baseline report bound to real Git HEAD and real manifestSha256 passes cleanly.
    const validated = validateMeasuredCorpusReport(validReport, manifestFixtures, 'baseline');
    assert.equal(validated.byId.size, manifestFixtures.length);

    // 1. "unknown" or malformed commitSha fails closed (both directly and via CLI --corpus-report).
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

    const shortShaReport = cloneReport(validReport);
    shortShaReport.commitSha = currentHeadSha.slice(0, 12);
    assert.throws(
      () => validateMeasuredCorpusReport(shortShaReport, manifestFixtures, 'short-sha'),
      /Invalid commitSha/,
    );

    // 2. Mismatched commit SHA vs Git HEAD fails closed (both directly and via CLI).
    const staleHeadReport = cloneReport(validReport);
    staleHeadReport.commitSha = otherSha;
    assert.throws(
      () => validateMeasuredCorpusReport(staleHeadReport, manifestFixtures, 'stale-head'),
      /does not match Git HEAD/,
    );
    writeFileSync(tamperedPath, JSON.stringify(staleHeadReport), 'utf8');
    const cliStaleHead = spawnSync(process.execPath, [MATRIX_SCRIPT, '--check', '--corpus-report', tamperedPath], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.notEqual(cliStaleHead.status, 0);
    assert.match(cliStaleHead.stderr, /does not match Git HEAD/);

    // Explicit --expected-commit matching staleHeadReport passes, while wrong --expected-commit fails closed.
    assert.equal(
      validateMeasuredCorpusReport(staleHeadReport, manifestFixtures, 'expected-match', {
        expectedCommit: otherSha,
      }).byId.size,
      manifestFixtures.length,
    );
    assert.throws(
      () =>
        validateMeasuredCorpusReport(validReport, manifestFixtures, 'expected-mismatch', {
          expectedCommit: otherSha,
        }),
      /does not match --expected-commit/,
    );

    // 3. Mismatched or malformed manifestSha256 fails closed (both directly and via CLI).
    const wrongManifestReport = cloneReport(validReport);
    wrongManifestReport.manifestSha256 = otherManifestSha;
    assert.throws(
      () => validateMeasuredCorpusReport(wrongManifestReport, manifestFixtures, 'wrong-manifest-sha'),
      /Manifest SHA-256 mismatch/,
    );
    writeFileSync(tamperedPath, JSON.stringify(wrongManifestReport), 'utf8');
    const cliWrongManifest = spawnSync(
      process.execPath,
      [MATRIX_SCRIPT, '--check', '--corpus-report', tamperedPath],
      { cwd: ROOT, encoding: 'utf8' },
    );
    assert.notEqual(cliWrongManifest.status, 0);
    assert.match(cliWrongManifest.stderr, /Manifest SHA-256 mismatch/);

    // 4. wasmRequired / wasmVerified must be true.
    const noWasmReqReport = cloneReport(validReport);
    noWasmReqReport.wasmRequired = false;
    assert.throws(
      () => validateMeasuredCorpusReport(noWasmReqReport, manifestFixtures, 'no-wasm-req'),
      /Invalid wasmRequired/,
    );
    const noWasmVerifiedReport = cloneReport(validReport);
    noWasmVerifiedReport.wasmVerified = false;
    assert.throws(
      () => validateMeasuredCorpusReport(noWasmVerifiedReport, manifestFixtures, 'no-wasm-verified'),
      /Invalid wasmVerified/,
    );

    // 5. Tampered aggregates fail closed.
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

    // 6. Duplicate, unknown, and missing fixture IDs fail closed.
    const duplicateReport = cloneReport(validReport);
    duplicateReport.results.push(cloneReport(duplicateReport.results[0]));
    assert.throws(
      () => validateMeasuredCorpusReport(duplicateReport, manifestFixtures, 'duplicate-id'),
      /Duplicate fixture ID/,
    );

    const unknownFixtureReport = cloneReport(validReport);
    unknownFixtureReport.results.push({
      ...cloneReport(unknownFixtureReport.results[0]),
      id: 'shopify-99-unknown-fixture',
    });
    assert.throws(
      () => validateMeasuredCorpusReport(unknownFixtureReport, manifestFixtures, 'unknown-id'),
      /Unknown fixture ID/,
    );

    const missingFixtureReport = cloneReport(validReport);
    missingFixtureReport.results.pop();
    assert.throws(
      () => validateMeasuredCorpusReport(missingFixtureReport, manifestFixtures, 'missing-id'),
      /missing manifest fixture/,
    );

    // 7. Per-fixture measurement consistency checks fail closed.
    const strictIndex = validReport.results.findIndex((r) => r.expectDryRunStrict);
    const blockerIndex = validReport.results.findIndex((r) => !r.expectDryRunStrict);
    assert.ok(strictIndex >= 0 && blockerIndex >= 0);

    // Passing fixture with wasmValidated: false fails closed.
    const badWasmRow = cloneReport(validReport);
    badWasmRow.results[strictIndex].wasmValidated = false;
    assert.throws(
      () => validateMeasuredCorpusReport(badWasmRow, manifestFixtures, 'bad-wasm-row'),
      /wasmValidated=false/,
    );

    // Passing fixture with secretsClean: false fails closed.
    const badSecretsRow = cloneReport(validReport);
    badSecretsRow.results[strictIndex].secretsClean = false;
    badSecretsRow.results[strictIndex].secrets = 1;
    assert.throws(
      () => validateMeasuredCorpusReport(badSecretsRow, manifestFixtures, 'bad-secrets-row'),
      /secretsClean=false/,
    );

    // Passing fixture with wrong migrationStatus fails closed.
    const badStatusRow = cloneReport(validReport);
    badStatusRow.results[strictIndex].migrationStatus = 'partial';
    assert.throws(
      () => validateMeasuredCorpusReport(badStatusRow, manifestFixtures, 'bad-status-row'),
      /migrationStatus="partial"/,
    );

    // Strict fixture with non-zero blockers fails closed.
    const strictWithBlockers = cloneReport(validReport);
    strictWithBlockers.results[strictIndex].blockers = 1;
    assert.throws(
      () => validateMeasuredCorpusReport(strictWithBlockers, manifestFixtures, 'strict-with-blockers'),
      /has blockers=1, expected 0/,
    );

    // Blocker fixture with zero blockers fails closed.
    const blockerWithZero = cloneReport(validReport);
    blockerWithZero.results[blockerIndex].blockers = 0;
    assert.throws(
      () => validateMeasuredCorpusReport(blockerWithZero, manifestFixtures, 'blocker-zero-blockers'),
      /has blockers=0, expected 1/,
    );

    // Strict fixture with strictDryRunExecuted: false or strictDryRunPassed: false fails closed.
    const strictNotExecuted = cloneReport(validReport);
    strictNotExecuted.results[strictIndex].strictDryRunExecuted = false;
    strictNotExecuted.results[strictIndex].strictDryRunPassed = false;
    assert.throws(
      () => validateMeasuredCorpusReport(strictNotExecuted, manifestFixtures, 'strict-not-executed'),
      /strictDryRunExecuted=true and strictDryRunPassed=true/,
    );

    const strictNotPassed = cloneReport(validReport);
    strictNotPassed.results[strictIndex].strictDryRunPassed = false;
    assert.throws(
      () => validateMeasuredCorpusReport(strictNotPassed, manifestFixtures, 'strict-not-passed'),
      /strictDryRunExecuted=true and strictDryRunPassed=true/,
    );

    // Blocker fixture claiming strictDryRunExecuted: true fails closed.
    const blockerExecutedStrict = cloneReport(validReport);
    blockerExecutedStrict.results[blockerIndex].strictDryRunExecuted = true;
    assert.throws(
      () => validateMeasuredCorpusReport(blockerExecutedStrict, manifestFixtures, 'blocker-executed-strict'),
      /strictDryRunExecuted=false and strictDryRunPassed=false/,
    );

    // Mismatched dryRunOutcome, expectDryRunStrict, or non-empty errors on passed=true fail closed.
    const wrongStrictOutcome = cloneReport(validReport);
    wrongStrictOutcome.results[strictIndex].dryRunOutcome = 'expected_activation_blocker';
    assert.throws(
      () => validateMeasuredCorpusReport(wrongStrictOutcome, manifestFixtures, 'wrong-strict-outcome'),
      /expected "passed_zero_writes"/,
    );

    const wrongBlockerOutcome = cloneReport(validReport);
    wrongBlockerOutcome.results[blockerIndex].dryRunOutcome = 'passed_zero_writes';
    assert.throws(
      () => validateMeasuredCorpusReport(wrongBlockerOutcome, manifestFixtures, 'wrong-blocker-outcome'),
      /expected "expected_activation_blocker"/,
    );

    const flippedStrictFlag = cloneReport(validReport);
    flippedStrictFlag.results[blockerIndex].expectDryRunStrict = true;
    assert.throws(
      () => validateMeasuredCorpusReport(flippedStrictFlag, manifestFixtures, 'flipped-strict'),
      /expected false from manifest/,
    );

    const errorsOnPass = cloneReport(validReport);
    errorsOnPass.results[strictIndex].errors = ['hidden failure'];
    assert.throws(
      () => validateMeasuredCorpusReport(errorsOnPass, manifestFixtures, 'errors-on-pass'),
      /marked passed=true but contains 1 error/,
    );

    // 8. Required post-wait refresh, lossless 64-bit IDs, explicit for_each, and code node measurements fail closed (V13-E).
    const postWaitIndex = manifestFixtures.findIndex((f) => f.expectPostWaitRefresh === true);
    assert.ok(postWaitIndex >= 0);
    const badPostWait = cloneReport(validReport);
    badPostWait.results[postWaitIndex].postWaitRefresh = false;
    badPostWait.results[postWaitIndex].postWaitRefreshVerified = false;
    assert.throws(
      () => validateMeasuredCorpusReport(badPostWait, manifestFixtures, 'bad-post-wait'),
      /postWaitRefreshVerified=false/,
    );

    const mismatchedPostWaitLegacy = cloneReport(validReport);
    mismatchedPostWaitLegacy.results[postWaitIndex].postWaitRefresh = false;
    assert.throws(
      () => validateMeasuredCorpusReport(mismatchedPostWaitLegacy, manifestFixtures, 'mismatched-post-wait'),
      /inconsistent postWaitRefresh=false and postWaitRefreshVerified=true/,
    );

    const losslessIndex = manifestFixtures.findIndex((f) => Boolean(f.expectLossless64BitId));
    assert.ok(losslessIndex >= 0);
    const badLossless = cloneReport(validReport);
    badLossless.results[losslessIndex].losslessIdsVerified = false;
    assert.throws(
      () => validateMeasuredCorpusReport(badLossless, manifestFixtures, 'bad-lossless'),
      /losslessIdsVerified=false/,
    );

    const forEachIndex = manifestFixtures.findIndex((f) => f.expectForEach === true);
    assert.ok(forEachIndex >= 0);
    const badForEach = cloneReport(validReport);
    badForEach.results[forEachIndex].explicitForEachVerified = false;
    assert.throws(
      () => validateMeasuredCorpusReport(badForEach, manifestFixtures, 'bad-foreach'),
      /explicitForEachVerified=false/,
    );

    const codeNodeIndex = manifestFixtures.findIndex((f) => f.expectCodeNode === true);
    assert.ok(codeNodeIndex >= 0);
    const badCodeNode = cloneReport(validReport);
    badCodeNode.results[codeNodeIndex].codeNodeVerified = false;
    assert.throws(
      () => validateMeasuredCorpusReport(badCodeNode, manifestFixtures, 'bad-code-node'),
      /codeNodeVerified=false/,
    );

    // 9. Mutated source or wrong file on a manifest fixture fails closed (V13-E).
    const shopifyIndex = manifestFixtures.findIndex((f) => f.source === 'shopify-flow');
    assert.ok(shopifyIndex >= 0);
    const mutatedSource = cloneReport(validReport);
    mutatedSource.results[shopifyIndex].source = 'n8n';
    assert.throws(
      () => validateMeasuredCorpusReport(mutatedSource, manifestFixtures, 'mutated-source'),
      /has source="n8n", expected "shopify-flow" from manifest/,
    );

    const wrongFile = cloneReport(validReport);
    wrongFile.results[shopifyIndex].file = 'n8n/09-order-slack-klaviyo.json';
    assert.throws(
      () => validateMeasuredCorpusReport(wrongFile, manifestFixtures, 'wrong-file'),
      /has file="n8n\/09-order-slack-klaviyo\.json", expected/,
    );

    // 10. When Git HEAD is unavailable (gitHeadSha: null), fail closed unless --expected-commit matches (V13-E).
    const noHeadArbitraryReport = buildValidReport({ commitSha: otherSha });
    assert.throws(
      () =>
        validateMeasuredCorpusReport(noHeadArbitraryReport, manifestFixtures, 'no-git-head', {
          gitHeadSha: null,
        }),
      /--expected-commit <sha> is required to validate a measured corpus report when Git HEAD is unavailable/,
    );
    assert.throws(
      () =>
        validateMeasuredCorpusReport(noHeadArbitraryReport, manifestFixtures, 'outside-git-dir', {
          root: workDir,
        }),
      /--expected-commit <sha> is required to validate a measured corpus report when Git HEAD is unavailable/,
    );

    // Matching expectedCommit with gitHeadSha: null succeeds cleanly.
    const acceptedNoHead = validateMeasuredCorpusReport(
      noHeadArbitraryReport,
      manifestFixtures,
      'no-git-head-with-expected',
      {
        gitHeadSha: null,
        expectedCommit: otherSha,
      },
    );
    assert.equal(acceptedNoHead.byId.size, manifestFixtures.length);

    // Mismatched expectedCommit with gitHeadSha: null still fails closed.
    assert.throws(
      () =>
        validateMeasuredCorpusReport(noHeadArbitraryReport, manifestFixtures, 'no-git-head-mismatch', {
          gitHeadSha: null,
          expectedCommit: currentHeadSha,
        }),
      /does not match --expected-commit/,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
