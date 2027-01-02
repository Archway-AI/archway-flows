#!/usr/bin/env node
/**
 * Verifies all fixtures in examples/migration-corpus/manifest.json:
 * - Imports Shopify Flow (.flow, text or binary-digest-prefixed) and n8n (.json)
 *   using pinned TOP25_CONNECTOR_PACK descriptors.
 * - Validates every imported definition in BOTH TypeScript (validateFlowDefinition)
 *   and compiled Rust WASM (packages/kernel-wasm validateFlow).
 * - Verifies scanRawSecrets returns [] on raw inputs and imported definitions.
 * - Verifies expected blocker counts/codes, auto-inserted post-wait refresh steps,
 *   lossless 64-bit ID preservation, and structural expectations.
 * - Runs the compiled CLI (`--dry-run --strict`) on every clean fixture and asserts
 *   simulatedDecisionPathVerified === true, liveProviderVerified === false, and 0 external writes.
 *
 * Options:
 *   --json               Print the measured verification report JSON to stdout.
 *   --json-out <path>    Write the measured verification report JSON (including commitSha)
 *                        to <path> for consumption by scripts/generate-compatibility-matrix.mjs.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CORPUS_DIR = path.join(ROOT, 'examples', 'migration-corpus');
const MANIFEST_PATH = path.join(CORPUS_DIR, 'manifest.json');
const CONFIG_DIST = path.join(ROOT, 'packages', 'config', 'dist', 'index.js');
const EXTENSIONS_DIST = path.join(ROOT, 'packages', 'extensions', 'dist', 'index.js');
const WASM_DIST = path.join(ROOT, 'packages', 'kernel-wasm', 'dist', 'index.js');
const CLI_DIST = path.join(ROOT, 'packages', 'cli', 'dist', 'index.js');

export const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;

export function resolveGitHeadSha(root = ROOT) {
  try {
    const gitSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .trim()
      .toLowerCase();
    if (COMMIT_SHA_RE.test(gitSha)) {
      return gitSha;
    }
  } catch {
    // Not inside a git checkout.
  }
  return null;
}

export function resolveCommitBinding({
  explicitCommit,
  allowCommitOverride = false,
  env = process.env,
  root = ROOT,
} = {}) {
  const gitHeadSha = resolveGitHeadSha(root);
  let normalizedEnvSha = null;
  if (typeof env?.GITHUB_SHA === 'string' && env.GITHUB_SHA.trim().length > 0) {
    normalizedEnvSha = env.GITHUB_SHA.trim().toLowerCase();
    if (!COMMIT_SHA_RE.test(normalizedEnvSha)) {
      throw new Error(
        `Invalid GITHUB_SHA "${env.GITHUB_SHA}": expected a 40-character hexadecimal git commit SHA.`,
      );
    }
  }

  if (explicitCommit !== undefined && explicitCommit !== null) {
    const normalized = String(explicitCommit).trim().toLowerCase();
    if (!COMMIT_SHA_RE.test(normalized)) {
      throw new Error(
        `Invalid --commit SHA "${explicitCommit}": expected a 40-character hexadecimal git commit SHA.`,
      );
    }
    if (gitHeadSha !== null && normalized !== gitHeadSha) {
      if (!allowCommitOverride) {
        throw new Error(
          `Explicit --commit SHA "${normalized}" does not match Git HEAD "${gitHeadSha}". Pass --allow-commit-override to override revision binding explicitly.`,
        );
      }
      return { commitSha: normalized, commitSource: 'explicit_override', gitHeadSha };
    }
    return {
      commitSha: normalized,
      commitSource: gitHeadSha !== null ? 'git_head' : 'explicit_override',
      gitHeadSha,
    };
  }

  if (gitHeadSha !== null) {
    return { commitSha: gitHeadSha, commitSource: 'git_head', gitHeadSha };
  }

  if (normalizedEnvSha !== null) {
    return { commitSha: normalizedEnvSha, commitSource: 'explicit_override', gitHeadSha: null };
  }

  return { commitSha: null, commitSource: null, gitHeadSha: null };
}

export function resolveCommitSha({
  explicitCommit,
  allowCommitOverride = false,
  env = process.env,
  root = ROOT,
} = {}) {
  return resolveCommitBinding({ explicitCommit, allowCommitOverride, env, root }).commitSha;
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function buildPinnedDescriptors(exportTop25ConnectTools) {
  const tools = exportTop25ConnectTools();
  return new Map(
    tools.map((tool) => {
      const readOnly = tool.sideEffects === 'none' && tool.annotations?.destructiveHint !== true;
      const nonIdempotent =
        tool.sideEffects === 'non_idempotent' ||
        tool.annotations?.destructiveHint === true ||
        tool.annotations?.idempotentHint === false;
      const idempotent = !nonIdempotent && (tool.sideEffects === 'idempotent' || readOnly);
      return [
        tool.name,
        {
          name: tool.name,
          schemaHash: tool.schemaHash,
          inputSchema: isRecord(tool.inputSchema) ? tool.inputSchema : {},
          ...(isRecord(tool.outputSchema) ? { outputSchema: tool.outputSchema } : {}),
          readOnly,
          idempotent,
          nonIdempotent,
        },
      ];
    }),
  );
}

function collectNodeList(definition) {
  const nodes = [];
  const visit = (list) => {
    if (!Array.isArray(list)) return;
    for (const node of list) {
      if (!node || typeof node !== 'object') continue;
      nodes.push(node);
      if (node.type === 'for_each') {
        if (Array.isArray(node.body)) visit(node.body);
        else if (node.body && typeof node.body === 'object' && Array.isArray(node.body.nodes)) {
          visit(node.body.nodes);
        }
      }
    }
  };
  visit(definition?.nodes);
  return nodes;
}

export async function verifyMigrationCorpus({
  requireWasm = process.env.FLOWS_REQUIRE_WASM === '1',
  commitSha: explicitCommit,
  allowCommitOverride = false,
  requireCommitSha = false,
  env = process.env,
  root = ROOT,
} = {}) {
  const effectiveRequireWasm = Boolean(requireWasm || requireCommitSha);
  const { commitSha: resolvedCommitSha, commitSource } = resolveCommitBinding({
    explicitCommit,
    allowCommitOverride,
    env,
    root,
  });
  if (requireCommitSha && (!resolvedCommitSha || !COMMIT_SHA_RE.test(resolvedCommitSha) || !commitSource)) {
    throw new Error(
      'Cannot emit measured corpus report: unable to resolve a valid 40-character hex commitSha. Pass --commit <sha>, set GITHUB_SHA, or run inside a git checkout.',
    );
  }
  for (const [label, target] of [
    ['@archwayai/flows-config', CONFIG_DIST],
    ['@archwayai/flows-extensions', EXTENSIONS_DIST],
    ['@archwayai/flows-cli', CLI_DIST],
    ['corpus manifest', MANIFEST_PATH],
  ]) {
    if (!existsSync(target)) {
      throw new Error(`Missing required artifact (${label}): ${path.relative(ROOT, target)}. Run: pnpm -r build`);
    }
  }

  const [configMod, extensionsMod] = await Promise.all([
    import(pathToFileURL(CONFIG_DIST).href),
    import(pathToFileURL(EXTENSIONS_DIST).href),
  ]);

  const {
    findUnresolvedMigrationBlockers,
    importN8nWorkflow,
    importShopifyFlow,
    scanRawSecrets,
    validateFlowDefinition,
  } = configMod;
  const { exportTop25ConnectTools } = extensionsMod;

  let wasmMod = null;
  try {
    if (!existsSync(WASM_DIST)) {
      throw new Error(`WASM dist missing at ${path.relative(ROOT, WASM_DIST)}`);
    }
    const loaded = await import(pathToFileURL(WASM_DIST).href);
    await loaded.initKernel();
    wasmMod = loaded;
  } catch (error) {
    if (effectiveRequireWasm) {
      throw new Error(
        `FLOWS_REQUIRE_WASM=1 (or --json-out) requires the Rust WASM kernel, but it failed to load: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const manifestRawBytes = readFileSync(MANIFEST_PATH);
  const manifestSha256 = createHash('sha256').update(manifestRawBytes).digest('hex');
  const manifest = JSON.parse(manifestRawBytes.toString('utf8'));
  if (!manifest || manifest.schema !== 'archway.flows.migration-corpus.v1' || !Array.isArray(manifest.fixtures)) {
    throw new Error('Invalid migration corpus manifest schema.');
  }

  const descriptors = buildPinnedDescriptors(exportTop25ConnectTools);
  const tmpRoot = mkdtempSync(path.join(tmpdir(), 'flows-corpus-verify-'));
  const results = [];

  try {
    for (const fixture of manifest.fixtures) {
      const errors = [];
      const fixturePath = path.join(CORPUS_DIR, fixture.file);
      if (!existsSync(fixturePath)) {
        results.push({
          id: fixture.id,
          source: fixture.source,
          file: fixture.file,
          expectDryRunStrict: Boolean(fixture.expectDryRunStrict),
          migrationStatus: 'missing',
          blockers: 0,
          postWaitRefresh: false,
          postWaitRefreshVerified: false,
          losslessIdsVerified: false,
          explicitForEachVerified: false,
          codeNodeVerified: false,
          wasmValidated: false,
          secrets: 0,
          secretsClean: false,
          strictDryRunExecuted: false,
          strictDryRunPassed: false,
          dryRunOutcome: 'failed',
          dryRun: 'FAIL',
          passed: false,
          errors: [`Fixture file not found: ${fixture.file}`],
        });
        continue;
      }

      let importResult;
      let rawTextForSecretScan = null;
      if (fixture.source === 'shopify-flow') {
        const rawInput = fixture.binary ? readFileSync(fixturePath) : readFileSync(fixturePath, 'utf8');
        rawTextForSecretScan = fixture.binary ? rawInput.toString('utf8') : rawInput;
        importResult = importShopifyFlow(rawInput, { toolDescriptors: descriptors });
      } else if (fixture.source === 'n8n') {
        const rawText = readFileSync(fixturePath, 'utf8');
        rawTextForSecretScan = rawText;
        importResult = importN8nWorkflow(JSON.parse(rawText), { toolDescriptors: descriptors });
      } else {
        errors.push(`Unsupported fixture source: ${fixture.source}`);
      }

      const rawSecrets = rawTextForSecretScan ? scanRawSecrets(rawTextForSecretScan) : [];
      if (rawSecrets.length > 0) {
        errors.push(`Raw fixture leaked ${rawSecrets.length} secret finding(s).`);
      }

      const def = importResult?.definition;
      const report = importResult?.report ?? {};
      const warningCodes = (report.warnings ?? []).map((w) => w.code).filter(Boolean);
      const defSecrets = def ? scanRawSecrets(def) : [];
      if (defSecrets.length > 0) {
        errors.push(`Imported definition contains ${defSecrets.length} raw secret finding(s).`);
      }

      if (importResult?.ok !== fixture.expectedOk) {
        errors.push(`Expected import ok=${fixture.expectedOk}, got ${importResult?.ok}`);
      }
      if (report.migrationStatus !== fixture.expectedMigrationStatus) {
        errors.push(
          `Expected migrationStatus="${fixture.expectedMigrationStatus}", got "${report.migrationStatus}"`,
        );
      }

      const tsValidation = validateFlowDefinition(def, { strict: true });
      const tsErrors = tsValidation.findings.filter((f) => f.severity === 'error');
      if (tsErrors.length > 0) {
        errors.push(`TS validator errors: ${tsErrors.map((e) => `${e.code}:${e.message}`).join('; ')}`);
      }

      let wasmValid = null;
      if (wasmMod) {
        const wasmValidation = await wasmMod.validateFlow(def);
        wasmValid = wasmValidation.valid === true;
        if (!wasmValidation.valid || wasmValidation.errors.length > 0) {
          errors.push(
            `Rust WASM validator errors: ${wasmValidation.errors.map((e) => `${e.code}:${e.message}`).join('; ')}`,
          );
        }
        if ((tsErrors.length === 0) !== wasmValid) {
          errors.push(`TS/WASM validation parity mismatch (tsValid=${tsErrors.length === 0}, wasmValid=${wasmValid})`);
        }
      }

      const blockers = findUnresolvedMigrationBlockers(def);
      if (blockers.length !== fixture.expectedBlockerCount) {
        errors.push(`Expected ${fixture.expectedBlockerCount} blocker(s), got ${blockers.length}`);
      }
      const blockerText = [
        ...warningCodes,
        ...blockers.flatMap((b) => b.reasons ?? []),
      ];
      for (const expectedCode of fixture.expectedBlockerCodes ?? []) {
        if (!blockerText.includes(expectedCode)) {
          errors.push(`Expected blocker/warning code "${expectedCode}" not found (got: ${warningCodes.join(', ')})`);
        }
      }

      const allNodes = collectNodeList(def);

      const postWaitRefreshVerified =
        allNodes.some((n) => n.type === 'wait') &&
        allNodes.some((n) => n.type === 'refresh_entity') &&
        warningCodes.includes('SHOPIFY_POST_WAIT_REFRESH_INSERTED');
      if (fixture.expectPostWaitRefresh && !postWaitRefreshVerified) {
        errors.push('Expected auto-inserted post-wait refresh_entity step + SHOPIFY_POST_WAIT_REFRESH_INSERTED warning.');
      }

      let losslessIdsVerified = false;
      if (fixture.expectLossless64BitId) {
        const serialized = JSON.stringify(def) ?? '';
        const containsExact = serialized.includes(fixture.expectLossless64BitId);
        if (!containsExact) {
          errors.push(`Expected lossless 64-bit ID "${fixture.expectLossless64BitId}" in imported definition.`);
        }
        const rounded = String(Number(fixture.expectLossless64BitId));
        const containsRounded = rounded !== fixture.expectLossless64BitId && serialized.includes(rounded);
        if (containsRounded) {
          errors.push(`Detected IEEE-754 rounded 64-bit ID "${rounded}" instead of "${fixture.expectLossless64BitId}".`);
        }
        losslessIdsVerified = containsExact && !containsRounded;
      }

      const explicitForEachVerified =
        allNodes.some((n) => n.type === 'for_each') &&
        warningCodes.includes('N8N_LOOP_FLATTENED');
      if (fixture.expectForEach && !explicitForEachVerified) {
        errors.push('Expected explicit for_each node + N8N_LOOP_FLATTENED warning.');
      }

      const codeNodeVerified = allNodes.some((n) => n.type === 'code');
      if (fixture.expectCodeNode && !codeNodeVerified) {
        errors.push('Expected JS code node in imported definition.');
      }

      let dryRunStatus = 'skipped (blocker fixture)';
      let dryRunOutcome = 'expected_activation_blocker';
      let strictDryRunExecuted = false;
      let strictDryRunPassed = false;
      if (fixture.expectDryRunStrict) {
        strictDryRunExecuted = true;
        const flowFile = path.join(tmpRoot, `${fixture.id}.flow.json`);
        const cliArgs = [CLI_DIST, 'test', flowFile, '--dry-run', '--strict'];
        let dryRunDef = def;
        if (fixture.dryRunPinData) {
          const triggerPin =
            fixture.dryRunInput !== undefined && def?.trigger?.id
              ? { [def.trigger.id]: fixture.dryRunInput }
              : {};
          dryRunDef = {
            ...def,
            pinData: { ...(def.pinData ?? {}), ...triggerPin, ...fixture.dryRunPinData },
          };
        } else if (fixture.dryRunInput !== undefined) {
          cliArgs.push('--input', JSON.stringify(fixture.dryRunInput));
        }
        writeFileSync(flowFile, JSON.stringify(dryRunDef, null, 2), 'utf8');
        try {
          const stdout = execFileSync(process.execPath, cliArgs, {
            cwd: ROOT,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          const dryRun = JSON.parse(stdout);
          const strictOk =
            dryRun.ok === true &&
            dryRun.dryRun === true &&
            dryRun.executedExternalWrites === 0 &&
            dryRun.simulatedDecisionPathVerified === true &&
            dryRun.liveProviderVerified === false;
          if (!strictOk) {
            errors.push(
              `Strict dry-run failed assertions: ${JSON.stringify({
                ok: dryRun.ok,
                dryRun: dryRun.dryRun,
                executedExternalWrites: dryRun.executedExternalWrites,
                simulatedDecisionPathVerified: dryRun.simulatedDecisionPathVerified,
                liveProviderVerified: dryRun.liveProviderVerified,
              })}`,
            );
            dryRunStatus = 'FAIL';
            dryRunOutcome = 'failed';
          } else {
            strictDryRunPassed = true;
            dryRunStatus = 'PASS (0 writes)';
            dryRunOutcome = 'passed_zero_writes';
          }
        } catch (err) {
          const stderr = err && typeof err === 'object' && 'stderr' in err ? String(err.stderr) : '';
          const stdout = err && typeof err === 'object' && 'stdout' in err ? String(err.stdout) : '';
          errors.push(`CLI --strict dry-run exited non-zero: ${(stderr || stdout || String(err)).trim().slice(0, 400)}`);
          dryRunStatus = 'FAIL';
          dryRunOutcome = 'failed';
        }
      }

      const passed = errors.length === 0;
      const totalSecretFindings = rawSecrets.length + defSecrets.length;
      results.push({
        id: fixture.id,
        source: fixture.source,
        file: fixture.file,
        expectDryRunStrict: Boolean(fixture.expectDryRunStrict),
        migrationStatus: report.migrationStatus ?? 'unknown',
        blockers: blockers.length,
        postWaitRefresh: postWaitRefreshVerified,
        postWaitRefreshVerified,
        losslessIdsVerified,
        explicitForEachVerified,
        codeNodeVerified,
        wasmValidated: wasmValid === true,
        secrets: totalSecretFindings,
        secretsClean: totalSecretFindings === 0,
        strictDryRunExecuted,
        strictDryRunPassed,
        dryRun: dryRunStatus,
        dryRunOutcome: passed ? dryRunOutcome : 'failed',
        passed,
        errors,
      });
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }

  const passedCount = results.filter((r) => r.passed).length;
  const strictDryRunExpected = results.filter((r) => r.expectDryRunStrict).length;
  const strictDryRunPassed = results.filter(
    (r) => r.expectDryRunStrict && r.passed && r.dryRunOutcome === 'passed_zero_writes',
  ).length;
  const expectedActivationBlockers = results.filter((r) => !r.expectDryRunStrict).length;
  const expectedActivationBlockersPassed = results.filter(
    (r) => !r.expectDryRunStrict && r.passed && r.dryRunOutcome === 'expected_activation_blocker',
  ).length;

  return {
    schema: 'archway.flows.migration-corpus-report.v1',
    generatedAt: new Date().toISOString(),
    commitSha: resolvedCommitSha,
    commitSource,
    manifestSha256,
    wasmRequired: effectiveRequireWasm,
    wasmVerified: wasmMod !== null,
    totalFixtures: results.length,
    total: results.length,
    passed: passedCount,
    failed: results.length - passedCount,
    strictDryRunExpected,
    strictDryRunPassed,
    expectedActivationBlockers,
    expectedActivationBlockersPassed,
    results,
  };
}

function parseCliArgs(argv) {
  let jsonOutput = false;
  let jsonOutPath = null;
  let commitSha;
  let allowCommitOverride = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      jsonOutput = true;
    } else if (arg === '--json-out') {
      jsonOutPath = argv[++i];
      if (!jsonOutPath) {
        throw new Error('--json-out requires an output file path');
      }
    } else if (arg === '--commit') {
      commitSha = argv[++i];
      if (!commitSha) {
        throw new Error('--commit requires a 40-character hexadecimal git commit SHA');
      }
    } else if (arg === '--allow-commit-override') {
      allowCommitOverride = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { jsonOutput, jsonOutPath, commitSha, allowCommitOverride };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { jsonOutput, jsonOutPath, commitSha, allowCommitOverride } = parseCliArgs(process.argv.slice(2));
  const report = await verifyMigrationCorpus({
    commitSha,
    allowCommitOverride,
    requireCommitSha: Boolean(jsonOutPath),
  });
  if (jsonOutPath) {
    if (typeof report.commitSha !== 'string' || !COMMIT_SHA_RE.test(report.commitSha)) {
      throw new Error('Refusing to write --json-out without a valid 40-character hex commitSha.');
    }
    const resolvedOut = path.resolve(jsonOutPath);
    mkdirSync(path.dirname(resolvedOut), { recursive: true });
    writeFileSync(resolvedOut, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `Archway Flows Migration Corpus Verification (commit=${(report.commitSha ?? 'uncommitted').slice(0, 12)}, WASM=${report.wasmVerified ? 'enabled' : 'skipped'})`,
    );
    console.log('');
    const header = [
      'Fixture ID'.padEnd(44),
      'Source'.padEnd(13),
      'Status'.padEnd(10),
      'Blockers'.padEnd(9),
      'Dry-Run'.padEnd(25),
      'Result',
    ].join(' ');
    console.log(header);
    console.log('-'.repeat(header.length));
    for (const row of report.results) {
      console.log(
        [
          row.id.padEnd(44),
          row.source.padEnd(13),
          String(row.migrationStatus).padEnd(10),
          String(row.blockers).padEnd(9),
          String(row.dryRun).padEnd(25),
          row.passed ? 'PASS' : 'FAIL',
        ].join(' '),
      );
      for (const err of row.errors) {
        console.error(`  FAIL [${row.id}]: ${err}`);
      }
    }
    console.log('');
    console.log(
      `CORPUS_PASS=${report.passed}/${report.totalFixtures} STRICT_DRY_RUN=${report.strictDryRunPassed}/${report.strictDryRunExpected} EXPECTED_BLOCKERS=${report.expectedActivationBlockersPassed}/${report.expectedActivationBlockers}`,
    );
  }
  if (report.failed > 0) {
    process.exit(1);
  }
}
