import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  evaluateFilter,
  scanRawSecrets,
  simulateFlowDryRun,
  validateFlowDefinition,
} from '@archwayai/flows-config';
import { validateFlow } from '@archwayai/flows-kernel-wasm';
import {
  ESTATE_EXTENSION_MANIFESTS,
  FLOW_TEMPLATES,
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
