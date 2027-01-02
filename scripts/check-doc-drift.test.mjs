/**
 * Behavioral unit tests for scripts/check-doc-drift.mjs (V28-P2-03):
 * - Live repository docs (including docs/ESTATE-COMPATIBILITY.md) pass with 0 drift findings
 *   and match live built registry + filesystem example counts
 * - Mutating docs/ESTATE-COMPATIBILITY.md back to stale counts ("60 executable tools across
 *   12 commerce providers", "60 executable tools across 12 providers", "4 ready-to-run Shopify
 *   webhook recipes", stale estate template/Shopify/Workflow-tested/Contract-tested counts)
 *   fails closed with non-zero exit codes and specific drift findings
 * - Filesystem example counts are derived dynamically from examples/standalone and
 *   examples/templates rather than hardcoded
 * - Broken relative Markdown links in docs/ESTATE-COMPATIBILITY.md fail closed
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { TOP25_CONNECTOR_PACK, exportTop25ConnectTools } from '../packages/extensions/dist/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DRIFT_SCRIPT = path.join(ROOT, 'scripts', 'check-doc-drift.mjs');

const README_CONTENT = readFileSync(path.join(ROOT, 'README.md'), 'utf8');
const N8N_DOC_CONTENT = readFileSync(path.join(ROOT, 'docs', 'MIGRATING-FROM-N8N.md'), 'utf8');
const SHOPIFY_FLOW_DOC_CONTENT = readFileSync(
  path.join(ROOT, 'docs', 'MIGRATING-FROM-SHOPIFY-FLOW.md'),
  'utf8',
);
const ESTATE_DOC_CONTENT = readFileSync(path.join(ROOT, 'docs', 'ESTATE-COMPATIBILITY.md'), 'utf8');
const QUICKSTART_DOC_CONTENT = readFileSync(path.join(ROOT, 'docs', 'SHOPIFY-QUICKSTART.md'), 'utf8');
const STANDALONE_README_CONTENT = readFileSync(
  path.join(ROOT, 'examples', 'standalone', 'README.md'),
  'utf8',
);
const ROOT_PACKAGE_JSON_CONTENT = readFileSync(path.join(ROOT, 'package.json'), 'utf8');

function createSyntheticDocTree(estateDocContent = ESTATE_DOC_CONTENT) {
  const dir = mkdtempSync(path.join(tmpdir(), 'flows-check-doc-drift-'));
  mkdirSync(path.join(dir, 'docs'), { recursive: true });
  writeFileSync(path.join(dir, 'README.md'), README_CONTENT);
  writeFileSync(path.join(dir, 'docs', 'MIGRATING-FROM-N8N.md'), N8N_DOC_CONTENT);
  writeFileSync(path.join(dir, 'docs', 'MIGRATING-FROM-SHOPIFY-FLOW.md'), SHOPIFY_FLOW_DOC_CONTENT);
  writeFileSync(path.join(dir, 'docs', 'ESTATE-COMPATIBILITY.md'), estateDocContent);
  writeFileSync(path.join(dir, 'docs', 'SHOPIFY-QUICKSTART.md'), QUICKSTART_DOC_CONTENT);
  writeFileSync(path.join(dir, 'package.json'), ROOT_PACKAGE_JSON_CONTENT);
  return dir;
}

function runDriftCheck(rootDir) {
  const args = rootDir ? [DRIFT_SCRIPT, '--root', rootDir] : [DRIFT_SCRIPT];
  return spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: 'utf8',
  });
}

test('current repository passes scripts/check-doc-drift.mjs with 0 drift findings and matches live registry & filesystem counts', () => {
  const top25Tools = exportTop25ConnectTools();
  const shopifyConnector = TOP25_CONNECTOR_PACK.find((entry) => entry.slug === 'shopify');
  assert.ok(shopifyConnector, 'Expected shopify entry in TOP25_CONNECTOR_PACK');

  const standaloneCount = readdirSync(path.join(ROOT, 'examples', 'standalone')).filter((f) =>
    f.endsWith('.flow.json'),
  ).length;
  const templateCount = readdirSync(path.join(ROOT, 'examples', 'templates')).filter((f) =>
    f.endsWith('.flow.json'),
  ).length;

  assert.equal(top25Tools.length, 88);
  assert.equal(TOP25_CONNECTOR_PACK.length, 25);
  assert.equal(shopifyConnector.tools.length, 26);
  assert.equal(standaloneCount, 10);
  assert.equal(templateCount, 18);

  const run = runDriftCheck();
  assert.equal(run.status, 0, `Expected exit 0, got ${run.status}:\n${run.stderr || run.stdout}`);
  assert.match(run.stdout, /Doc drift check OK: 5 docs verified \(0 drift findings\)\./);
  assert.equal(run.stderr, '');
});

test('mutating docs/ESTATE-COMPATIBILITY.md back to stale 60 executable tools across 12 providers is caught with non-zero exit', () => {
  const cleanDir = createSyntheticDocTree();
  try {
    const cleanRun = runDriftCheck(cleanDir);
    assert.equal(cleanRun.status, 0, `Expected clean synthetic tree to pass:\n${cleanRun.stderr}`);

    // Exact pre-fix wording ("60 executable tools across 12 commerce providers")
    const legacyCommerceDoc = ESTATE_DOC_CONTENT.replace(
      '88 executable tools across 25 built-in providers',
      '60 executable tools across 12 commerce providers',
    );
    assert.notEqual(legacyCommerceDoc, ESTATE_DOC_CONTENT);
    writeFileSync(path.join(cleanDir, 'docs', 'ESTATE-COMPATIBILITY.md'), legacyCommerceDoc);

    const legacyCommerceRun = runDriftCheck(cleanDir);
    assert.notEqual(legacyCommerceRun.status, 0, 'Expected stale 60/12 commerce claim to fail');
    assert.match(legacyCommerceRun.stderr, /\[stale-executable-tool-count\]/);
    assert.match(legacyCommerceRun.stderr, /\[stale-provider-count\]/);
    assert.match(legacyCommerceRun.stderr, /\[stale-provider-count-12\]/);
    assert.match(legacyCommerceRun.stderr, /\[tool-count-88\]/);
    assert.match(legacyCommerceRun.stderr, /\[provider-count-25\]/);

    // Short wording ("60 executable tools across 12 providers")
    const legacyShortDoc = ESTATE_DOC_CONTENT.replace(
      '88 executable tools across 25 built-in providers',
      '60 executable tools across 12 providers',
    );
    writeFileSync(path.join(cleanDir, 'docs', 'ESTATE-COMPATIBILITY.md'), legacyShortDoc);

    const legacyShortRun = runDriftCheck(cleanDir);
    assert.notEqual(legacyShortRun.status, 0, 'Expected stale 60/12 claim to fail');
    assert.match(legacyShortRun.stderr, /\[stale-executable-tool-count\]/);
    assert.match(legacyShortRun.stderr, /\[stale-provider-count\]/);
    assert.match(legacyShortRun.stderr, /\[stale-provider-count-12\]/);
    assert.match(legacyShortRun.stderr, /\[tool-count-88\]/);
    assert.match(legacyShortRun.stderr, /\[provider-count-25\]/);
  } finally {
    rmSync(cleanDir, { recursive: true, force: true });
  }
});

test('mutating standalone recipe, estate template, Shopify tool, and test-tier counts in docs/ESTATE-COMPATIBILITY.md fails closed', () => {
  const dir = createSyntheticDocTree();
  try {
    // Stale standalone recipe count ("4 ready-to-run Shopify webhook recipes")
    const staleStandaloneDoc = ESTATE_DOC_CONTENT.replace(
      '10 ready-to-run standalone commerce recipes',
      '4 ready-to-run Shopify webhook recipes',
    );
    assert.notEqual(staleStandaloneDoc, ESTATE_DOC_CONTENT);
    writeFileSync(path.join(dir, 'docs', 'ESTATE-COMPATIBILITY.md'), staleStandaloneDoc);
    const staleStandaloneRun = runDriftCheck(dir);
    assert.notEqual(staleStandaloneRun.status, 0);
    assert.match(staleStandaloneRun.stderr, /\[estate-standalone-recipe-count\]/);
    assert.match(staleStandaloneRun.stderr, /\[estate-stale-standalone-recipe-count\]/);

    // Stale paired estate template count
    const staleTemplatesDoc = ESTATE_DOC_CONTENT.replace(
      '18 paired estate starter templates',
      '14 paired estate starter templates',
    );
    assert.notEqual(staleTemplatesDoc, ESTATE_DOC_CONTENT);
    writeFileSync(path.join(dir, 'docs', 'ESTATE-COMPATIBILITY.md'), staleTemplatesDoc);
    const staleTemplatesRun = runDriftCheck(dir);
    assert.notEqual(staleTemplatesRun.status, 0);
    assert.match(staleTemplatesRun.stderr, /\[estate-template-count\]/);
    assert.match(staleTemplatesRun.stderr, /\[estate-stale-template-count\]/);

    // Stale Shopify tool count
    const staleShopifyDoc = ESTATE_DOC_CONTENT.replace(
      '26 Shopify Admin `2026-10` tools',
      '20 Shopify Admin `2026-10` tools',
    );
    assert.notEqual(staleShopifyDoc, ESTATE_DOC_CONTENT);
    writeFileSync(path.join(dir, 'docs', 'ESTATE-COMPATIBILITY.md'), staleShopifyDoc);
    const staleShopifyRun = runDriftCheck(dir);
    assert.notEqual(staleShopifyRun.status, 0);
    assert.match(staleShopifyRun.stderr, /\[shopify-count-26\]/);
    assert.match(staleShopifyRun.stderr, /\[stale-shopify-tool-count\]/);

    // Stale Workflow tested / Contract tested / Cataloged-only breakdown
    const staleTierDoc = ESTATE_DOC_CONTENT.replace(
      '30 Workflow tested and 58 Contract tested',
      '20 Workflow tested and 40 Contract tested',
    ).replace('0 Cataloged-only', '5 Cataloged-only');
    assert.notEqual(staleTierDoc, ESTATE_DOC_CONTENT);
    writeFileSync(path.join(dir, 'docs', 'ESTATE-COMPATIBILITY.md'), staleTierDoc);
    const staleTierRun = runDriftCheck(dir);
    assert.notEqual(staleTierRun.status, 0);
    assert.match(staleTierRun.stderr, /\[estate-stale-workflow-tested-count\]/);
    assert.match(staleTierRun.stderr, /\[estate-stale-contract-tested-count\]/);
    assert.match(staleTierRun.stderr, /\[estate-stale-catalog-only-count\]/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('example and template counts are derived dynamically from examples/ filesystem directories', () => {
  const dir = createSyntheticDocTree();
  try {
    const standaloneDir = path.join(dir, 'examples', 'standalone');
    const templatesDir = path.join(dir, 'examples', 'templates');
    mkdirSync(standaloneDir, { recursive: true });
    mkdirSync(templatesDir, { recursive: true });

    // Populate 11 standalone examples and 19 estate templates on disk while doc still claims 10 / 18
    for (let i = 1; i <= 11; i++) {
      writeFileSync(path.join(standaloneDir, `recipe-${i}.flow.json`), '{}');
    }
    for (let i = 1; i <= 19; i++) {
      writeFileSync(path.join(templatesDir, `template-${i}.flow.json`), '{}');
    }

    const driftRun = runDriftCheck(dir);
    assert.notEqual(driftRun.status, 0, 'Expected drift when filesystem example counts differ from doc');
    assert.match(driftRun.stderr, /\[estate-standalone-recipe-count\].*11/);
    assert.match(driftRun.stderr, /\[estate-stale-standalone-recipe-count\].*11/);
    assert.match(driftRun.stderr, /\[estate-template-count\].*19/);
    assert.match(driftRun.stderr, /\[estate-stale-template-count\].*19/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('broken relative Markdown links in docs/ESTATE-COMPATIBILITY.md fail closed', () => {
  const dir = createSyntheticDocTree(
    `${ESTATE_DOC_CONTENT}\nSee [missing reference](DOES-NOT-EXIST.md) for details.\n`,
  );
  try {
    const run = runDriftCheck(dir);
    assert.notEqual(run.status, 0, 'Expected broken relative Markdown link to fail');
    assert.match(run.stderr, /\[broken-doc-link\].*DOES-NOT-EXIST\.md/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('examples/standalone/README.md passes cleanly and catches stale 60/12, Shopify, and standalone workflow count mutations', () => {
  const dir = createSyntheticDocTree();
  try {
    const standaloneReadmeDir = path.join(dir, 'examples', 'standalone');
    const standaloneReadmePath = path.join(standaloneReadmeDir, 'README.md');
    mkdirSync(standaloneReadmeDir, { recursive: true });
    writeFileSync(standaloneReadmePath, STANDALONE_README_CONTENT);

    const cleanRun = runDriftCheck(dir);
    assert.equal(cleanRun.status, 0, `Expected clean examples/standalone/README.md to pass:\n${cleanRun.stderr}`);

    // Revert back to legacy 60 executable tools / 12 commerce providers / 60-tool
    const staleToolDoc = STANDALONE_README_CONTENT.replace(
      '88 executable tools across 25 built-in providers',
      '60 executable tools across 12 commerce providers',
    ).replace('88-tool `commerce-mcp` registry across 25 built-in providers', '60-tool `commerce-mcp` registry');
    assert.notEqual(staleToolDoc, STANDALONE_README_CONTENT);
    writeFileSync(standaloneReadmePath, staleToolDoc);
    const staleToolRun = runDriftCheck(dir);
    assert.notEqual(staleToolRun.status, 0, 'Expected stale 60/12 in examples/standalone/README.md to fail');
    assert.match(staleToolRun.stderr, /\[stale-executable-tool-count\]/);
    assert.match(staleToolRun.stderr, /\[stale-provider-count\]/);
    assert.match(staleToolRun.stderr, /\[stale-provider-count-12\]/);
    assert.match(staleToolRun.stderr, /\[standalone-readme-tool-count-88\]/);
    assert.match(staleToolRun.stderr, /\[standalone-readme-provider-count-25\]/);

    // Stale Shopify tool count + stale standalone workflow count
    const staleRecipeShopifyDoc = STANDALONE_README_CONTENT.replace(
      '10 standalone self-hosted commerce workflows',
      '4 standalone self-hosted commerce workflows',
    ).replace('26 Shopify Admin `2026-10` tools', '20 Shopify Admin `2026-10` tools');
    assert.notEqual(staleRecipeShopifyDoc, STANDALONE_README_CONTENT);
    writeFileSync(standaloneReadmePath, staleRecipeShopifyDoc);
    const staleRecipeShopifyRun = runDriftCheck(dir);
    assert.notEqual(staleRecipeShopifyRun.status, 0);
    assert.match(staleRecipeShopifyRun.stderr, /\[standalone-readme-stale-recipe-count\]/);
    assert.match(staleRecipeShopifyRun.stderr, /\[standalone-readme-shopify-count-26\]/);
    assert.match(staleRecipeShopifyRun.stderr, /\[stale-shopify-tool-count\]/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
