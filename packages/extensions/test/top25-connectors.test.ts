import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  evaluateFilter,
  importN8nWorkflow,
  scanRawSecrets,
  simulateFlowDryRun,
  validateFlowDefinition,
} from '@archwayai/flows-config';
import { validateFlow } from '@archwayai/flows-kernel-wasm';
import {
  ESTATE_EXTENSION_MANIFESTS,
  FLOW_TEMPLATES,
  MAX_OPAQUE_CURSOR_BYTES,
  TOP25_CONNECTOR_PACK,
  TOP25_STARTER_TEMPLATES,
  computeToolDigest,
  exportTop25ConnectTools,
  getTop25Connector,
  listTop25Connectors,
  matchesJsonSchema,
  validateJsonSchema,
} from '../dist/index.js';

test('curated Top-25 connector pack leaves estate manifests and core templates untouched', () => {
  assert.equal(ESTATE_EXTENSION_MANIFESTS.length, 7);
  assert.equal(FLOW_TEMPLATES.length, 15);
  assert.equal(TOP25_CONNECTOR_PACK.length, 25);
  assert.equal(new Set(TOP25_CONNECTOR_PACK.map(c => c.slug)).size, 25);
});

test('every Top-25 connector tool has closed schemas, 4-flag annotations, exact schemaHash, and polling capability', () => {
  const seenTools = new Set<string>();
  const exported = exportTop25ConnectTools();
  let totalTools = 0;

  for (const connector of TOP25_CONNECTOR_PACK) {
    assert.ok(connector.tools.length >= 1, connector.slug);
    assert.deepEqual(scanRawSecrets(connector), []);
    if (connector.supportsPolling) {
      const hasCollectionRead = connector.tools.some(tool =>
        tool.annotations.readOnlyHint &&
        Object.values(tool.outputSchema.properties ?? {}).some(prop => prop.type === 'array'),
      );
      assert.equal(hasCollectionRead, true, `${connector.slug} claims supportsPolling without an array-returning read tool`);
    }
    for (const tool of connector.tools) {
      totalTools += 1;
      assert.equal(seenTools.has(tool.name), false, `duplicate tool ${tool.name}`);
      seenTools.add(tool.name);
      assert.equal(validateJsonSchema(tool.inputSchema), true, `${tool.name} inputSchema`);
      assert.equal(validateJsonSchema(tool.outputSchema), true, `${tool.name} outputSchema`);
      assert.equal(tool.inputSchema.type, 'object', `${tool.name} inputSchema.type`);
      assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} inputSchema closed`);
      assert.equal(tool.outputSchema.type, 'object', `${tool.name} outputSchema.type`);
      assert.equal(tool.outputSchema.additionalProperties, false, `${tool.name} outputSchema closed`);
      for (const flag of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
        assert.equal(typeof tool.annotations[flag], 'boolean', `${tool.name}.${flag}`);
      }
      const expectedHash = computeToolDigest({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        outputSchema: tool.outputSchema,
        annotations: tool.annotations,
      });
      assert.equal(tool.schemaHash, expectedHash, `${tool.name} digest mismatch`);
      assert.match(tool.schemaHash, /^sha256:[0-9a-f]{64}$/);
    }
  }
  assert.ok(seenTools.has('zendesk_list_tickets'));
  assert.ok(seenTools.has('zendesk_create_ticket'));
  assert.ok(seenTools.has('zendesk_add_ticket_tag'));
  assert.ok(seenTools.has('stripe_get_customer'));
  assert.ok(seenTools.has('klaviyo_add_profile_to_list'));
  assert.ok(seenTools.has('gorgias_create_ticket'));
  const shopify = TOP25_CONNECTOR_PACK.find(c => c.slug === 'shopify')!;
  assert.equal(shopify.tools.length, 26);
  for (const name of [
    'shopify_get_order_data',
    'shopify_get_product_data',
    'shopify_get_inventory_data',
  ]) {
    const tool = shopify.tools.find(t => t.name === name)!;
    assert.ok(tool, `missing ${name}`);
    assert.equal(tool.sideEffects, 'none');
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
    assert.equal(tool.annotations.idempotentHint, true);
  }
  const capturePayment = shopify.tools.find(t => t.name === 'shopify_capture_payment')!;
  assert.equal(capturePayment.sideEffects, 'non_idempotent');
  assert.equal(capturePayment.annotations.destructiveHint, true);
  assert.equal(capturePayment.annotations.idempotentHint, false);
  const addLineItem = shopify.tools.find(t => t.name === 'shopify_add_order_line_item')!;
  assert.equal(addLineItem.sideEffects, 'non_idempotent');
  assert.equal(addLineItem.annotations.destructiveHint, false);
  assert.equal(addLineItem.annotations.idempotentHint, false);
  for (const name of ['shopify_archive_order', 'shopify_hide_product', 'shopify_publish_product']) {
    const tool = shopify.tools.find(t => t.name === name)!;
    assert.ok(tool, `missing ${name}`);
    assert.equal(tool.sideEffects, 'idempotent');
    assert.equal(tool.annotations.idempotentHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
  }
  const slackPost = exported.find(t => t.name === 'slack_post_message')!;
  assert.equal(slackPost.sideEffects, 'non_idempotent');
  assert.equal(slackPost.annotations.idempotentHint, false);
  assert.equal(slackPost.annotations.readOnlyHint, false);
  assert.equal(slackPost.annotations.destructiveHint, false);
  assert.equal(exported.length, totalTools);
  assert.ok(totalTools >= 70);
  assert.equal(validateJsonSchema({ type: 'object', properties: { id: { type: 'string', format: 'uuid' } }, additionalProperties: false }), true);
  assert.equal(matchesJsonSchema({ id: '550e8400-e29b-41d4-a716-446655440000' }, { type: 'object', properties: { id: { type: 'string', format: 'uuid' } }, additionalProperties: false }), true);
  assert.equal(matchesJsonSchema({ id: 'not-a-uuid' }, { type: 'object', properties: { id: { type: 'string', format: 'uuid' } }, additionalProperties: false }), false);
});

test('Top-25 lookup and filtering return isolated deep clones', () => {
  const stripe = getTop25Connector('stripe');
  assert.ok(stripe);
  assert.equal(stripe.slug, 'stripe');
  (stripe as { name: string }).name = 'Mutated';
  assert.equal(getTop25Connector('stripe')?.name, 'Stripe');
  assert.equal(getTop25Connector('nonexistent'), undefined);

  const payments = listTop25Connectors({ category: 'payments' });
  assert.ok(payments.some(c => c.slug === 'stripe'));
  assert.ok(payments.every(c => c.category === 'payments'));

  const searched = listTop25Connectors({ query: 'disputes' });
  assert.ok(searched.some(c => c.slug === 'stripe'));

  const hubspot = getTop25Connector('hubspot');
  assert.ok(hubspot);
  assert.equal(hubspot.supportsPolling, true);
  assert.equal(hubspot.tools.length, 6);
  assert.deepEqual(
    hubspot.tools.map(t => t.name).sort(),
    [
      'hubspot_associate_records',
      'hubspot_get_contact',
      'hubspot_list_deals',
      'hubspot_log_note',
      'hubspot_search_contacts',
      'hubspot_upsert_deal',
    ],
  );

  const salesforce = getTop25Connector('salesforce');
  assert.ok(salesforce);
  assert.equal(salesforce.supportsPolling, true);
  assert.equal(salesforce.tools.length, 6);
  assert.deepEqual(
    salesforce.tools.map(t => t.name).sort(),
    [
      'salesforce_get_account',
      'salesforce_list_opportunities',
      'salesforce_log_activity',
      'salesforce_search_contacts',
      'salesforce_update_opportunity_stage',
      'salesforce_upsert_case',
    ],
  );
});

test('all Top-25 starter templates validate strictly, align with flow-definition JSON schema, and dry-run cleanly', async () => {
  assert.equal(TOP25_STARTER_TEMPLATES.length, 14);
  const toolHashes = new Map(exportTop25ConnectTools().map(t => [t.name, t.schemaHash]));
  const flowSchema = JSON.parse(
    readFileSync(new URL('../../../schemas/flow-definition.v1.schema.json', import.meta.url), 'utf8'),
  ) as { properties: { trigger: { properties: { type: { enum: string[] } } } } };
  const schemaTriggerTypes = new Set(flowSchema.properties.trigger.properties.type.enum);
  assert.ok(schemaTriggerTypes.has('poll'));
  assert.ok(schemaTriggerTypes.has('form'));
  assert.ok(schemaTriggerTypes.has('chat'));

  for (const template of TOP25_STARTER_TEMPLATES) {
    assert.deepEqual(scanRawSecrets(template), []);
    const trig = template.definition.trigger as Record<string, unknown>;
    assert.ok(schemaTriggerTypes.has(String(trig.type)), `${template.slug} trigger type missing from JSON schema`);
    const validation = validateFlowDefinition(template.definition, { strict: true });
    assert.equal(validation.ok, true, `${template.slug}: ${JSON.stringify(validation.findings)}`);
    assert.deepEqual(validation.findings, []);
    if (process.env.FLOWS_REQUIRE_WASM === '1') {
      const wasmValidation = await validateFlow(template.definition);
      assert.deepEqual(wasmValidation, { valid: true, errors: [], warnings: [] }, `${template.slug} WASM`);
    }

    if (trig.type === 'poll' && trig.source && typeof trig.source === 'object') {
      const src = trig.source as Record<string, unknown>;
      if (src.kind === 'connect_tool') {
        assert.equal(src.schemaHash, toolHashes.get(String(src.tool)), `${template.slug} poll source pin`);
      }
    }
    for (const node of template.definition.nodes) {
      if (node.type === 'connect_tool' || node.type === 'query' || node.type === 'refresh_entity') {
        assert.equal(node.schemaHash, toolHashes.get(String(node.tool)), `${template.slug}.${node.id} tool pin`);
      }
    }

    const sim = await simulateFlowDryRun(template.definition, { strictKernelExpr: true });
    assert.equal(sim.ok, true, `${template.slug}: ${JSON.stringify(sim)}`);
    assert.equal(sim.dryRun, true);
    assert.equal(sim.executedExternalWrites, 0);
    assert.equal(sim.finalStatus, 'succeeded');
  }

  const shipstation = TOP25_STARTER_TEMPLATES.find(t => t.slug === 'shipstation-delay-human-resume')!;
  const holdNode = shipstation.definition.nodes.find(n => n.id === 'wait_warehouse_ack') as { filter?: unknown };
  assert.equal(evaluateFilter(holdNode.filter, { status: 'acknowledged' }), true);
  assert.equal(evaluateFilter(holdNode.filter, { status: 'escalated' }), false);
});

test('n8n Manual -> Shopify Get Order -> Slack Post Message imports cleanly with TOP25_CONNECTOR_PACK descriptors and flags placeholders without them', async () => {
  const workflow = {
    name: 'Shopify Order Alert',
    nodes: [
      { name: 'Manual Trigger', type: 'n8n-nodes-base.manualTrigger', parameters: {} },
      {
        name: 'Get Order',
        type: 'n8n-nodes-base.shopify',
        parameters: { resource: 'order', operation: 'get', orderId: '={{ $json.orderId }}' },
      },
      {
        name: 'Post Slack',
        type: 'n8n-nodes-base.slack',
        parameters: {
          resource: 'message',
          operation: 'post',
          channel: '#ops',
          text: '=Order {{ $json.order_number }}',
        },
      },
    ],
    connections: {
      'Manual Trigger': { main: [[{ node: 'Get Order', type: 'main', index: 0 }]] },
      'Get Order': { main: [[{ node: 'Post Slack', type: 'main', index: 0 }]] },
    },
  };

  const exportedTools = exportTop25ConnectTools();
  const toolSchemas = new Map(
    exportedTools.map(tool => [
      tool.name,
      {
        name: tool.name,
        schemaHash: tool.schemaHash,
        inputSchema: tool.inputSchema as Record<string, unknown>,
        readOnly: tool.sideEffects === 'none',
        idempotent: tool.sideEffects === 'idempotent',
        nonIdempotent: tool.sideEffects === 'non_idempotent',
      },
    ]),
  );

  const withDescriptors = importN8nWorkflow(workflow, { toolDescriptors: exportedTools });
  assert.equal(withDescriptors.ok, true, JSON.stringify(withDescriptors.report.validation.findings));
  assert.equal(withDescriptors.report.migrationStatus, 'complete');
  assert.deepEqual(withDescriptors.report.unresolvedPlaceholderIds, []);
  assert.deepEqual(withDescriptors.report.manualReviewNodeIds, []);

  const nodes = withDescriptors.definition.nodes as Array<Record<string, unknown>>;
  const connectTools = nodes.filter(node => node.type === 'connect_tool');
  assert.equal(connectTools.length, 2);
  assert.equal(connectTools[0]!.tool, 'shopify_get_order');
  assert.equal(connectTools[0]!.sideEffects, 'none');
  assert.equal(connectTools[1]!.tool, 'slack_post_message');
  assert.equal(connectTools[1]!.sideEffects, 'non_idempotent');

  const schemaValidation = validateFlowDefinition(withDescriptors.definition, {
    strict: true,
    toolSchemas,
  });
  assert.deepEqual(
    schemaValidation.findings.filter(f => f.severity === 'error'),
    [],
    JSON.stringify(schemaValidation.findings),
  );
  const wasmWith = await validateFlow(withDescriptors.definition);
  assert.deepEqual(wasmWith.errors, [], JSON.stringify(wasmWith.errors));
  assert.equal(wasmWith.valid, true);

  const withoutDescriptors = importN8nWorkflow(workflow);
  assert.equal(withoutDescriptors.ok, true, JSON.stringify(withoutDescriptors.report.validation.findings));
  assert.equal(withoutDescriptors.report.migrationStatus, 'partial');
  assert.deepEqual(withoutDescriptors.report.unresolvedPlaceholderIds, ['get_order', 'post_slack']);
  assert.deepEqual(withoutDescriptors.report.manualReviewNodeIds, []);
  const placeholderNodes = withoutDescriptors.definition.nodes as Array<Record<string, unknown>>;
  for (const id of ['get_order', 'post_slack']) {
    const node = placeholderNodes.find(candidate => candidate.id === id);
    assert.ok(node, `expected placeholder node ${id}`);
    assert.equal(node.type, 'noop');
    assert.equal(node.migrationPlaceholder, true);
    assert.equal((node.config as Record<string, unknown> | undefined)?.migrationPlaceholder, true);
  }
  const wasmWithout = await validateFlow(withoutDescriptors.definition);
  assert.deepEqual(wasmWithout.errors, [], JSON.stringify(wasmWithout.errors));
  assert.equal(wasmWithout.valid, true);
});

test('Top-25 shopify_list_orders closed schema validates imported financial_status/fulfillment_status filters and surfaces dropped params + cardinality mismatch', async () => {
  const exportedTools = exportTop25ConnectTools().map(tool => {
    if (tool.name !== 'shopify_list_orders') return tool;
    const inputSchema = tool.inputSchema as { properties?: Record<string, unknown> };
    if (inputSchema.properties?.financial_status && inputSchema.properties?.fulfillment_status) {
      return tool;
    }
    return {
      ...tool,
      inputSchema: {
        ...inputSchema,
        properties: {
          ...(inputSchema.properties ?? {}),
          financial_status: { type: 'string', maxLength: 32 },
          fulfillment_status: { type: 'string', maxLength: 32 },
        },
      },
    };
  });
  const toolSchemas = new Map(
    exportedTools.map(tool => [
      tool.name,
      {
        name: tool.name,
        schemaHash: tool.schemaHash,
        inputSchema: tool.inputSchema as Record<string, unknown>,
        readOnly: tool.sideEffects === 'none',
        idempotent: tool.sideEffects === 'idempotent',
        nonIdempotent: tool.sideEffects === 'non_idempotent',
      },
    ]),
  );

  const imported = importN8nWorkflow(
    {
      name: 'Shopify Paid Orders Alert',
      nodes: [
        { name: 'Shopify Trigger', type: 'n8n-nodes-base.shopifyTrigger', parameters: { topic: 'orders/paid' } },
        {
          name: 'Get Paid Orders',
          type: 'n8n-nodes-base.shopify',
          parameters: {
            resource: 'order',
            operation: 'getAll',
            returnAll: true,
            options: { financialStatus: 'paid', fulfillmentStatus: 'unfulfilled' },
          },
        },
        {
          name: 'Notify Slack',
          type: 'n8n-nodes-base.slack',
          parameters: {
            resource: 'message',
            operation: 'post',
            channel: '#orders',
            text: '=Order {{ $json.name }}',
          },
        },
      ],
      connections: {
        'Shopify Trigger': { main: [[{ node: 'Get Paid Orders', type: 'main', index: 0 }]] },
        'Get Paid Orders': { main: [[{ node: 'Notify Slack', type: 'main', index: 0 }]] },
      },
    },
    { toolDescriptors: exportedTools },
  );

  assert.equal(imported.ok, true, JSON.stringify(imported.report.validation.findings));
  assert.deepEqual((imported.definition.trigger as Record<string, unknown>).eventTypes, ['orders/paid']);
  const listNode = (imported.definition.nodes as Array<Record<string, unknown>>).find(n => n.tool === 'shopify_list_orders');
  assert.deepEqual(listNode?.args, { financial_status: 'paid', fulfillment_status: 'unfulfilled' });
  assert.equal(imported.report.migrationStatus, 'partial');
  assert.equal(imported.report.migrationAssessment.status, 'needs_review');
  assert.ok(imported.report.warnings.some(w => w.code === 'N8N_PARAMETER_DROPPED'));
  assert.ok(imported.report.warnings.some(w => w.code === 'N8N_COLLECTION_CARDINALITY_MISMATCH'));

  const schemaValidation = validateFlowDefinition(imported.definition, { strict: true, toolSchemas });
  assert.deepEqual(
    schemaValidation.findings.filter(f => f.severity === 'error'),
    [],
    JSON.stringify(schemaValidation.findings),
  );
  const wasm = await validateFlow(imported.definition);
  assert.deepEqual(wasm.errors, [], JSON.stringify(wasm.errors));
  assert.equal(wasm.valid, true);
});

test('Astra v20 V20-P1-10 / V20-P2-07 / V20-P2-09: paginated Top-25 tools share MAX_OPAQUE_CURSOR_BYTES (4096) and salesforce_search_contacts allows email: null', () => {
  assert.equal(MAX_OPAQUE_CURSOR_BYTES, 4096);
  const byName = new Map(exportTop25ConnectTools().map(t => [t.name, t]));

  const paginatedCursorContracts: ReadonlyArray<readonly [string, string, string]> = [
    ['shopify_list_orders', 'cursor', 'next_cursor'],
    ['shopify_get_order_data', 'after', 'end_cursor'],
    ['shopify_get_product_data', 'after', 'end_cursor'],
    ['shopify_get_inventory_data', 'after', 'end_cursor'],
    ['stripe_list_disputes', 'starting_after', 'next_cursor'],
    ['slack_list_channel_messages', 'cursor', 'next_cursor'],
    ['gorgias_list_open_tickets', 'cursor', 'next_cursor'],
    ['zendesk_list_tickets', 'cursor', 'next_cursor'],
    ['linear_list_triage_issues', 'after', 'next_cursor'],
    ['github_list_pull_requests', 'cursor', 'next_cursor'],
    ['hubspot_search_contacts', 'cursor', 'next_cursor'],
    ['hubspot_list_deals', 'cursor', 'next_cursor'],
    ['postgres_query_readonly', 'cursor', 'next_cursor'],
    ['airtable_list_records', 'offset', 'next_offset'],
    ['notion_query_database', 'start_cursor', 'next_cursor'],
    ['jira_search_issues', 'next_page_token', 'next_page_token'],
    ['salesforce_search_contacts', 'cursor', 'next_cursor'],
    ['salesforce_list_opportunities', 'cursor', 'next_cursor'],
    ['shipstation_list_awaiting_shipments', 'cursor', 'next_cursor'],
    ['http_webhook_fetch_feed', 'cursor', 'next_cursor'],
  ];

  // Dynamically enumerate EVERY paginated tool in TOP25_CONNECTOR_PACK so no cursor field can drift below 4096
  const paginationFieldNames = new Set([
    'cursor',
    'next_cursor',
    'after',
    'end_cursor',
    'offset',
    'next_offset',
    'start_cursor',
    'starting_after',
    'next_page_token',
    'page_token',
  ]);
  const discoveredPaginatedTools: string[] = [];
  for (const connector of TOP25_CONNECTOR_PACK) {
    for (const tool of connector.tools) {
      const inputProps = (tool.inputSchema.properties ?? {}) as Record<string, { maxLength?: number; 'x-maxUtf8Bytes'?: number; pattern?: string }>;
      const outputProps = (tool.outputSchema.properties ?? {}) as Record<string, { maxLength?: number; 'x-maxUtf8Bytes'?: number; pattern?: string }>;
      const matchedInputs = Object.keys(inputProps).filter(k => paginationFieldNames.has(k));
      const matchedOutputs = Object.keys(outputProps).filter(k => paginationFieldNames.has(k));
      if (matchedInputs.length > 0 || matchedOutputs.length > 0) {
        discoveredPaginatedTools.push(tool.name);
        assert.ok(matchedInputs.length > 0, `${tool.name} has pagination output field(s) without input cursor field`);
        assert.ok(matchedOutputs.length > 0, `${tool.name} has pagination input field(s) without output cursor field`);
        for (const field of matchedInputs) {
          assert.equal(
            inputProps[field]?.maxLength,
            MAX_OPAQUE_CURSOR_BYTES,
            `${tool.name}.inputSchema.${field}.maxLength must equal ${MAX_OPAQUE_CURSOR_BYTES}`,
          );
          assert.equal(
            inputProps[field]?.['x-maxUtf8Bytes'],
            MAX_OPAQUE_CURSOR_BYTES,
            `${tool.name}.inputSchema.${field}['x-maxUtf8Bytes'] must equal ${MAX_OPAQUE_CURSOR_BYTES}`,
          );
        }
        for (const field of matchedOutputs) {
          assert.equal(
            outputProps[field]?.maxLength,
            MAX_OPAQUE_CURSOR_BYTES,
            `${tool.name}.outputSchema.${field}.maxLength must equal ${MAX_OPAQUE_CURSOR_BYTES}`,
          );
          assert.equal(
            outputProps[field]?.['x-maxUtf8Bytes'],
            MAX_OPAQUE_CURSOR_BYTES,
            `${tool.name}.outputSchema.${field}['x-maxUtf8Bytes'] must equal ${MAX_OPAQUE_CURSOR_BYTES}`,
          );
        }
      }
    }
  }
  assert.deepEqual(
    [...discoveredPaginatedTools].sort(),
    paginatedCursorContracts.map(([name]) => name).sort(),
    'every paginated tool in TOP25_CONNECTOR_PACK must be covered by the 4096-byte cursor contract',
  );

  for (const [toolName, inputField, outputField] of paginatedCursorContracts) {
    const tool = byName.get(toolName);
    assert.ok(tool, `missing tool ${toolName}`);
    const inputProps = (tool.inputSchema.properties ?? {}) as Record<string, { maxLength?: number; 'x-maxUtf8Bytes'?: number; pattern?: string }>;
    const outputProps = (tool.outputSchema?.properties ?? {}) as Record<string, { maxLength?: number; 'x-maxUtf8Bytes'?: number; pattern?: string }>;
    assert.equal(
      inputProps[inputField]?.maxLength,
      MAX_OPAQUE_CURSOR_BYTES,
      `${toolName}.inputSchema.${inputField}.maxLength must equal ${MAX_OPAQUE_CURSOR_BYTES}`,
    );
    assert.equal(
      inputProps[inputField]?.['x-maxUtf8Bytes'],
      MAX_OPAQUE_CURSOR_BYTES,
      `${toolName}.inputSchema.${inputField}['x-maxUtf8Bytes'] must equal ${MAX_OPAQUE_CURSOR_BYTES}`,
    );
    assert.equal(
      outputProps[outputField]?.maxLength,
      MAX_OPAQUE_CURSOR_BYTES,
      `${toolName}.outputSchema.${outputField}.maxLength must equal ${MAX_OPAQUE_CURSOR_BYTES}`,
    );
    assert.equal(
      outputProps[outputField]?.['x-maxUtf8Bytes'],
      MAX_OPAQUE_CURSOR_BYTES,
      `${toolName}.outputSchema.${outputField}['x-maxUtf8Bytes'] must equal ${MAX_OPAQUE_CURSOR_BYTES}`,
    );
  }

  // V22-P2-03: validateJsonSchema checks x-maxUtf8Bytes bounds and matchesJsonSchema enforces UTF-8 byte length
  assert.equal(validateJsonSchema({ type: 'string', minLength: 1, maxLength: 4096, 'x-maxUtf8Bytes': 4096 }), true);
  assert.equal(validateJsonSchema({ type: 'string', 'x-maxUtf8Bytes': -1 }), false);
  assert.equal(validateJsonSchema({ type: 'string', 'x-maxUtf8Bytes': 1.5 }), false);
  assert.equal(validateJsonSchema({ type: 'string', minLength: 10, 'x-maxUtf8Bytes': 9 }), false);

  // V21-P1-06 & V22-P2-03: 257-char cursor and 4096-byte UTF-8 cursors pass, while 4097 ASCII and
  // 2049 'é' chars (4098 UTF-8 bytes, < 4096 JS chars) are rejected by direct JSON Schema validation
  const cursor257 = `eyJsYXN0X2lkIjoxfQ_${'a'.repeat(238)}`;
  assert.equal(cursor257.length, 257);
  const cursor4096 = 'b'.repeat(MAX_OPAQUE_CURSOR_BYTES);
  const cursor4097 = 'c'.repeat(MAX_OPAQUE_CURSOR_BYTES + 1);
  const accented4096Bytes = 'é'.repeat(2048);
  const accented4098Bytes = 'é'.repeat(2049);
  assert.equal(Buffer.byteLength(accented4096Bytes, 'utf8'), 4096);
  assert.equal(Buffer.byteLength(accented4098Bytes, 'utf8'), 4098);
  assert.equal([...accented4098Bytes].length, 2049);
  const shopifyDataFixtures: ReadonlyArray<{ readonly name: string; readonly output: (c: string) => Record<string, unknown> }> = [
    {
      name: 'shopify_get_order_data',
      output: end_cursor => ({ orders: [], count: 0, has_next_page: true, end_cursor }),
    },
    {
      name: 'shopify_get_product_data',
      output: end_cursor => ({ products: [], count: 0, has_next_page: true, end_cursor }),
    },
    {
      name: 'shopify_get_inventory_data',
      output: end_cursor => ({ inventory_items: [], count: 0, has_next_page: true, end_cursor }),
    },
  ];
  for (const fixture of shopifyDataFixtures) {
    const tool = byName.get(fixture.name)!;
    assert.equal(matchesJsonSchema(fixture.output(cursor257), tool.outputSchema!), true, `${fixture.name} output 257`);
    assert.equal(matchesJsonSchema({ after: cursor257 }, tool.inputSchema), true, `${fixture.name} input 257`);
    assert.equal(matchesJsonSchema(fixture.output(cursor4096), tool.outputSchema!), true, `${fixture.name} output 4096`);
    assert.equal(matchesJsonSchema({ after: cursor4096 }, tool.inputSchema), true, `${fixture.name} input 4096`);
    assert.equal(matchesJsonSchema(fixture.output(accented4096Bytes), tool.outputSchema!), true, `${fixture.name} output 4096 UTF-8 bytes`);
    assert.equal(matchesJsonSchema({ after: accented4096Bytes }, tool.inputSchema), true, `${fixture.name} input 4096 UTF-8 bytes`);
    assert.equal(matchesJsonSchema(fixture.output(cursor4097), tool.outputSchema!), false, `${fixture.name} output 4097 rejected`);
    assert.equal(matchesJsonSchema({ after: cursor4097 }, tool.inputSchema), false, `${fixture.name} input 4097 rejected`);
    assert.equal(matchesJsonSchema(fixture.output(accented4098Bytes), tool.outputSchema!), false, `${fixture.name} output 4098 UTF-8 bytes rejected`);
    assert.equal(matchesJsonSchema({ after: accented4098Bytes }, tool.inputSchema), false, `${fixture.name} input 4098 UTF-8 bytes rejected`);
  }

  // V22-P2-04 & V23-P2-04: ShipStation & GitHub page cursors enforce canonical 1..1_000_000 pattern at schema level
  const expectedPagePattern = '^(?:[1-9][0-9]{0,5}|1000000)$';
  for (const toolName of ['shipstation_list_awaiting_shipments', 'github_list_pull_requests'] as const) {
    const tool = byName.get(toolName)!;
    assert.equal(validateJsonSchema(tool.inputSchema, 0, { strictPatterns: true }), true, `${toolName} strict input pattern`);
    assert.equal(validateJsonSchema(tool.outputSchema, 0, { strictPatterns: true }), true, `${toolName} strict output pattern`);
    const inputCursor = (tool.inputSchema.properties as Record<string, { pattern?: string }>).cursor;
    const outputCursor = (tool.outputSchema!.properties as Record<string, { pattern?: string }>).next_cursor;
    assert.equal(inputCursor?.pattern, expectedPagePattern, `${toolName} input pattern`);
    assert.equal(outputCursor?.pattern, expectedPagePattern, `${toolName} output pattern`);

    const baseInput = toolName === 'github_list_pull_requests' ? { repo: 'archway/storefront' } : {};
    const baseOutput = toolName === 'github_list_pull_requests' ? { pull_requests: [] } : { shipments: [] };
    for (const validPage of ['1', '2', '999999', '1000000']) {
      assert.equal(matchesJsonSchema({ ...baseInput, cursor: validPage }, tool.inputSchema), true, `${toolName} input ${validPage}`);
      assert.equal(matchesJsonSchema({ ...baseOutput, next_cursor: validPage }, tool.outputSchema!), true, `${toolName} output ${validPage}`);
    }
    for (const invalidPage of ['01', '0002', '0', '-1', ' 2 ', '1e2', 'abc', '1000001', '9999999', '9007199254740993']) {
      assert.equal(matchesJsonSchema({ ...baseInput, cursor: invalidPage }, tool.inputSchema), false, `${toolName} input rejects ${invalidPage}`);
      assert.equal(matchesJsonSchema({ ...baseOutput, next_cursor: invalidPage }, tool.outputSchema!), false, `${toolName} output rejects ${invalidPage}`);
    }
  }

  const sfContacts = byName.get('salesforce_search_contacts')!;
  assert.equal(validateJsonSchema(sfContacts.outputSchema), true);
  assert.equal(
    matchesJsonSchema(
      {
        contacts: [
          { contact_id: '003000000000001AAA', account_id: '001000000000001AAA', email: null, name: 'No Email' },
          { contact_id: '003000000000002AAA', account_id: '001000000000001AAA', email: 'ada@acme.test', name: 'Ada' },
        ],
        next_cursor: '003000000000002AAA',
      },
      sfContacts.outputSchema!,
    ),
    true,
  );
});
