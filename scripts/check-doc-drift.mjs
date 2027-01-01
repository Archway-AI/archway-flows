#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const CHECKED_DOC_FILES = [
  'README.md',
  'docs/MIGRATING-FROM-N8N.md',
  'docs/MIGRATING-FROM-SHOPIFY-FLOW.md',
  'docs/ESTATE-COMPATIBILITY.md',
  'docs/SHOPIFY-QUICKSTART.md',
];

const GLOBAL_FORBIDDEN_RULES = [
  {
    id: 'stale-tool-count-52',
    pattern: /\b52\s+executable\s+tools\b|\b52-tool\b/i,
    message: 'Stale tool count ("52 executable tools" / "52-tool"); must reflect 60 executable tools across 12 commerce providers.',
  },
  {
    id: 'stale-shopify-count-18',
    pattern: /\bShopify\s+18\b|\b18\s+Shopify\b/i,
    message: 'Stale Shopify tool count ("Shopify 18"); must reflect 26 Shopify Admin 2026-10 tools.',
  },
  {
    id: 'stale-ledger-required',
    pattern: /external\s+(?:Action\s+)?Ledger\s+is\s+required|requires?\s+a\s+functioning\s+(?:Action\s+)?Ledger|worker\s+still\s+requires\s+Action\s+Ledger\s+settings/i,
    message: 'Stale standalone approvals claim; standalone self-hosting includes built-in HMAC-signed approvals (Action Ledger is optional for standalone).',
  },
  {
    id: 'typo-standalone-hold-filename',
    pattern: /examples\/standalone\/shopify-high-value-hold-slack\.flow\.json/,
    message: 'Typo in standalone hold recipe path; use examples/standalone/shopify-webhook-high-value-hold-slack.flow.json.',
  },
  {
    id: 'nonexistent-vault-key-env',
    pattern: /\bCOMMERCE_MCP_VAULT_KEY\b/,
    message: 'Nonexistent env var COMMERCE_MCP_VAULT_KEY; commerce-mcp reads COMMERCE_MCP_MASTER_KEY.',
  },
];

