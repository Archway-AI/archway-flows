import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import {
  scanRawSecrets,
  simulateFlowDryRun,
  validateFlowDefinition,
  type ToolSchemaPinDescriptor,
} from '@archwayai/flows-config';
import { STANDALONE_SHOPIFY_RECIPE_CATALOG, collectScopedFlowNodes } from '@archwayai/flows-extensions';
import { buildCommerceToolRegistry } from '../dist/index.js';

const STANDALONE_DIR = new URL('../../../examples/standalone/', import.meta.url);

test('P0-4 every examples/standalone/*.flow.json validates strictly against the bundled 60-tool commerce-mcp registry with zero UNKNOWN_TOOL findings', async () => {
  const registry = buildCommerceToolRegistry({
    host: '127.0.0.1',
    port: 0,
    bearerToken: 'standalone-examples-validation-token-0123456789',
    mode: 'demo',
    demoMode: true,
    timeoutMs: 10_000,
    maxResponseBytes: 1_048_576,
    maxRequestBytes: 1_048_576,
    providers: {},
    openApiPacks: [],
    openApiAuth: {},
    credentials: [],
  });
  assert.equal(registry.tools.size, 60, 'expected bundled commerce-mcp registry to expose 60 tools');

  const toolSchemas = new Map<string, ToolSchemaPinDescriptor>(
    [...registry.tools.values()].map(tool => [
      tool.descriptor.name,
      {
        name: tool.descriptor.name,
        schemaHash: tool.schemaHash,
        inputSchema: tool.descriptor.inputSchema as Record<string, unknown>,
        outputSchema: tool.descriptor.outputSchema as Record<string, unknown> | undefined,
        readOnly: tool.descriptor.annotations.readOnlyHint === true,
        idempotent: tool.descriptor.annotations.idempotentHint === true,
        nonIdempotent: tool.descriptor.annotations.idempotentHint === false,
      },
    ]),
  );

  const expectedFiles = STANDALONE_SHOPIFY_RECIPE_CATALOG.map(r => `${r.slug}.flow.json`).sort();
  const actualFiles = readdirSync(STANDALONE_DIR)
    .filter(name => name.endsWith('.flow.json'))
    .sort();
  assert.deepEqual(actualFiles, expectedFiles);

  const loadedFlows: ReadonlyArray<{ readonly filename: string; readonly raw: string }> = [
    {
      filename: 'shopify-webhook-customer-vip-klaviyo.flow.json',
      raw: readFileSync(new URL('../../../examples/standalone/shopify-webhook-customer-vip-klaviyo.flow.json', import.meta.url), 'utf8'),
    },
    {
      filename: 'shopify-webhook-high-value-hold-slack.flow.json',
      raw: readFileSync(new URL('../../../examples/standalone/shopify-webhook-high-value-hold-slack.flow.json', import.meta.url), 'utf8'),
    },
    {
      filename: 'shopify-webhook-order-cancel-triage.flow.json',
      raw: readFileSync(new URL('../../../examples/standalone/shopify-webhook-order-cancel-triage.flow.json', import.meta.url), 'utf8'),
    },
    {
      filename: 'shopify-webhook-vip-order-tag.flow.json',
      raw: readFileSync(new URL('../../../examples/standalone/shopify-webhook-vip-order-tag.flow.json', import.meta.url), 'utf8'),
    },
  ];
  assert.deepEqual(loadedFlows.map(entry => entry.filename).sort(), actualFiles);

  for (const { filename, raw } of loadedFlows) {
    const definition = JSON.parse(raw) as Record<string, unknown>;
    const slug = filename.replace(/\.flow\.json$/, '');
    const recipe = STANDALONE_SHOPIFY_RECIPE_CATALOG.find(item => item.slug === slug);
    assert.ok(recipe, `missing recipe for ${filename}`);
    assert.deepEqual(definition, recipe.buildDefinition(), `${filename} drifted from STANDALONE_SHOPIFY_RECIPE_CATALOG`);
    assert.deepEqual(scanRawSecrets(definition), [], `${filename} raw secret scan`);

    const validation = validateFlowDefinition(definition, {
      strict: true,
      toolSchemas,
      requireLiveReadOnlyVerification: true,
    });
    const unknownToolFindings = validation.findings.filter(f => f.rule === 'UNKNOWN_TOOL');
    assert.deepEqual(unknownToolFindings, [], `${filename} UNKNOWN_TOOL findings`);
    assert.deepEqual(validation.findings, [], `${filename} validation findings`);
    assert.equal(validation.ok, true, filename);

    for (const scoped of collectScopedFlowNodes(definition)) {
      const node = scoped.node;
      if (node.type === 'connect_tool' || node.type === 'query' || node.type === 'refresh_entity') {
        const registered = registry.tools.get(String(node.tool));
        assert.ok(registered, `${filename}:${scoped.scopedId} unknown tool ${String(node.tool)}`);
        assert.equal(node.schemaHash, registered.schemaHash, `${filename}:${scoped.scopedId} schemaHash`);
      }
      if (node.type === 'approval' && typeof node.governedTool === 'string') {
        const registered = registry.tools.get(node.governedTool);
        assert.ok(registered, `${filename}:${scoped.scopedId} unknown governedTool ${node.governedTool}`);
        assert.equal(node.governedSchemaHash, registered.schemaHash, `${filename}:${scoped.scopedId} governedSchemaHash`);
      }
    }

    const sim = await simulateFlowDryRun(definition, { strictKernelExpr: true });
    assert.equal(sim.ok, true, `${filename}: ${JSON.stringify(sim)}`);
    assert.equal(sim.executedExternalWrites, 0, filename);
    assert.equal(sim.finalStatus, 'succeeded', filename);
  }
});
