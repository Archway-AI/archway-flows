#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT_PATH = path.join(ROOT, 'docs', 'COMPATIBILITY-MATRIX.md');
const EXTENSIONS_DIST = path.join(ROOT, 'packages', 'extensions', 'dist', 'index.js');
const COMMERCE_MCP_DIST = path.join(ROOT, 'packages', 'commerce-mcp', 'dist', 'index.js');
const CORPUS_MANIFEST_PATH = path.join(ROOT, 'examples', 'migration-corpus', 'manifest.json');

function formatAnnotations(annotations) {
  const flags = [];
  if (annotations.readOnlyHint) flags.push('readOnly');
  if (annotations.idempotentHint) flags.push('idempotent');
  if (annotations.destructiveHint) flags.push('destructive');
  return flags.length > 0 ? flags.join(', ') : 'none';
}

function escapeCell(value) {
  return String(value).replace(/\|/g, '\\|');
}

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const VALID_COMMIT_SOURCES = new Set(['git_head', 'explicit_override']);
const VALID_DRY_RUN_OUTCOMES = new Set([
  'passed_zero_writes',
  'expected_activation_blocker',
  'failed',
]);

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

export function computeManifestSha256FromBytes(rawBytes) {
  return createHash('sha256').update(rawBytes).digest('hex');
}

const DEFAULT_MANIFEST_SHA256 = existsSync(CORPUS_MANIFEST_PATH)
  ? computeManifestSha256FromBytes(readFileSync(CORPUS_MANIFEST_PATH))
  : null;