function findLineNumber(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function checkDocDrift(root = ROOT) {
  const errors = [];
  const docs = new Map();

  for (const relPath of CHECKED_DOC_FILES) {
    const fullPath = path.join(root, relPath);
    if (!existsSync(fullPath)) {
      errors.push(`[missing-doc] ${relPath}: file does not exist.`);
      continue;
    }
    const content = readFileSync(fullPath, 'utf8');
    docs.set(relPath, content);

    for (const rule of GLOBAL_FORBIDDEN_RULES) {
      const match = rule.pattern.exec(content);
      if (match) {
        const line = findLineNumber(content, match.index);
        errors.push(`[${rule.id}] ${relPath}:${line}: ${rule.message} (matched "${match[0]}")`);
      }
    }
  }

  // Tool count consistency (60 executable tools, 26 Shopify tools, 12 providers) across README + migration guides
  for (const relPath of ['README.md', 'docs/MIGRATING-FROM-N8N.md', 'docs/MIGRATING-FROM-SHOPIFY-FLOW.md']) {
    const content = docs.get(relPath);
    if (!content) continue;
    if (!/\b60\s+(?:executable|built-in(?:\s+executable)?)\s+tools\b|\b60-tool\b/i.test(content)) {
      errors.push(`[tool-count-60] ${relPath}: must consistently state 60 executable tools.`);
    }
    if (!/\b(?:Shopify(?:\s+Admin(?:\s+`?2026-10`?)?)?\s+26|26\s+Shopify)\b/i.test(content)) {
      errors.push(`[shopify-count-26] ${relPath}: must consistently state 26 Shopify tools.`);
    }
    if (!/\b12\s+(?:built-in\s+)?(?:commerce\s+)?providers\b/i.test(content)) {
      errors.push(`[provider-count-12] ${relPath}: must consistently state 12 commerce providers.`);
    }
  }

  // docs/SHOPIFY-QUICKSTART.md specific invariants
  const quickstart = docs.get('docs/SHOPIFY-QUICKSTART.md');
  if (quickstart) {
    const badTemplateMatch = /examples\/templates\/commerce-high-value-order-hold\.flow\.json/.exec(quickstart);
    if (badTemplateMatch) {
      const line = findLineNumber(quickstart, badTemplateMatch.index);
      errors.push(
        `[quickstart-estate-template] docs/SHOPIFY-QUICKSTART.md:${line}: must reference examples/standalone/shopify-webhook-high-value-hold-slack.flow.json, not examples/templates/commerce-high-value-order-hold.flow.json.`,
      );
    }
    if (!/\bwrite_publications\b/.test(quickstart)) {
      errors.push('[quickstart-write-publications] docs/SHOPIFY-QUICKSTART.md: must include write_publications in Shopify Admin scopes.');
    }
    if (/\b13\s+minimal\s+scopes\b/i.test(quickstart)) {
      errors.push('[quickstart-scope-count] docs/SHOPIFY-QUICKSTART.md: scope count must reflect all 14 minimal scopes including write_publications.');
    }
    if (!quickstart.includes('examples/standalone/shopify-webhook-vip-order-tag.flow.json')) {
      errors.push('[quickstart-vip-tutorial] docs/SHOPIFY-QUICKSTART.md: must use examples/standalone/shopify-webhook-vip-order-tag.flow.json for the 1-store First Live Workflow tutorial.');
    }
    if (!quickstart.includes('examples/standalone/shopify-webhook-high-value-hold-slack.flow.json')) {
      errors.push('[quickstart-standalone-hold] docs/SHOPIFY-QUICKSTART.md: must reference examples/standalone/shopify-webhook-high-value-hold-slack.flow.json for standalone approvals.');
    }
    if (!quickstart.includes('compose.override.yml') || !quickstart.includes('COMMERCE_MCP_CREDENTIALS_FILE') || !quickstart.includes('COMMERCE_MCP_MASTER_KEY')) {
      errors.push('[quickstart-vault-mount] docs/SHOPIFY-QUICKSTART.md: must show compose.override.yml vault mount with COMMERCE_MCP_CREDENTIALS_FILE and COMMERCE_MCP_MASTER_KEY.');
    }
    if (!quickstart.includes('pnpm --filter @archwayai/flows-cli exec archway-flows')) {
      errors.push('[quickstart-cli-invocation] docs/SHOPIFY-QUICKSTART.md: must include repo-local pnpm --filter @archwayai/flows-cli exec archway-flows invocations.');
    }
    if (!/same\s+Shopify\s+organization|same-organization/i.test(quickstart)) {
      errors.push('[quickstart-org-ownership] docs/SHOPIFY-QUICKSTART.md: must document the 2026 Shopify Client Credentials Grant org-ownership constraint.');
    }
  }

  // docs/MIGRATING-FROM-SHOPIFY-FLOW.md specific invariants
  const shopifyMigration = docs.get('docs/MIGRATING-FROM-SHOPIFY-FLOW.md');
  if (shopifyMigration) {
    if (!/\bwrite_publications\b/.test(shopifyMigration)) {
      errors.push('[shopify-migration-write-publications] docs/MIGRATING-FROM-SHOPIFY-FLOW.md: must include write_publications.');
    }
    if (!/\b27\s+exact\b/i.test(shopifyMigration) || !/\b6\s+derived\b/i.test(shopifyMigration)) {
      errors.push('[shopify-migration-trigger-counts] docs/MIGRATING-FROM-SHOPIFY-FLOW.md: must document the 27 exact vs 6 derived trigger mappings.');
    }
    for (const derivedTrigger of [
      'order_risk_analyzed',
      'order_ready_to_fulfill',
      'order_transaction_created',
      'product_status_updated',
      'fulfillment_event_created',
      'inventory_item_created',
    ]) {
      if (!shopifyMigration.includes(derivedTrigger)) {
        errors.push(`[shopify-migration-derived-trigger] docs/MIGRATING-FROM-SHOPIFY-FLOW.md: missing derived trigger "${derivedTrigger}".`);
      }
    }
  }

  // docs/MIGRATING-FROM-N8N.md specific invariants
  const n8nMigration = docs.get('docs/MIGRATING-FROM-N8N.md');
  if (n8nMigration) {
    for (const stage of [
      'Parsed',
      'Structurally translated',
      'Executable with bundled connectors',
      'Workflow-tested',
      'Live provider-verified',
    ]) {
      if (!new RegExp(stage.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i').test(n8nMigration)) {
        errors.push(`[n8n-migration-honesty-stage] docs/MIGRATING-FROM-N8N.md: missing 5-stage honesty model stage "${stage}".`);
      }
    }
    for (const code of [
      'N8N_UNKNOWN_OUTPUT_FIELD',
      'N8N_PARAMETER_DROPPED',
      'N8N_COLLECTION_CARDINALITY_MISMATCH',
    ]) {
      if (!n8nMigration.includes(code)) {
        errors.push(`[n8n-migration-hazard-code] docs/MIGRATING-FROM-N8N.md: must document hazard code "${code}".`);
      }
    }
  }

  // docs/ESTATE-COMPATIBILITY.md specific invariants
  const estateCompat = docs.get('docs/ESTATE-COMPATIBILITY.md');
  if (estateCompat) {
    if (!/built-in\s+HMAC/i.test(estateCompat) || !/ARCHWAY_FLOWS_STANDALONE_APPROVALS/.test(estateCompat)) {
      errors.push('[estate-standalone-approvals] docs/ESTATE-COMPATIBILITY.md: must document built-in HMAC-signed standalone approvals (ARCHWAY_FLOWS_STANDALONE_APPROVALS).');
    }
    if (!/Action\s+Ledger[\s\S]{0,60}\boptional\b/i.test(estateCompat)) {
      errors.push('[estate-ledger-optional] docs/ESTATE-COMPATIBILITY.md: must state that external Action Ledger is optional for standalone deployments.');
    }
  }

  return errors;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let root = ROOT;
  const rootFlagIdx = process.argv.indexOf('--root');
  if (rootFlagIdx !== -1) {
    const candidate = process.argv[rootFlagIdx + 1];
    if (!candidate) {
      console.error('Usage: node scripts/check-doc-drift.mjs [--root <dir>]');
      process.exit(2);
    }
    root = path.resolve(candidate);
  }

  const errors = checkDocDrift(root);
  if (errors.length > 0) {
    for (const err of errors) console.error(err);
    process.exit(1);
  }
  console.log(`Doc drift check OK: ${CHECKED_DOC_FILES.length} docs verified (0 drift findings).`);
}
