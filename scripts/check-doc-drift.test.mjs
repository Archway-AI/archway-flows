/**
 * Behavioral unit tests for scripts/check-doc-drift.mjs (V28-P2-03 + V29-P2-04):
 * - Live repository docs (including docs/AGENT-FIRST-GUIDE.md and docs/ESTATE-COMPATIBILITY.md)
 *   pass with 0 drift findings and match live built registry + filesystem example counts
 * - ALL 8 Astra v29 mutation cases fail closed with non-zero exit codes and specific findings:
 *   1. Estate guide restored to 60 tools / 12 providers
 *   2. Standalone README restored to 60 tools / 12 providers
 *   3. Estate guide changed to 17 templates
 *   4. Root README.md changed from 10 to 9 standalone recipes in ANY occurrence
 *   5. docs/MIGRATING-FROM-N8N.md changed from 18 to 17 paired templates in ANY occurrence
 *   6. Root README.md changed from 26 to 25 Shopify Admin tools in ANY occurrence
 *   7. Root README.md changed from 30 to 29 workflow-tested connector tools in ANY occurrence
 *   8. docs/AGENT-FIRST-GUIDE.md changed to 60 executable tools (or any mismatched tool/provider/Shopify/control-plane count)
 * - Filesystem example counts are derived dynamically from examples/standalone and examples/templates
 * - Broken relative Markdown links in docs/ESTATE-COMPATIBILITY.md and docs/AGENT-FIRST-GUIDE.md fail closed
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CONTROL_PLANE_MCP_TOOLS,
  TOP25_CONNECTOR_PACK,
  exportTop25ConnectTools,
} from '../packages/extensions/dist/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DRIFT_SCRIPT = path.join(ROOT, 'scripts', 'check-doc-drift.mjs');

const README_CONTENT = readFileSync(path.join(ROOT, 'README.md'), 'utf8');
const AGENT_GUIDE_CONTENT = readFileSync(path.join(ROOT, 'docs', 'AGENT-FIRST-GUIDE.md'), 'utf8');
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

function createSyntheticDocTree(overrides = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'flows-check-doc-drift-'));
  mkdirSync(path.join(dir, 'docs'), { recursive: true });
  writeFileSync(path.join(dir, 'README.md'), overrides['README.md'] ?? README_CONTENT);
  writeFileSync(
    path.join(dir, 'docs', 'AGENT-FIRST-GUIDE.md'),
    overrides['docs/AGENT-FIRST-GUIDE.md'] ?? AGENT_GUIDE_CONTENT,
  );
  writeFileSync(
    path.join(dir, 'docs', 'MIGRATING-FROM-N8N.md'),
    overrides['docs/MIGRATING-FROM-N8N.md'] ?? N8N_DOC_CONTENT,
  );
  writeFileSync(
    path.join(dir, 'docs', 'MIGRATING-FROM-SHOPIFY-FLOW.md'),
    overrides['docs/MIGRATING-FROM-SHOPIFY-FLOW.md'] ?? SHOPIFY_FLOW_DOC_CONTENT,
  );
  writeFileSync(
    path.join(dir, 'docs', 'ESTATE-COMPATIBILITY.md'),
    overrides['docs/ESTATE-COMPATIBILITY.md'] ?? ESTATE_DOC_CONTENT,
  );
  writeFileSync(
    path.join(dir, 'docs', 'SHOPIFY-QUICKSTART.md'),
    overrides['docs/SHOPIFY-QUICKSTART.md'] ?? QUICKSTART_DOC_CONTENT,
  );
  writeFileSync(path.join(dir, 'package.json'), ROOT_PACKAGE_JSON_CONTENT);
  if (overrides['examples/standalone/README.md'] !== undefined) {
    mkdirSync(path.join(dir, 'examples', 'standalone'), { recursive: true });
    writeFileSync(
      path.join(dir, 'examples', 'standalone', 'README.md'),
      overrides['examples/standalone/README.md'],
    );
  }
  return dir;
}

function runDriftCheck(rootDir) {
  const args = rootDir ? [DRIFT_SCRIPT, '--root', rootDir] : [DRIFT_SCRIPT];
  return spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: 'utf8',
  });
}

function mutateEachOccurrence(text, regex, replacer) {
  const mutations = [];
  const globalRe = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
  let match;
  while ((match = globalRe.exec(text)) !== null) {
    const replacement = typeof replacer === 'function' ? replacer(match) : replacer;
    const mutated = `${text.slice(0, match.index)}${replacement}${text.slice(match.index + match[0].length)}`;
    assert.notEqual(mutated, text);
    mutations.push({ matched: match[0], replacement, mutated });
  }
  return mutations;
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
  assert.equal(CONTROL_PLANE_MCP_TOOLS.length, 24);
  assert.equal(standaloneCount, 10);
  assert.equal(templateCount, 18);

  const run = runDriftCheck();
  assert.equal(run.status, 0, `Expected exit 0, got ${run.status}:\n${run.stderr || run.stdout}`);
  assert.match(run.stdout, /Doc drift check OK: 6 docs verified \(0 drift findings\)\./);
  assert.equal(run.stderr, '');
});

test('Mutation 1: mutating docs/ESTATE-COMPATIBILITY.md back to stale 60 executable tools across 12 providers fails closed', () => {
  const cleanDir = createSyntheticDocTree();
  try {
    const cleanRun = runDriftCheck(cleanDir);
    assert.equal(cleanRun.status, 0, `Expected clean synthetic tree to pass:\n${cleanRun.stderr}`);

    for (const replacement of [
      '60 executable tools across 12 commerce providers',
      '60 executable tools across 12 providers',
    ]) {
      const legacyDoc = ESTATE_DOC_CONTENT.replace(
        '88 executable tools across 25 built-in providers',
        replacement,
      );
      assert.notEqual(legacyDoc, ESTATE_DOC_CONTENT);
      writeFileSync(path.join(cleanDir, 'docs', 'ESTATE-COMPATIBILITY.md'), legacyDoc);

      const legacyRun = runDriftCheck(cleanDir);
      assert.notEqual(legacyRun.status, 0, `Expected stale "${replacement}" to fail`);
      assert.match(legacyRun.stderr, /\[stale-executable-tool-count\]/);
      assert.match(legacyRun.stderr, /\[stale-provider-count\]/);
      assert.match(legacyRun.stderr, /\[stale-provider-count-12\]/);
      assert.match(legacyRun.stderr, /\[tool-count-88\]/);
      assert.match(legacyRun.stderr, /\[provider-count-25\]/);
    }
  } finally {
    rmSync(cleanDir, { recursive: true, force: true });
  }
});

test('Mutation 2: examples/standalone/README.md catches stale 60/12, Shopify, and standalone workflow count mutations', () => {
  const dir = createSyntheticDocTree({
    'examples/standalone/README.md': STANDALONE_README_CONTENT,
  });
  try {
    const standaloneReadmePath = path.join(dir, 'examples', 'standalone', 'README.md');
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
    assert.match(staleRecipeShopifyRun.stderr, /\[stale-standalone-example-count\]/);
    assert.match(staleRecipeShopifyRun.stderr, /\[standalone-readme-shopify-count-26\]/);
    assert.match(staleRecipeShopifyRun.stderr, /\[stale-shopify-tool-count\]/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Mutation 3: mutating docs/ESTATE-COMPATIBILITY.md templates to 17 (and other estate counts) fails closed', () => {
  const dir = createSyntheticDocTree();
  try {
    // 18 -> 17 paired estate starter templates AND shortened "17 templates"
    for (const replacement of ['17 paired estate starter templates', '17 templates']) {
      const staleTemplatesDoc = ESTATE_DOC_CONTENT.replace(
        '18 paired estate starter templates',
        replacement,
      );
      assert.notEqual(staleTemplatesDoc, ESTATE_DOC_CONTENT);
      writeFileSync(path.join(dir, 'docs', 'ESTATE-COMPATIBILITY.md'), staleTemplatesDoc);
      const staleTemplatesRun = runDriftCheck(dir);
      assert.notEqual(staleTemplatesRun.status, 0, `Expected "${replacement}" to fail`);
      assert.match(staleTemplatesRun.stderr, /\[estate-template-count\]/);
      assert.match(staleTemplatesRun.stderr, /\[stale-estate-template-count\]/);
    }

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
    assert.match(staleStandaloneRun.stderr, /\[stale-standalone-example-count\]/);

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
    assert.match(staleTierRun.stderr, /\[stale-workflow-tested-count\]/);
    assert.match(staleTierRun.stderr, /\[stale-contract-tested-count\]/);
    assert.match(staleTierRun.stderr, /\[stale-catalog-only-count\]/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Mutation 4: changing ANY single standalone recipe/workflow count occurrence from 10 to 9 in root README.md fails closed', () => {
  const dir = createSyntheticDocTree();
  try {
    const standaloneMutations = mutateEachOccurrence(
      README_CONTENT,
      /`?10`?\s+(?:ready-to-run\s+standalone\s+merchant\s+workflows|standalone(?:\s+(?:OSS\s+merchant\s+workflows|`\.flow\.json`\s+workflows|recipes|workflows))?)|\b10-workflow\s+Node\s+harness\b|`10\/10`\s+standalone\b/g,
      (m) => m[0].replace('10', '9'),
    );
    assert.ok(
      standaloneMutations.length >= 10,
      `Expected >=10 standalone count occurrences in README.md, found ${standaloneMutations.length}`,
    );

    for (const { matched, replacement, mutated } of standaloneMutations) {
      writeFileSync(path.join(dir, 'README.md'), mutated);
      const run = runDriftCheck(dir);
      assert.notEqual(
        run.status,
        0,
        `Expected single-occurrence README mutation "${matched}" -> "${replacement}" to fail`,
      );
      assert.match(
        run.stderr,
        /\[stale-standalone-example-count\]/,
        `Expected [stale-standalone-example-count] for "${matched}" -> "${replacement}", got:\n${run.stderr}`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Mutation 5: changing ANY paired estate template count from 18 to 17 in docs/MIGRATING-FROM-N8N.md (or README.md) fails closed', () => {
  const dir = createSyntheticDocTree();
  try {
    const n8nMutations = mutateEachOccurrence(
      N8N_DOC_CONTENT,
      /\b18\s+paired\s+estate\s+starter\s+templates\b/g,
      '17 paired estate starter templates',
    );
    assert.ok(n8nMutations.length >= 1, 'Expected at least 1 paired template occurrence in docs/MIGRATING-FROM-N8N.md');

    for (const { matched, mutated } of n8nMutations) {
      writeFileSync(path.join(dir, 'docs', 'MIGRATING-FROM-N8N.md'), mutated);
      const run = runDriftCheck(dir);
      assert.notEqual(run.status, 0, `Expected mutation of "${matched}" in MIGRATING-FROM-N8N.md to fail`);
      assert.match(run.stderr, /\[stale-estate-template-count\]/);
    }

    // Also test shortened phrasing "17 paired templates" in docs/MIGRATING-FROM-N8N.md
    writeFileSync(
      path.join(dir, 'docs', 'MIGRATING-FROM-N8N.md'),
      N8N_DOC_CONTENT.replace('18 paired estate starter templates', '17 paired templates'),
    );
    const shortRun = runDriftCheck(dir);
    assert.notEqual(shortRun.status, 0);
    assert.match(shortRun.stderr, /\[stale-estate-template-count\]/);

    // Reset n8n doc and verify EVERY single 18-template occurrence in README.md also fails when mutated to 17
    writeFileSync(path.join(dir, 'docs', 'MIGRATING-FROM-N8N.md'), N8N_DOC_CONTENT);
    const readmeTemplateMutations = mutateEachOccurrence(
      README_CONTENT,
      /`?18`?\s+(?:multi-app|estate|paired\s+estate(?:\s+starter)?)\s+templates\b/g,
      (m) => m[0].replace('18', '17'),
    );
    assert.ok(
      readmeTemplateMutations.length >= 6,
      `Expected >=6 estate template occurrences in README.md, found ${readmeTemplateMutations.length}`,
    );
    for (const { matched, mutated } of readmeTemplateMutations) {
      writeFileSync(path.join(dir, 'README.md'), mutated);
      const run = runDriftCheck(dir);
      assert.notEqual(run.status, 0, `Expected README template mutation "${matched}" -> 17 to fail`);
      assert.match(run.stderr, /\[stale-estate-template-count\]/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Mutation 6: changing ANY single Shopify Admin tool count occurrence from 26 to 25 in root README.md fails closed', () => {
  const dir = createSyntheticDocTree();
  try {
    const shopifyMutations = mutateEachOccurrence(
      README_CONTENT,
      /\b26\s+Shopify\s+Admin\s+`2026-10`/g,
      '25 Shopify Admin `2026-10`',
    );
    assert.ok(
      shopifyMutations.length >= 6,
      `Expected >=6 Shopify Admin count occurrences in README.md, found ${shopifyMutations.length}`,
    );

    for (const { matched, mutated } of shopifyMutations) {
      writeFileSync(path.join(dir, 'README.md'), mutated);
      const run = runDriftCheck(dir);
      assert.notEqual(run.status, 0, `Expected single-occurrence README mutation "${matched}" -> 25 to fail`);
      assert.match(run.stderr, /\[stale-shopify-tool-count\]/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Mutation 7: changing ANY single workflow-tested connector tool count occurrence from 30 to 29 in root README.md fails closed', () => {
  const dir = createSyntheticDocTree();
  try {
    const workflowTestedMutations = mutateEachOccurrence(
      README_CONTENT,
      /\b30\s+built-in\s+connector\s+tools\b|\bcovering\s+30\s+tools\s+across\s+9\s+providers\b/g,
      (m) => m[0].replace('30', '29'),
    );
    assert.ok(
      workflowTestedMutations.length >= 4,
      `Expected >=4 workflow-tested count occurrences in README.md, found ${workflowTestedMutations.length}`,
    );

    for (const { matched, replacement, mutated } of workflowTestedMutations) {
      writeFileSync(path.join(dir, 'README.md'), mutated);
      const run = runDriftCheck(dir);
      assert.notEqual(
        run.status,
        0,
        `Expected single-occurrence README mutation "${matched}" -> "${replacement}" to fail`,
      );
      assert.match(run.stderr, /\[stale-workflow-tested-count\]/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Mutation 8: mutating docs/AGENT-FIRST-GUIDE.md to 60 executable tools or mismatched provider/Shopify/control-plane counts fails closed', () => {
  const dir = createSyntheticDocTree();
  try {
    const agentGuidePath = path.join(dir, 'docs', 'AGENT-FIRST-GUIDE.md');

    // 8a. 88 executable tools -> 60 executable tools
    const staleExec = AGENT_GUIDE_CONTENT.replace('88 executable tools', '60 executable tools');
    assert.notEqual(staleExec, AGENT_GUIDE_CONTENT);
    writeFileSync(agentGuidePath, staleExec);
    const execRun = runDriftCheck(dir);
    assert.notEqual(execRun.status, 0);
    assert.match(execRun.stderr, /\[stale-executable-tool-count\]/);

    // 8b. 88 built-in commerce tools across 25 providers -> 60 built-in commerce tools across 12 providers
    const staleBuiltIn = AGENT_GUIDE_CONTENT.replace(
      '88 built-in commerce tools across 25 providers',
      '60 built-in commerce tools across 12 providers',
    );
    assert.notEqual(staleBuiltIn, AGENT_GUIDE_CONTENT);
    writeFileSync(agentGuidePath, staleBuiltIn);
    const builtInRun = runDriftCheck(dir);
    assert.notEqual(builtInRun.status, 0);
    assert.match(builtInRun.stderr, /\[stale-executable-tool-count\]/);
    assert.match(builtInRun.stderr, /\[stale-provider-count\]/);
    assert.match(builtInRun.stderr, /\[stale-provider-count-12\]/);

    // 8c. 26 Shopify Admin -> 25 Shopify Admin
    const staleShopify = AGENT_GUIDE_CONTENT.replace('`26` Shopify Admin `2026-10`', '`25` Shopify Admin `2026-10`');
    assert.notEqual(staleShopify, AGENT_GUIDE_CONTENT);
    writeFileSync(agentGuidePath, staleShopify);
    const shopifyRun = runDriftCheck(dir);
    assert.notEqual(shopifyRun.status, 0);
    assert.match(shopifyRun.stderr, /\[stale-shopify-tool-count\]/);

    // 8d. 24 control-plane tools -> 23 control-plane tools
    const staleControlPlane = AGENT_GUIDE_CONTENT.replace(
      '24 `archway_flows_*` control-plane tools',
      '23 `archway_flows_*` control-plane tools',
    );
    assert.notEqual(staleControlPlane, AGENT_GUIDE_CONTENT);
    writeFileSync(agentGuidePath, staleControlPlane);
    const cpRun = runDriftCheck(dir);
    assert.notEqual(cpRun.status, 0);
    assert.match(cpRun.stderr, /\[stale-control-plane-tool-count\]/);

    // 8e. 30 built-in connector tools -> 29 built-in connector tools
    const staleWt = AGENT_GUIDE_CONTENT.replace('30 built-in connector tools', '29 built-in connector tools');
    assert.notEqual(staleWt, AGENT_GUIDE_CONTENT);
    writeFileSync(agentGuidePath, staleWt);
    const wtRun = runDriftCheck(dir);
    assert.notEqual(wtRun.status, 0);
    assert.match(wtRun.stderr, /\[stale-workflow-tested-count\]/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('total shipped example counts (32), contract-tested counts (58), and MCP control-plane counts (24) are caught across docs', () => {
  const dir = createSyntheticDocTree();
  try {
    // 32 -> 31 repository examples in README.md
    writeFileSync(path.join(dir, 'README.md'), README_CONTENT.replace('32 shipped examples', '31 shipped examples'));
    const totalRun = runDriftCheck(dir);
    assert.notEqual(totalRun.status, 0);
    assert.match(totalRun.stderr, /\[stale-total-example-count\]/);

    // 58 -> 57 contract-tested tools in README.md
    writeFileSync(
      path.join(dir, 'README.md'),
      README_CONTENT.replace('Remaining 58 built-in commerce MCP tools', 'Remaining 57 built-in commerce MCP tools'),
    );
    const ctRun = runDriftCheck(dir);
    assert.notEqual(ctRun.status, 0);
    assert.match(ctRun.stderr, /\[stale-contract-tested-count\]/);

    // 24 -> 23 control-plane tools in README.md
    writeFileSync(
      path.join(dir, 'README.md'),
      README_CONTENT.replace('24 `archway_flows_*` control-plane tools', '23 `archway_flows_*` control-plane tools'),
    );
    const cpRun = runDriftCheck(dir);
    assert.notEqual(cpRun.status, 0);
    assert.match(cpRun.stderr, /\[stale-control-plane-tool-count\]/);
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

    // Populate 11 standalone examples and 19 estate templates on disk while docs still claim 10 / 18
    for (let i = 1; i <= 11; i++) {
      writeFileSync(path.join(standaloneDir, `recipe-${i}.flow.json`), '{}');
    }
    for (let i = 1; i <= 19; i++) {
      writeFileSync(path.join(templatesDir, `template-${i}.flow.json`), '{}');
    }

    const driftRun = runDriftCheck(dir);
    assert.notEqual(driftRun.status, 0, 'Expected drift when filesystem example counts differ from doc');
    assert.match(driftRun.stderr, /\[estate-standalone-recipe-count\].*11/);
    assert.match(driftRun.stderr, /\[stale-standalone-example-count\].*11/);
    assert.match(driftRun.stderr, /\[estate-template-count\].*19/);
    assert.match(driftRun.stderr, /\[stale-estate-template-count\].*19/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('broken relative Markdown links in docs/ESTATE-COMPATIBILITY.md and docs/AGENT-FIRST-GUIDE.md fail closed', () => {
  const estateDir = createSyntheticDocTree({
    'docs/ESTATE-COMPATIBILITY.md': `${ESTATE_DOC_CONTENT}\nSee [missing reference](DOES-NOT-EXIST.md) for details.\n`,
  });
  try {
    const run = runDriftCheck(estateDir);
    assert.notEqual(run.status, 0, 'Expected broken relative Markdown link to fail');
    assert.match(run.stderr, /\[broken-doc-link\].*DOES-NOT-EXIST\.md/);
  } finally {
    rmSync(estateDir, { recursive: true, force: true });
  }

  const agentDir = createSyntheticDocTree({
    'docs/AGENT-FIRST-GUIDE.md': `${AGENT_GUIDE_CONTENT}\nSee [missing agent reference](NO-SUCH-GUIDE.md) for details.\n`,
  });
  try {
    const run = runDriftCheck(agentDir);
    assert.notEqual(run.status, 0, 'Expected broken relative Markdown link in AGENT-FIRST-GUIDE.md to fail');
    assert.match(run.stderr, /\[broken-doc-link\].*NO-SUCH-GUIDE\.md/);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});