export function validateMeasuredCorpusReport(
  report,
  corpusFixtures,
  sourceLabel = 'corpus report',
  options = {},
) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new Error(`Invalid corpus verification report at ${sourceLabel}: expected JSON object.`);
  }
  if (report.schema !== 'archway.flows.migration-corpus-report.v1') {
    throw new Error(
      `Invalid corpus verification report schema at ${sourceLabel}: expected "archway.flows.migration-corpus-report.v1", got "${String(report.schema)}".`,
    );
  }
  if (typeof report.commitSha !== 'string' || !COMMIT_SHA_RE.test(report.commitSha)) {
    throw new Error(
      `Invalid commitSha in ${sourceLabel}: expected 40-character lowercase hex SHA, got "${String(report.commitSha)}".`,
    );
  }
  if (typeof report.commitSource !== 'string' || !VALID_COMMIT_SOURCES.has(report.commitSource)) {
    throw new Error(
      `Invalid commitSource in ${sourceLabel}: expected "git_head" or "explicit_override", got "${String(report.commitSource)}".`,
    );
  }

  const hasExpectedCommit = options.expectedCommit !== undefined && options.expectedCommit !== null;
  if (hasExpectedCommit) {
    const normalizedExpectedCommit = String(options.expectedCommit).trim().toLowerCase();
    if (!COMMIT_SHA_RE.test(normalizedExpectedCommit)) {
      throw new Error(
        `Invalid --expected-commit SHA "${options.expectedCommit}": expected a 40-character hexadecimal git commit SHA.`,
      );
    }
    if (report.commitSha !== normalizedExpectedCommit) {
      throw new Error(
        `Commit SHA mismatch in ${sourceLabel}: report commitSha "${report.commitSha}" does not match --expected-commit "${normalizedExpectedCommit}".`,
      );
    }
  } else {
    if (report.commitSource !== 'git_head') {
      throw new Error(
        `Unbound commitSource "${report.commitSource}" in ${sourceLabel}: pass --expected-commit <sha> to accept a non-git_head corpus report.`,
      );
    }
    const gitHeadSha =
      options.gitHeadSha !== undefined
        ? options.gitHeadSha
        : resolveGitHeadSha(options.root ?? ROOT);
    if (gitHeadSha === null) {
      throw new Error(
        `--expected-commit <sha> is required to validate a measured corpus report when Git HEAD is unavailable (${sourceLabel}).`,
      );
    }
    if (report.commitSha !== gitHeadSha) {
      throw new Error(
        `Commit SHA mismatch in ${sourceLabel}: report commitSha "${report.commitSha}" does not match Git HEAD "${gitHeadSha}".`,
      );
    }
  }

  if (typeof report.manifestSha256 !== 'string' || !SHA256_HEX_RE.test(report.manifestSha256)) {
    throw new Error(
      `Invalid manifestSha256 in ${sourceLabel}: expected 64-character lowercase hex SHA-256, got "${String(report.manifestSha256)}".`,
    );
  }
  const expectedManifestSha256 =
    options.manifestSha256 !== undefined
      ? options.manifestSha256
      : DEFAULT_MANIFEST_SHA256;
  if (expectedManifestSha256 !== null && report.manifestSha256 !== expectedManifestSha256) {
    throw new Error(
      `Manifest SHA-256 mismatch in ${sourceLabel}: report manifestSha256 "${report.manifestSha256}" does not match current manifest "${expectedManifestSha256}".`,
    );
  }

  if (report.wasmRequired !== true) {
    throw new Error(`Invalid wasmRequired flag in ${sourceLabel}: expected true.`);
  }
  if (report.wasmVerified !== true) {
    throw new Error(`Invalid wasmVerified flag in ${sourceLabel}: expected true.`);
  }
  if (!Array.isArray(report.results)) {
    throw new Error(`Invalid results array in ${sourceLabel}.`);
  }

  const manifestById = new Map(corpusFixtures.map((fixture) => [fixture.id, fixture]));
  const byId = new Map();

  for (const row of report.results) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error(`Invalid fixture result entry in ${sourceLabel}: expected object.`);
    }
    if (typeof row.id !== 'string' || !row.id.trim()) {
      throw new Error(`Invalid fixture result ID in ${sourceLabel}.`);
    }
    if (byId.has(row.id)) {
      throw new Error(`Duplicate fixture ID "${row.id}" in ${sourceLabel}.`);
    }
    const manifestFixture = manifestById.get(row.id);
    if (!manifestFixture) {
      throw new Error(`Unknown fixture ID "${row.id}" in ${sourceLabel} (not declared in manifest).`);
    }
    if (typeof row.source !== 'string' || !row.source.trim()) {
      throw new Error(`Fixture "${row.id}" in ${sourceLabel} is missing source.`);
    }
    if (row.source !== manifestFixture.source) {
      throw new Error(
        `Fixture "${row.id}" in ${sourceLabel} has source="${row.source}", expected "${manifestFixture.source}" from manifest.`,
      );
    }
    if (typeof row.file !== 'string' || !row.file.trim()) {
      throw new Error(`Fixture "${row.id}" in ${sourceLabel} is missing file.`);
    }
    if (row.file !== manifestFixture.file) {
      throw new Error(
        `Fixture "${row.id}" in ${sourceLabel} has file="${row.file}", expected "${manifestFixture.file}" from manifest.`,
      );
    }
    if (typeof row.postWaitRefreshVerified !== 'boolean') {
      throw new Error(`Fixture "${row.id}" in ${sourceLabel} has non-boolean postWaitRefreshVerified value.`);
    }
    if (row.postWaitRefresh !== undefined) {
      if (typeof row.postWaitRefresh !== 'boolean') {
        throw new Error(`Fixture "${row.id}" in ${sourceLabel} has non-boolean postWaitRefresh value.`);
      }
      if (row.postWaitRefresh !== row.postWaitRefreshVerified) {
        throw new Error(
          `Fixture "${row.id}" in ${sourceLabel} has inconsistent postWaitRefresh=${row.postWaitRefresh} and postWaitRefreshVerified=${row.postWaitRefreshVerified}.`,
        );
      }
    }
    if (typeof row.losslessIdsVerified !== 'boolean') {
      throw new Error(`Fixture "${row.id}" in ${sourceLabel} has non-boolean losslessIdsVerified value.`);
    }
    if (typeof row.explicitForEachVerified !== 'boolean') {
      throw new Error(`Fixture "${row.id}" in ${sourceLabel} has non-boolean explicitForEachVerified value.`);
    }
    if (row.codeNodeVerified !== undefined && typeof row.codeNodeVerified !== 'boolean') {
      throw new Error(`Fixture "${row.id}" in ${sourceLabel} has non-boolean codeNodeVerified value.`);
    }
    if (typeof row.passed !== 'boolean') {
      throw new Error(`Fixture "${row.id}" in ${sourceLabel} has non-boolean passed value.`);
    }
    if (typeof row.expectDryRunStrict !== 'boolean') {
      throw new Error(`Fixture "${row.id}" in ${sourceLabel} has non-boolean expectDryRunStrict value.`);
    }
    if (!Array.isArray(row.errors)) {
      throw new Error(`Fixture "${row.id}" in ${sourceLabel} is missing errors array.`);
    }
    if (!VALID_DRY_RUN_OUTCOMES.has(row.dryRunOutcome)) {
      throw new Error(
        `Fixture "${row.id}" in ${sourceLabel} has invalid dryRunOutcome "${String(row.dryRunOutcome)}".`,
      );
    }
    if (typeof row.migrationStatus !== 'string' || !row.migrationStatus.trim()) {
      throw new Error(`Fixture "${row.id}" in ${sourceLabel} is missing migrationStatus.`);
    }
    if (!Number.isInteger(row.blockers) || row.blockers < 0) {
      throw new Error(`Fixture "${row.id}" in ${sourceLabel} has invalid blockers count "${String(row.blockers)}".`);
    }
    if (typeof row.wasmValidated !== 'boolean') {
      throw new Error(`Fixture "${row.id}" in ${sourceLabel} has non-boolean wasmValidated value.`);
    }
    if (typeof row.secretsClean !== 'boolean') {
      throw new Error(`Fixture "${row.id}" in ${sourceLabel} has non-boolean secretsClean value.`);
    }
    if (row.secrets !== undefined) {
      if (!Number.isInteger(row.secrets) || row.secrets < 0) {
        throw new Error(`Fixture "${row.id}" in ${sourceLabel} has invalid secrets count "${String(row.secrets)}".`);
      }
      if ((row.secrets === 0) !== row.secretsClean) {
        throw new Error(
          `Fixture "${row.id}" in ${sourceLabel} has inconsistent secrets=${row.secrets} and secretsClean=${row.secretsClean}.`,
        );
      }
    }
    if (typeof row.strictDryRunExecuted !== 'boolean') {
      throw new Error(`Fixture "${row.id}" in ${sourceLabel} has non-boolean strictDryRunExecuted value.`);
    }
    if (typeof row.strictDryRunPassed !== 'boolean') {
      throw new Error(`Fixture "${row.id}" in ${sourceLabel} has non-boolean strictDryRunPassed value.`);
    }
    if (row.strictDryRunPassed && !row.strictDryRunExecuted) {
      throw new Error(
        `Fixture "${row.id}" in ${sourceLabel} claims strictDryRunPassed=true with strictDryRunExecuted=false.`,
      );
    }

    const manifestExpectStrict = Boolean(manifestFixture.expectDryRunStrict);
    if (row.expectDryRunStrict !== manifestExpectStrict) {
      throw new Error(
        `Fixture "${row.id}" in ${sourceLabel} has expectDryRunStrict=${row.expectDryRunStrict}, expected ${manifestExpectStrict} from manifest.`,
      );
    }
    if (row.passed) {
      if (row.errors.length > 0) {
        throw new Error(
          `Fixture "${row.id}" in ${sourceLabel} is marked passed=true but contains ${row.errors.length} error(s).`,
        );
      }
      if (row.wasmValidated !== true) {
        throw new Error(
          `Fixture "${row.id}" in ${sourceLabel} is marked passed=true but wasmValidated=${row.wasmValidated}.`,
        );
      }
      if (row.secretsClean !== true) {
        throw new Error(
          `Fixture "${row.id}" in ${sourceLabel} is marked passed=true but secretsClean=${row.secretsClean}.`,
        );
      }
      if (row.migrationStatus !== manifestFixture.expectedMigrationStatus) {
        throw new Error(
          `Fixture "${row.id}" in ${sourceLabel} has migrationStatus="${row.migrationStatus}", expected "${manifestFixture.expectedMigrationStatus}" from manifest.`,
        );
      }
      if (row.blockers !== manifestFixture.expectedBlockerCount) {
        throw new Error(
          `Fixture "${row.id}" in ${sourceLabel} has blockers=${row.blockers}, expected ${manifestFixture.expectedBlockerCount} from manifest.`,
        );
      }
      if (manifestFixture.expectPostWaitRefresh === true && row.postWaitRefreshVerified !== true) {
        throw new Error(
          `Fixture "${row.id}" in ${sourceLabel} requires post-wait refresh verification (expectPostWaitRefresh=true), got postWaitRefreshVerified=${row.postWaitRefreshVerified}.`,
        );
      }
      const requiresLosslessIds =
        manifestFixture.expectLosslessIds === true ||
        manifestFixture.expectUnsafe64BitIds === true ||
        (typeof manifestFixture.expectLossless64BitId === 'string' &&
          manifestFixture.expectLossless64BitId.trim().length > 0);
      if (requiresLosslessIds && row.losslessIdsVerified !== true) {
        throw new Error(
          `Fixture "${row.id}" in ${sourceLabel} requires lossless 64-bit ID verification, got losslessIdsVerified=${row.losslessIdsVerified}.`,
        );
      }
      const requiresExplicitForEach =
        manifestFixture.expectForEach === true || manifestFixture.expectExplicitForEach === true;
      if (requiresExplicitForEach && row.explicitForEachVerified !== true) {
        throw new Error(
          `Fixture "${row.id}" in ${sourceLabel} requires explicit for_each verification, got explicitForEachVerified=${row.explicitForEachVerified}.`,
        );
      }
      if (manifestFixture.expectCodeNode === true && row.codeNodeVerified !== true) {
        throw new Error(
          `Fixture "${row.id}" in ${sourceLabel} requires JS code node verification (expectCodeNode=true), got codeNodeVerified=${String(row.codeNodeVerified)}.`,
        );
      }
      if (manifestExpectStrict) {
        if (row.dryRunOutcome !== 'passed_zero_writes') {
          throw new Error(
            `Fixture "${row.id}" in ${sourceLabel} has dryRunOutcome="${row.dryRunOutcome}", expected "passed_zero_writes" for manifest expectation expectDryRunStrict=true.`,
          );
        }
        if (row.blockers !== 0) {
          throw new Error(
            `Strict fixture "${row.id}" in ${sourceLabel} must have blockers=0, got ${row.blockers}.`,
          );
        }
        if (row.strictDryRunExecuted !== true || row.strictDryRunPassed !== true) {
          throw new Error(
            `Strict fixture "${row.id}" in ${sourceLabel} must have strictDryRunExecuted=true and strictDryRunPassed=true, got executed=${row.strictDryRunExecuted}, passed=${row.strictDryRunPassed}.`,
          );
        }
      } else {
        if (row.dryRunOutcome !== 'expected_activation_blocker') {
          throw new Error(
            `Fixture "${row.id}" in ${sourceLabel} has dryRunOutcome="${row.dryRunOutcome}", expected "expected_activation_blocker" for manifest expectation expectDryRunStrict=false.`,
          );
        }
        if (row.blockers < 1) {
          throw new Error(
            `Blocker fixture "${row.id}" in ${sourceLabel} must have blockers>=1, got ${row.blockers}.`,
          );
        }
        if (row.strictDryRunExecuted !== false || row.strictDryRunPassed !== false) {
          throw new Error(
            `Blocker fixture "${row.id}" in ${sourceLabel} must have strictDryRunExecuted=false and strictDryRunPassed=false, got executed=${row.strictDryRunExecuted}, passed=${row.strictDryRunPassed}.`,
          );
        }
      }
    } else if (row.dryRunOutcome !== 'failed') {
      throw new Error(
        `Fixture "${row.id}" in ${sourceLabel} is marked passed=false but has dryRunOutcome="${row.dryRunOutcome}" instead of "failed".`,
      );
    }

    byId.set(row.id, row);
  }

  for (const fixture of corpusFixtures) {
    if (!byId.has(fixture.id)) {
      throw new Error(`Corpus report at ${sourceLabel} is missing manifest fixture "${fixture.id}".`);
    }
  }

  const validatedRows = [...byId.values()];
  const expectedAggregates = {
    totalFixtures: corpusFixtures.length,
    passed: validatedRows.filter((r) => r.passed).length,
    failed: validatedRows.filter((r) => !r.passed).length,
    strictDryRunExpected: validatedRows.filter((r) => r.expectDryRunStrict).length,
    strictDryRunPassed: validatedRows.filter(
      (r) => r.expectDryRunStrict && r.passed && r.dryRunOutcome === 'passed_zero_writes',
    ).length,
    expectedActivationBlockers: validatedRows.filter((r) => !r.expectDryRunStrict).length,
    expectedActivationBlockersPassed: validatedRows.filter(
      (r) => !r.expectDryRunStrict && r.passed && r.dryRunOutcome === 'expected_activation_blocker',
    ).length,
  };

  for (const [field, expectedValue] of Object.entries(expectedAggregates)) {
    if (!Number.isInteger(report[field]) || report[field] !== expectedValue) {
      throw new Error(
        `Corpus report aggregate mismatch in ${sourceLabel} for "${field}": reported ${String(report[field])}, recomputed ${expectedValue}.`,
      );
    }
  }
  if (report.total !== undefined && (!Number.isInteger(report.total) || report.total !== expectedAggregates.totalFixtures)) {
    throw new Error(
      `Corpus report aggregate mismatch in ${sourceLabel} for "total": reported ${String(report.total)}, recomputed ${expectedAggregates.totalFixtures}.`,
    );
  }

  return { report, byId };
}

