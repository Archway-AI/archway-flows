#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT_PATH = path.join(ROOT, 'docs', 'COMPATIBILITY-MATRIX.md');
const EXTENSIONS_DIST = path.join(ROOT, 'packages', 'extensions', 'dist', 'index.js');
const COMMERCE_MCP_DIST = path.join(ROOT, 'packages', 'commerce-mcp', 'dist', 'index.js');
const E2E_TEST_PATH = path.join(ROOT, 'packages', 'commerce-mcp', 'test', 'ten-merchant-workflows-e2e.test.ts');
const UNIT_TEST_PATHS = [
  path.join(ROOT, 'packages', 'commerce-mcp', 'test', 'commerce-mcp.test.ts'),
  path.join(ROOT, 'packages', 'commerce-mcp', 'test', 'connectors-and-vault.test.ts'),
];

function extractVerifiedWorkflows(e2eSource) {
  const workflows = [];
  const verifiedTools = new Set();
  const testHeaderRe = /^test\('Workflow (\d+): ([^']+?)(?:\s+—[^']*)?',/gm;
  const matches = [...e2eSource.matchAll(testHeaderRe)];

  for (let i = 0; i < matches.length; i += 1) {
    const match = matches[i];
    const start = match.index;
    const end = i + 1 < matches.length ? matches[i + 1].index : e2eSource.length;
    const body = e2eSource.slice(start, end);
    const tools = new Set();
    for (const callMatch of body.matchAll(/callMcpTool\([^,]+,\s*'([a-z0-9_]+)'/g)) {
      tools.add(callMatch[1]);
      verifiedTools.add(callMatch[1]);
    }
    workflows.push({
      number: Number(match[1]),
      title: match[2].trim(),
      tools: [...tools].sort(),
    });
  }

  return { workflows, verifiedTools };
}

function collectUnitTestedTools(unitSources, candidateNames) {
  const combined = unitSources.join('\n');
  const tested = new Set();
  for (const name of candidateNames) {
    if (combined.includes(`'${name}'`) || combined.includes(`"${name}"`)) {
      tested.add(name);
    }
  }
  return tested;
}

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

export async function generateCompatibilityMatrix() {
  if (!existsSync(EXTENSIONS_DIST) || !existsSync(COMMERCE_MCP_DIST)) {
    throw new Error(
      'Built artifacts missing. Run: pnpm --filter @archwayai/flows-extensions --filter @archwayai/flows-commerce-mcp build',
    );
  }

  const [{ TOP25_CONNECTOR_PACK }, { BUILTIN_COMMERCE_PROVIDERS, buildCommerceToolRegistry }] = await Promise.all([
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

  const e2eSource = readFileSync(E2E_TEST_PATH, 'utf8');
  const { workflows, verifiedTools } = extractVerifiedWorkflows(e2eSource);
  if (workflows.length !== 10) {
    throw new Error(`Expected 10 E2E workflows in ${path.relative(ROOT, E2E_TEST_PATH)}, found ${workflows.length}`);
  }

  const unitSources = UNIT_TEST_PATHS.map(p => readFileSync(p, 'utf8'));
  const registeredToolNames = [...registry.tools.keys()];
  const unitTestedTools = collectUnitTestedTools(unitSources, registeredToolNames);

  const toolToProvider = new Map();
  const builtinConnectors = [];
  const descriptorOnlyConnectors = [];

  let totalCatalogTools = 0;
  let totalExecutableTools = 0;
  let totalVerifiedTools = 0;
  let totalSupportedOnlyTools = 0;
  let totalDescriptorOnlyTools = 0;

  for (const connector of TOP25_CONNECTOR_PACK) {
    const isBuiltin = builtinProviderSet.has(connector.slug);
    const enrichedTools = [];
    let verifiedCount = 0;
    let supportedCount = 0;

    for (const tool of connector.tools) {
      totalCatalogTools += 1;
      toolToProvider.set(tool.name, connector.name);

      let status;
      let runtimePath;
      if (!isBuiltin) {
        status = 'Descriptor only';
        runtimePath = 'Descriptor only (OpenAPI pack / Archway Connect)';
        totalDescriptorOnlyTools += 1;
      } else {
        if (!registry.tools.has(tool.name)) {
          throw new Error(`Built-in connector "${connector.slug}" tool "${tool.name}" is missing from commerce-mcp registry`);
        }
        totalExecutableTools += 1;
        if (verifiedTools.has(tool.name)) {
          status = 'Verified';
          runtimePath = '`@archwayai/flows-commerce-mcp` live HTTP/GraphQL + 10-workflow E2E';
          verifiedCount += 1;
          totalVerifiedTools += 1;
        } else if (unitTestedTools.has(tool.name)) {
          status = 'Supported';
          runtimePath = '`@archwayai/flows-commerce-mcp` live HTTP/GraphQL + mocked-HTTP unit tests';
          supportedCount += 1;
          totalSupportedOnlyTools += 1;
        } else {
          throw new Error(`Built-in executable tool "${tool.name}" has neither E2E nor unit test coverage`);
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
      verifiedCount,
      supportedCount,
    };
    if (isBuiltin) builtinConnectors.push(entry);
    else descriptorOnlyConnectors.push(entry);
  }

  for (const toolName of verifiedTools) {
    if (!registry.tools.has(toolName)) {
      throw new Error(`E2E suite invoked "${toolName}" which is not registered in commerce-mcp`);
    }
  }

  const shopifyEntry = builtinConnectors.find(c => c.connector.slug === 'shopify');
  const shopifyToolCount = shopifyEntry ? shopifyEntry.tools.length : 0;
  const verifiedProviderCount = builtinConnectors.filter(c => c.verifiedCount > 0).length;

  const lines = [
    '<!-- Generated by scripts/generate-compatibility-matrix.mjs. Do not edit manually. -->',
    '<!-- Regenerate: node scripts/generate-compatibility-matrix.mjs | Drift check: node scripts/generate-compatibility-matrix.mjs --check -->',
    '',
    '# Archway Flows Connector & Tool Compatibility Matrix',
    '',
    'This matrix is generated directly from `@archwayai/flows-extensions` (`TOP25_CONNECTOR_PACK`), `@archwayai/flows-commerce-mcp` (`buildCommerceToolRegistry`), and the real-HTTP E2E and unit test suites. Run `node scripts/generate-compatibility-matrix.mjs --check` to verify it has not drifted from code.',
    '',
    '## Summary',
    '',
    '| Metric | Count |',
    '| --- | ---: |',
    `| Curated catalog connectors (\`TOP25_CONNECTOR_PACK\`) | ${TOP25_CONNECTOR_PACK.length} |`,
    `| Built-in executable providers (\`@archwayai/flows-commerce-mcp\`) | ${builtinConnectors.length} |`,
    `| Built-in executable tools (\`@archwayai/flows-commerce-mcp\`) | ${totalExecutableTools} |`,
    `| Shopify Admin \`2026-10\` built-in tools | ${shopifyToolCount} |`,
    `| Providers verified in real-HTTP 10-merchant-workflow E2E suite | ${verifiedProviderCount} |`,
    `| Tools classified \`Verified\` (real-HTTP 10-workflow E2E) | ${totalVerifiedTools} |`,
    `| Tools classified \`Supported\` (executable + mocked-HTTP unit-tested) | ${totalSupportedOnlyTools} |`,
    `| Descriptor-only catalog providers (OpenAPI pack / Archway Connect) | ${descriptorOnlyConnectors.length} |`,
    `| Tools classified \`Descriptor only\` | ${totalDescriptorOnlyTools} |`,
    `| Total curated catalog tools | ${totalCatalogTools} |`,
    '',
    '## Status Legend',
    '',
    '| Status | Meaning |',
    '| --- | --- |',
    '| **Verified** | Executable live HTTP/GraphQL handler in `@archwayai/flows-commerce-mcp` AND exercised in the real-HTTP 10-merchant-workflow E2E suite (`packages/commerce-mcp/test/ten-merchant-workflows-e2e.test.ts`) across positive, negative, duplicate/idempotency, unavailable-provider fail-closed, and safe-recovery paths. |',
    '| **Supported** | Executable live HTTP/GraphQL handler in `@archwayai/flows-commerce-mcp` AND unit-tested against mocked provider HTTP (`packages/commerce-mcp/test/commerce-mcp.test.ts`, `packages/commerce-mcp/test/connectors-and-vault.test.ts`). |',
    '| **Descriptor only** | Catalog schema pin (`connect-tool-digest/v1`) in `@archwayai/flows-extensions` only; no built-in handler in `commerce-mcp`. Requires an OpenAPI connector pack (`COMMERCE_MCP_OPENAPI_PACKS`) or full Archway Connect. |',
    '',
    '## 10-Merchant-Workflow Real-HTTP E2E Verification',
    '',
    'Every workflow below runs in strict `live` mode (`COMMERCE_MCP_MODE=live`, zero fake demo fallback) against real loopback HTTP/GraphQL upstream mock provider servers in [`packages/commerce-mcp/test/ten-merchant-workflows-e2e.test.ts`](../packages/commerce-mcp/test/ten-merchant-workflows-e2e.test.ts).',
    '',
    '| # | Merchant Workflow | Providers | Verified Tools | Scenarios Verified |',
    '| ---: | --- | --- | --- | --- |',
  ];

  for (const wf of workflows) {
    const providerNames = [...new Set(wf.tools.map(t => toolToProvider.get(t) ?? 'Unknown'))];
    const toolList = wf.tools.map(t => `\`${t}\``).join(', ');
    lines.push(
      `| ${wf.number} | ${escapeCell(wf.title)} | ${escapeCell(providerNames.join(', '))} | ${toolList} | Positive, Negative, Duplicate/Idempotency, Unavailable (503 & Unconfigured), Safe Recovery |`,
    );
  }

  lines.push(
    '',
    `## Built-In Executable Providers (${builtinConnectors.length} Providers, ${totalExecutableTools} Tools)`,
    '',
    '| Provider | Slug | Category | Auth | Polling | Tools | Verified | Supported | Provider Status |',
    '| --- | --- | --- | --- | --- | ---: | ---: | ---: | --- |',
  );

  for (const entry of builtinConnectors) {
    const { connector, tools, verifiedCount, supportedCount } = entry;
    const providerStatus = verifiedCount > 0 ? '**Verified**' : '**Supported**';
    lines.push(
      `| ${escapeCell(connector.name)} | \`${connector.slug}\` | ${connector.category} | \`${connector.authKind}\` | ${connector.supportsPolling ? 'Yes' : 'No'} | ${tools.length} | ${verifiedCount} | ${supportedCount} | ${providerStatus} |`,
    );
  }

  lines.push(
    '',
    `## Descriptor-Only Catalog Providers (${descriptorOnlyConnectors.length} Providers, ${totalDescriptorOnlyTools} Tools)`,
    '',
    'These catalog connectors ship pinned `inputSchema`, `outputSchema`, `annotations`, and `schemaHash` descriptors in `@archwayai/flows-extensions`, but do not have built-in handlers in `@archwayai/flows-commerce-mcp`. Wire them via an OpenAPI connector pack (`COMMERCE_MCP_OPENAPI_PACKS`) or full Archway Connect.',
    '',
    '| Provider | Slug | Category | Auth | Polling | Tools | Status |',
    '| --- | --- | --- | --- | --- | ---: | --- |',
  );

  for (const entry of descriptorOnlyConnectors) {
    const { connector, tools } = entry;
    lines.push(
      `| ${escapeCell(connector.name)} | \`${connector.slug}\` | ${connector.category} | \`${connector.authKind}\` | ${connector.supportsPolling ? 'Yes' : 'No'} | ${tools.length} | Descriptor only (OpenAPI pack / Archway Connect) |`,
    );
  }

  lines.push(
    '',
    `## Complete Tool-by-Tool Matrix (${totalCatalogTools} Tools Across ${TOP25_CONNECTOR_PACK.length} Providers)`,
    '',
    '| Provider | Tool | Kind | Side Effects | Annotations | Status | Execution Path |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  );

  const orderedEntries = [...builtinConnectors, ...descriptorOnlyConnectors];
  for (const entry of orderedEntries) {
    for (const item of entry.tools) {
      const { tool, status, runtimePath } = item;
      const statusBadge = status === 'Verified'
        ? '**Verified**'
        : status === 'Supported'
          ? '**Supported**'
          : 'Descriptor only';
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
      descriptorOnlyProviders: descriptorOnlyConnectors.length,
      executableTools: totalExecutableTools,
      shopifyTools: shopifyToolCount,
      verifiedTools: totalVerifiedTools,
      supportedOnlyTools: totalSupportedOnlyTools,
      descriptorOnlyTools: totalDescriptorOnlyTools,
      totalCatalogTools,
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const checkOnly = process.argv.includes('--check');
  const { markdown, summary } = await generateCompatibilityMatrix();
  if (checkOnly) {
    if (!existsSync(OUTPUT_PATH)) {
      console.error(`FAIL: ${path.relative(ROOT, OUTPUT_PATH)} does not exist. Run: node scripts/generate-compatibility-matrix.mjs`);
      process.exit(1);
    }
    const existing = readFileSync(OUTPUT_PATH, 'utf8');
    if (existing !== markdown) {
      console.error(`FAIL: ${path.relative(ROOT, OUTPUT_PATH)} drifted from code. Run: node scripts/generate-compatibility-matrix.mjs`);
      process.exit(1);
    }
    console.log(
      `Compatibility matrix OK: ${summary.executableTools} executable tools across ${summary.builtinProviders} providers (${summary.shopifyTools} Shopify; ${summary.verifiedTools} Verified, ${summary.supportedOnlyTools} Supported) + ${summary.descriptorOnlyTools} Descriptor-only tools across ${summary.descriptorOnlyProviders} providers.`,
    );
  } else {
    writeFileSync(OUTPUT_PATH, markdown, 'utf8');
    console.log(
      `Wrote ${path.relative(ROOT, OUTPUT_PATH)}: ${summary.executableTools} executable tools across ${summary.builtinProviders} providers (${summary.shopifyTools} Shopify; ${summary.verifiedTools} Verified, ${summary.supportedOnlyTools} Supported) + ${summary.descriptorOnlyTools} Descriptor-only tools across ${summary.descriptorOnlyProviders} providers.`,
    );
  }
}