function loadMeasuredCorpusReport(reportPath, corpusFixtures, options = {}) {
  const resolved = path.resolve(reportPath);
  if (!existsSync(resolved)) {
    throw new Error(`Corpus report not found: ${resolved}`);
  }
  const report = JSON.parse(readFileSync(resolved, 'utf8'));
  return validateMeasuredCorpusReport(report, corpusFixtures, resolved, options);
}

export async function generateCompatibilityMatrix({ corpusReportPath, expectedCommit } = {}) {
  if (!existsSync(EXTENSIONS_DIST) || !existsSync(COMMERCE_MCP_DIST)) {
    throw new Error(
      'Built artifacts missing. Run: pnpm --filter @archwayai/flows-extensions --filter @archwayai/flows-commerce-mcp build',
    );
  }

  const [
    { TOP25_CONNECTOR_PACK },
    {
      BUILTIN_COMMERCE_PROVIDERS,
      LIVE_SANDBOX_VERIFICATION_STATUS,
      WORKFLOW_TESTED_TOOLS,
      WORKFLOW_TESTED_WORKFLOWS,
      buildCommerceToolRegistry,
    },
  ] = await Promise.all([
    import(pathToFileURL(EXTENSIONS_DIST).href),
    import(pathToFileURL(COMMERCE_MCP_DIST).href),
  ]);

  const builtinProviderSet = new Set(BUILTIN_COMMERCE_PROVIDERS);
  const registry = buildCommerceToolRegistry({
    host: '127.0.0.1',
    port: 0,
    bearerToken: 'matrix-introspection-placeholder',
    mode: 'live',
    demoMode: false,
    timeoutMs: 10_000,
    maxResponseBytes: 1_048_576,
    maxRequestBytes: 1_048_576,
    providers: {},
    openApiPacks: [],
    openApiAuth: {},
    credentials: [],
  });

  if (!Array.isArray(WORKFLOW_TESTED_WORKFLOWS) || WORKFLOW_TESTED_WORKFLOWS.length !== 10) {
    throw new Error(
      `Expected 10 workflows in WORKFLOW_TESTED_WORKFLOWS, found ${Array.isArray(WORKFLOW_TESTED_WORKFLOWS) ? WORKFLOW_TESTED_WORKFLOWS.length : 'invalid'}`,
    );
  }
  const workflowTestedToolSet = new Set(WORKFLOW_TESTED_TOOLS);
  for (const toolName of workflowTestedToolSet) {
    if (!registry.tools.has(toolName)) {
      throw new Error(`WORKFLOW_TESTED_TOOLS lists "${toolName}" which is not registered in commerce-mcp`);
    }
  }

  const toolToProvider = new Map();
  const builtinConnectors = [];
  const catalogedOnlyConnectors = [];

  let totalCatalogTools = 0;
  let totalExecutableTools = 0;
  let totalWorkflowTestedTools = 0;
  let totalContractTestedTools = 0;
  let totalCatalogedOnlyTools = 0;

  for (const connector of TOP25_CONNECTOR_PACK) {
    const isBuiltin = builtinProviderSet.has(connector.slug);
    const enrichedTools = [];
    let workflowTestedCount = 0;
    let contractTestedCount = 0;

    for (const tool of connector.tools) {
      totalCatalogTools += 1;
      toolToProvider.set(tool.name, connector.name);

      let status;
      let runtimePath;
      if (!isBuiltin) {
        status = 'Cataloged';
        runtimePath = 'Descriptor-only catalog pin (OpenAPI pack / Archway Connect)';
        totalCatalogedOnlyTools += 1;
      } else {
        if (!registry.tools.has(tool.name)) {
          throw new Error(`Built-in connector "${connector.slug}" tool "${tool.name}" is missing from commerce-mcp registry`);
        }
        totalExecutableTools += 1;
        if (workflowTestedToolSet.has(tool.name)) {
          status = 'Workflow tested';
          runtimePath = '`@archwayai/flows-commerce-mcp` executable handler + 10-workflow E2E (controlled HTTP/GraphQL mocks)';
          workflowTestedCount += 1;
          totalWorkflowTestedTools += 1;
        } else {
          status = 'Contract tested';
          runtimePath = '`@archwayai/flows-commerce-mcp` executable handler + schema-hash & provider contract tests (controlled HTTP/GraphQL mocks)';
          contractTestedCount += 1;
          totalContractTestedTools += 1;
        }
      }

      enrichedTools.push({
        connectorSlug: connector.slug,
        connectorName: connector.name,
        tool,
        status,
        runtimePath,
      });
    }

    const entry = {
      connector,
      isBuiltin,
      tools: enrichedTools,
      workflowTestedCount,
      contractTestedCount,
    };
    if (isBuiltin) builtinConnectors.push(entry);
    else catalogedOnlyConnectors.push(entry);
  }

  const shopifyEntry = builtinConnectors.find(c => c.connector.slug === 'shopify');
  const shopifyToolCount = shopifyEntry ? shopifyEntry.tools.length : 0;
  const workflowTestedProviderCount = builtinConnectors.filter(c => c.workflowTestedCount > 0).length;

  let corpusFixtures = [];
  if (existsSync(CORPUS_MANIFEST_PATH)) {
    const corpusManifest = JSON.parse(readFileSync(CORPUS_MANIFEST_PATH, 'utf8'));
    if (Array.isArray(corpusManifest.fixtures)) {
      corpusFixtures = corpusManifest.fixtures;
    }
  }
  const corpusShopifyCount = corpusFixtures.filter(f => f.source === 'shopify-flow').length;
  const corpusN8nCount = corpusFixtures.filter(f => f.source === 'n8n').length;
  const corpusStrictDryRunCount = corpusFixtures.filter(f => Boolean(f.expectDryRunStrict)).length;
  const corpusBlockerCount = corpusFixtures.filter(f => !f.expectDryRunStrict).length;

  const liveManifestSha256 = existsSync(CORPUS_MANIFEST_PATH)
    ? computeManifestSha256FromBytes(readFileSync(CORPUS_MANIFEST_PATH))
    : null;
  const measuredCorpus = corpusReportPath
    ? loadMeasuredCorpusReport(corpusReportPath, corpusFixtures, {
        ...(expectedCommit !== undefined ? { expectedCommit } : {}),
        manifestSha256: liveManifestSha256,
      })
    : null;
  const measuredShortSha = measuredCorpus ? measuredCorpus.report.commitSha.slice(0, 12) : null;

  const corpusSummaryRow = measuredCorpus
    ? `| Public migration compatibility corpus (measured) | ${measuredCorpus.report.passed}/${measuredCorpus.report.totalFixtures} passed on commit \`${measuredShortSha}\` (${corpusShopifyCount} Shopify \`.flow\`, ${corpusN8nCount} n8n \`.json\`: ${measuredCorpus.report.strictDryRunPassed} strict dry-run passed, ${measuredCorpus.report.expectedActivationBlockersPassed} expected activation blockers passed; WASM=${measuredCorpus.report.wasmVerified ? 'verified' : 'skipped'}) |`
    : `| Public migration compatibility corpus (manifest) | ${corpusFixtures.length} importer corpus cases (${corpusShopifyCount} Shopify \`.flow\`, ${corpusN8nCount} n8n \`.json\`: ${corpusStrictDryRunCount} strict dry-run expected, ${corpusBlockerCount} expected activation blockers; enforced in CI via \`FLOWS_REQUIRE_WASM=1 node scripts/verify-migration-corpus.mjs\`) |`;

  const lines = [
    '<!-- Generated by scripts/generate-compatibility-matrix.mjs. Do not edit manually. -->',
    '<!-- Regenerate: node scripts/generate-compatibility-matrix.mjs | Drift check: node scripts/generate-compatibility-matrix.mjs --check -->',
    '',
    '# Archway Flows Connector & Tool Compatibility Matrix',
    '',
    'This matrix is generated directly from structured exports in `@archwayai/flows-extensions` (`TOP25_CONNECTOR_PACK`) and `@archwayai/flows-commerce-mcp` (`buildCommerceToolRegistry`, `WORKFLOW_TESTED_WORKFLOWS`, `WORKFLOW_TESTED_TOOLS`). Run `node scripts/generate-compatibility-matrix.mjs --check` to verify it has not drifted from code.',
    '',
    '## Live Sandbox Verification Status',
    '',
    `- **Shopify Partners dev-store / live provider sandboxes:** ${LIVE_SANDBOX_VERIFICATION_STATUS}.`,
    '- Every `Workflow tested` and `Contract tested` entry below is enforced in CI against real loopback HTTP/GraphQL mock servers and strict `connect-tool-digest/v1` schema-hash parity — never via regex guessing over test source.',
    '',
    '## Summary',
    '',
    '| Metric | Value |',
    '| --- | --- |',
    `| Curated catalog connectors (\`TOP25_CONNECTOR_PACK\`) | ${TOP25_CONNECTOR_PACK.length} |`,
    `| Built-in executable providers (\`@archwayai/flows-commerce-mcp\`) | ${builtinConnectors.length} |`,
    `| Built-in executable tools (\`@archwayai/flows-commerce-mcp\`) | ${totalExecutableTools} |`,
    `| Shopify Admin \`2026-10\` built-in tools | ${shopifyToolCount} |`,
    `| Providers covered by 10-merchant-workflow E2E suite | ${workflowTestedProviderCount} |`,
    `| Tools classified \`Workflow tested\` | ${totalWorkflowTestedTools} |`,
    `| Tools classified \`Contract tested\` | ${totalContractTestedTools} |`,
    `| Catalog-only providers (OpenAPI pack / Archway Connect) | ${catalogedOnlyConnectors.length} |`,
    `| Tools classified \`Cataloged\` | ${totalCatalogedOnlyTools} |`,
    `| Total curated catalog tools | ${totalCatalogTools} |`,
    corpusSummaryRow,
    `| Live Shopify Partners dev-store verification | ${LIVE_SANDBOX_VERIFICATION_STATUS} |`,
    '',
    '## Status Legend',
    '',
    '| Status | Meaning |',
    '| --- | --- |',
    '| **Workflow tested** | Built-in executable handler in `@archwayai/flows-commerce-mcp`, explicitly listed in `WORKFLOW_TESTED_TOOLS` and runtime-verified in `packages/commerce-mcp/test/ten-merchant-workflows-e2e.test.ts` across positive, negative, duplicate/idempotency, unavailable-provider fail-closed, and safe-recovery paths against controlled HTTP/GraphQL mocks. |',
    '| **Contract tested** | Built-in executable handler in `@archwayai/flows-commerce-mcp` with `connect-tool-digest/v1` schema-hash parity against `TOP25_CONNECTOR_PACK` and provider contract tests (`packages/commerce-mcp/test/commerce-mcp.test.ts`, `packages/commerce-mcp/test/connectors-and-vault.test.ts`) against controlled HTTP/GraphQL mocks. |',
    '| **Cataloged** | Descriptor-only schema pin (`connect-tool-digest/v1`) in `@archwayai/flows-extensions` (`TOP25_CONNECTOR_PACK`); no built-in handler in `@archwayai/flows-commerce-mcp`. Requires an OpenAPI connector pack (`COMMERCE_MCP_OPENAPI_PACKS`) or full Archway Connect. |',
    '',
    '## 10-Merchant-Workflow E2E Coverage (Controlled HTTP/GraphQL Mocks)',
    '',
    'Every workflow below runs in strict `live` mode (`COMMERCE_MCP_MODE=live`, zero demo fallback) against controlled loopback HTTP/GraphQL mock upstream servers in [`packages/commerce-mcp/test/ten-merchant-workflows-e2e.test.ts`](../packages/commerce-mcp/test/ten-merchant-workflows-e2e.test.ts), including workflow-driven execution of all 10 real [`examples/standalone/*.flow.json`](../examples/standalone/README.md) definitions (unpinned, evaluated with real `@archwayai/flows-config` kernel expressions/filters and verified against live `tools/list` digests). The test suite asserts at runtime that the tools actually invoked in each workflow match `WORKFLOW_TESTED_WORKFLOWS` and `WORKFLOW_TESTED_TOOLS` exactly.',
    '',
    '| # | Merchant Workflow | Providers | Workflow-Tested Tools | Scenarios Verified |',
    '| ---: | --- | --- | --- | --- |',
  ];

  for (const wf of WORKFLOW_TESTED_WORKFLOWS) {
    const sortedTools = [...wf.tools].sort();
    const providerNames = [...new Set(sortedTools.map(t => toolToProvider.get(t) ?? 'Unknown'))].sort();
    const toolList = sortedTools.map(t => `\`${t}\``).join(', ');
    lines.push(
      `| ${wf.number} | ${escapeCell(wf.title)} | ${escapeCell(providerNames.join(', '))} | ${toolList} | Positive, Negative, Duplicate/Idempotency, Unavailable (503 & Unconfigured), Safe Recovery |`,
    );
  }

  lines.push(
    '',
    '## Idempotency & Retry Guarantees',
    '',
    'Operation-level deduplication and retry semantics span three distinct layers across `@archwayai/flows-commerce-mcp` and `crates/flows-worker`:',
    '',
    '| Layer | Guarantee | Operations | Operational Notes |',
    '| --- | --- | --- | --- |',
    '| **Provider-native idempotency** | Upstream API enforces set semantics, unique event/external IDs, or forwarded `Idempotency-Key` headers. | Shopify tags (`shopify_add_*_tag*`, `shopify_remove_*_tags`), notes (`shopify_update_order_note`), metafields (`shopify_set_metafield`), archive/publish/hide/release-hold; Stripe `stripe_create_refund` (`Idempotency-Key`); Resend `resend_send_email` (`Idempotency-Key`); Klaviyo `klaviyo_track_event` (`unique_id`), `klaviyo_add_profile_to_list`; HubSpot `hubspot_upsert_deal` (`archway_external_id`), `hubspot_associate_records` (`PUT`); Zendesk tag `PUT` tools; Recharge `recharge_skip_charge`; OpenAPI `non_idempotent` actions (`Idempotency-Key`). | Survives sidecar restarts and multi-replica deployments. |',
    '| **In-process coalescing + bounded TTL cache** | Concurrent identical `Idempotency-Key` requests coalesce via `inFlightByKey` into **one** upstream HTTP call; completed responses cache for 1 hour (up to 2,000 entries per handler instance), and failed in-flight entries evict in `finally` so retries proceed cleanly. | `slack_post_message` (in-flight coalescing + 1h TTL cache keyed by `orgId + profileSlug + idempotencyKey`); `hubspot_log_note` (1h TTL cache keyed by `orgId + profileSlug + external_id`). | Process-local memory only; does not persist across sidecar restarts or multiple unsharded replicas. |',
    '| **Temporal single-attempt policy (`max_attempts = 1`)** | `crates/flows-worker` enforces `RetryPolicy::maximum_attempts(1)` on every `non_idempotent` step, warrant-governed `connect_tool`, and `agent` with `allowGovernedWrites: true`. Read-only (`sideEffects: "none"`) and naturally idempotent (`sideEffects: "idempotent"`) actions default to 3 attempts with exponential backoff. | All `non_idempotent` actions (`shopify_capture_payment`, `shopify_hold_fulfillment_order`, `shopify_cancel_order`, `shopify_create_draft_order`, `shopify_send_order_invoice`, `shopify_add_order_line_item`, `shopify_graphql_request`, `gorgias_create_ticket`, `gorgias_add_internal_note`, `zendesk_create_ticket`, `google_sheets_append_row`, `loop_returns_approve_return`, `slack_post_message`, `stripe_create_refund`, `resend_send_email`). | Prevents automatic duplicate charges, holds, tickets, or rows on ambiguous network errors; operators recover explicitly via approval/replay. |',
  );

  if (corpusFixtures.length > 0) {
    if (measuredCorpus) {
      lines.push(
        '',
        `## Migration Corpus (${measuredCorpus.report.passed}/${measuredCorpus.report.totalFixtures} Measured on \`${measuredShortSha}\`)`,
        '',
        `The public migration compatibility corpus in [\`examples/migration-corpus/\`](../examples/migration-corpus/README.md) ships ${corpusFixtures.length} real-world anonymized exports (${corpusShopifyCount} Shopify Flow \`.flow\` and ${corpusN8nCount} n8n \`.json\`: ${corpusStrictDryRunCount} strict dry-run expected and ${corpusBlockerCount} expected activation blockers). The table below renders measured results from \`FLOWS_REQUIRE_WASM=1 node scripts/verify-migration-corpus.mjs --json-out <report.json>\` at commit \`${measuredCorpus.report.commitSha}\` (${measuredCorpus.report.strictDryRunPassed} strict dry-run passed, ${measuredCorpus.report.expectedActivationBlockersPassed} expected activation blockers passed, WASM=${measuredCorpus.report.wasmVerified ? 'verified' : 'skipped'}).`,
        '',
        `| Fixture ID | Source | Category | Expected Status | Blockers | Measured Outcome (\`${measuredShortSha}\`) |`,
        '| --- | --- | --- | --- | ---: | --- |',
      );
      for (const fixture of corpusFixtures) {
        const measured = measuredCorpus.byId.get(fixture.id);
        let outcomeCell;
        if (!measured || !measured.passed) {
          outcomeCell = `FAIL (${measured?.errors?.length || 1} error(s))`;
        } else if (measured.dryRunOutcome === 'passed_zero_writes') {
          outcomeCell = 'PASS: strict dry-run (0 writes)';
        } else if (measured.dryRunOutcome === 'expected_activation_blocker') {
          outcomeCell = 'PASS: expected activation blocker';
        } else {
          throw new Error(`Unexpected validated dryRunOutcome for "${fixture.id}": ${String(measured.dryRunOutcome)}`);
        }
        lines.push(
          `| \`${escapeCell(fixture.id)}\` | \`${escapeCell(fixture.source)}\` | ${escapeCell(fixture.category)} | \`${escapeCell(fixture.expectedMigrationStatus)}\` | ${fixture.expectedBlockerCount} | ${outcomeCell} |`,
        );
      }
    } else {
      lines.push(
        '',
        `## Migration Corpus (${corpusFixtures.length} Fixtures: ${corpusStrictDryRunCount} Strict Dry-Run Expected, ${corpusBlockerCount} Expected Activation Blockers)`,
        '',
        `The public migration compatibility corpus in [\`examples/migration-corpus/\`](../examples/migration-corpus/README.md) declares ${corpusFixtures.length} real-world anonymized importer cases (${corpusShopifyCount} Shopify Flow \`.flow\` and ${corpusN8nCount} n8n \`.json\`: ${corpusStrictDryRunCount} strict dry-run expected and ${corpusBlockerCount} expected activation blockers). The table below lists manifest-declared CI expectations rather than a cached verification run; CI executes \`FLOWS_REQUIRE_WASM=1 node scripts/verify-migration-corpus.mjs\` on every push and PR to verify TypeScript and Rust WASM validation parity, zero raw secrets, lossless 64-bit ID preservation, auto-inserted post-wait refresh steps, and zero-write CLI strict dry-runs. Pass \`--corpus-report <path>\` (generated via \`--json-out <path>\`) to render measured commit-bound verification results.`,
        '',
        '| Fixture ID | Source | Category | Expected Status | Blockers | Expected CI Outcome |',
        '| --- | --- | --- | --- | ---: | --- |',
      );
      for (const fixture of corpusFixtures) {
        lines.push(
          `| \`${escapeCell(fixture.id)}\` | \`${escapeCell(fixture.source)}\` | ${escapeCell(fixture.category)} | \`${escapeCell(fixture.expectedMigrationStatus)}\` | ${fixture.expectedBlockerCount} | ${fixture.expectDryRunStrict ? 'Strict dry-run expected (0 writes)' : 'Expected activation blocker (fail-closed)'} |`,
        );
      }
    }
  }

  lines.push(
    '',
    `## Built-In Executable Providers (${builtinConnectors.length} Providers, ${totalExecutableTools} Tools)`,
    '',
    '| Provider | Slug | Category | Auth | Polling | Tools | Workflow tested | Contract tested | Provider Status | Live Store Qualified |',
    '| --- | --- | --- | --- | --- | ---: | ---: | ---: | --- | --- |',
  );

  for (const entry of builtinConnectors) {
    const { connector, tools, workflowTestedCount, contractTestedCount } = entry;
    const providerStatus = workflowTestedCount > 0 ? '**Workflow tested**' : '**Contract tested**';
    const liveQualification =
      connector.slug === 'shopify'
        ? 'Pending dev-store run (use `scripts/qualify-live-shopify.mjs`)'
        : 'Pending live sandbox run';
    lines.push(
      `| ${escapeCell(connector.name)} | \`${connector.slug}\` | ${connector.category} | \`${connector.authKind}\` | ${connector.supportsPolling ? 'Yes' : 'No'} | ${tools.length} | ${workflowTestedCount} | ${contractTestedCount} | ${providerStatus} | ${liveQualification} |`,
    );
  }

  lines.push(
    '',
    `## Cataloged Providers (${catalogedOnlyConnectors.length} Providers, ${totalCatalogedOnlyTools} Tools)`,
    '',
    'These catalog connectors ship pinned `inputSchema`, `outputSchema`, `annotations`, and `schemaHash` descriptors in `@archwayai/flows-extensions`, but do not have built-in handlers in `@archwayai/flows-commerce-mcp`. Wire them via an OpenAPI connector pack (`COMMERCE_MCP_OPENAPI_PACKS`) or full Archway Connect.',
    '',
    '| Provider | Slug | Category | Auth | Polling | Tools | Status |',
    '| --- | --- | --- | --- | --- | ---: | --- |',
  );

  for (const entry of catalogedOnlyConnectors) {
    const { connector, tools } = entry;
    lines.push(
      `| ${escapeCell(connector.name)} | \`${connector.slug}\` | ${connector.category} | \`${connector.authKind}\` | ${connector.supportsPolling ? 'Yes' : 'No'} | ${tools.length} | Cataloged (OpenAPI pack / Archway Connect) |`,
    );
  }

  lines.push(
    '',
    `## Complete Tool-by-Tool Matrix (${totalCatalogTools} Tools Across ${TOP25_CONNECTOR_PACK.length} Providers)`,
    '',
    '| Provider | Tool | Kind | Side Effects | Annotations | Status | Execution Path |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  );

  const orderedEntries = [...builtinConnectors, ...catalogedOnlyConnectors];
  for (const entry of orderedEntries) {
    for (const item of entry.tools) {
      const { tool, status, runtimePath } = item;
      const statusBadge = status === 'Workflow tested'
        ? '**Workflow tested**'
        : status === 'Contract tested'
          ? '**Contract tested**'
          : 'Cataloged';
      lines.push(
        `| ${escapeCell(item.connectorName)} | \`${tool.name}\` | \`${tool.kind}\` | \`${tool.sideEffects}\` | ${formatAnnotations(tool.annotations)} | ${statusBadge} | ${runtimePath} |`,
      );
    }
  }

  lines.push('');

  return {
    markdown: lines.join('\n'),
    summary: {
      catalogProviders: TOP25_CONNECTOR_PACK.length,
      builtinProviders: builtinConnectors.length,
      catalogedOnlyProviders: catalogedOnlyConnectors.length,
      executableTools: totalExecutableTools,
      shopifyTools: shopifyToolCount,
      workflowTestedTools: totalWorkflowTestedTools,
      contractTestedTools: totalContractTestedTools,
      catalogedOnlyTools: totalCatalogedOnlyTools,
      totalCatalogTools,
      corpusFixtures: corpusFixtures.length,
      corpusStrictDryRunExpected: corpusStrictDryRunCount,
      corpusExpectedBlockers: corpusBlockerCount,
      measuredCorpusCommitSha: measuredCorpus?.report.commitSha ?? null,
    },
  };
}

function parseCliArgs(argv) {
  let checkOnly = false;
  let corpusReportPath;
  let expectedCommit;
  let outPath;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') {
      checkOnly = true;
    } else if (arg === '--corpus-report') {
      corpusReportPath = argv[++i];
      if (!corpusReportPath) {
        throw new Error('--corpus-report requires a JSON report path');
      }
    } else if (arg === '--expected-commit') {
      expectedCommit = argv[++i];
      if (!expectedCommit) {
        throw new Error('--expected-commit requires a 40-character hexadecimal git commit SHA');
      }
    } else if (arg === '--out') {
      outPath = argv[++i];
      if (!outPath) {
        throw new Error('--out requires an output markdown path');
      }
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { checkOnly, corpusReportPath, expectedCommit, outPath };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { checkOnly, corpusReportPath, expectedCommit, outPath } = parseCliArgs(process.argv.slice(2));
  const targetPath = outPath ? path.resolve(outPath) : OUTPUT_PATH;
  const { markdown, summary } = await generateCompatibilityMatrix({ corpusReportPath, expectedCommit });
  if (checkOnly) {
    if (!existsSync(targetPath)) {
      console.error(`FAIL: ${path.relative(ROOT, targetPath)} does not exist. Run: node scripts/generate-compatibility-matrix.mjs`);
      process.exit(1);
    }
    const existing = readFileSync(targetPath, 'utf8');
    if (existing !== markdown) {
      console.error(`FAIL: ${path.relative(ROOT, targetPath)} drifted from code. Run: node scripts/generate-compatibility-matrix.mjs`);
      process.exit(1);
    }
    console.log(
      `Compatibility matrix OK: ${summary.executableTools} executable tools across ${summary.builtinProviders} providers (${summary.shopifyTools} Shopify; ${summary.workflowTestedTools} Workflow tested, ${summary.contractTestedTools} Contract tested) + ${summary.catalogedOnlyTools} Cataloged tools across ${summary.catalogedOnlyProviders} providers.`,
    );
  } else {
    writeFileSync(targetPath, markdown, 'utf8');
    console.log(
      `Wrote ${path.relative(ROOT, targetPath)}: ${summary.executableTools} executable tools across ${summary.builtinProviders} providers (${summary.shopifyTools} Shopify; ${summary.workflowTestedTools} Workflow tested, ${summary.contractTestedTools} Contract tested) + ${summary.catalogedOnlyTools} Cataloged tools across ${summary.catalogedOnlyProviders} providers.`,
    );
  }
}
