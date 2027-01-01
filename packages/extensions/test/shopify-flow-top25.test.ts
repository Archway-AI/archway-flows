import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  importShopifyFlow,
  scanRawSecrets,
  sha256Hex,
  validateFlowDefinition,
  type ShopifyToolDescriptorPin,
} from '@archwayai/flows-config';
import { validateFlow as wasmValidateFlow } from '@archwayai/flows-kernel-wasm';
import { TOP25_CONNECTOR_PACK, exportTop25ConnectTools } from '../dist/index.js';

const loadShopifyFixture = (name: string): string =>
  readFileSync(new URL(`../../config/test/fixtures/shopify-flow/${name}`, import.meta.url), 'utf8');

const ALL_SHOPIFY_FIXTURES = [
  '01-vip-order-tag-and-slack.flow',
  '02-wait-48h-unfulfilled-alert.flow',
  '03-run-code-risk-scoring.flow',
  '04-for-each-line-items-liquid.flow',
  '05-liquid-control-tags-invoice-digest.flow',
  '06-send-admin-api-request-and-queries.flow',
  '07-draft-order-and-core-admin-actions.flow',
  '08-high-risk-http-webhook-auth.flow',
  '09-customer-wait-refresh-and-metafield.flow',
  '10-product-inventory-low-hide-and-notify.flow',
] as const;

function buildMissingShopifyFallbackDescriptors(existingNames: ReadonlySet<string>): ShopifyToolDescriptorPin[] {
  const str = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength });
  const int = (minimum = 0) => ({ type: 'integer', minimum });
  const bool = () => ({ type: 'boolean' });
  const arr = (items: Record<string, unknown>, maxItems = 100) => ({ type: 'array', items, maxItems });
  const strictObj = (properties: Record<string, unknown>, required: string[] = []) => ({
    type: 'object',
    properties,
    required,
    additionalProperties: false,
  });

  const makeDesc = (
    name: string,
    sideEffects: 'none' | 'idempotent' | 'non_idempotent',
    inputSchema: Record<string, unknown>,
  ): ShopifyToolDescriptorPin => ({
    name,
    sideEffects,
    annotations: {
      readOnlyHint: sideEffects === 'none',
      idempotentHint: sideEffects !== 'non_idempotent',
      destructiveHint: sideEffects === 'non_idempotent',
    },
    inputSchema,
    schemaHash: `sha256:${sha256Hex(JSON.stringify({ name, sideEffects, inputSchema }))}`,
  });

  const all26Shopify: ShopifyToolDescriptorPin[] = [
    makeDesc('shopify_get_order', 'none', strictObj({ order_id: str(64) }, ['order_id'])),
    makeDesc('shopify_list_orders', 'none', strictObj({ cursor: str(256), limit: int(1), status: str(32) })),
    makeDesc('shopify_add_order_tag', 'idempotent', strictObj({ order_id: str(64), tag: str(64) }, ['order_id', 'tag'])),
    makeDesc('shopify_remove_order_tags', 'idempotent', strictObj({ order_id: str(64), tags: arr(str(64), 50) }, ['order_id', 'tags'])),
    makeDesc('shopify_update_order_note', 'idempotent', strictObj({ order_id: str(64), note: str(4000) }, ['order_id', 'note'])),
    makeDesc('shopify_hold_fulfillment_order', 'non_idempotent', strictObj({ fulfillment_order_id: str(128), reason: str(64), reason_notes: str(1000) }, ['fulfillment_order_id', 'reason'])),
    makeDesc(
      'shopify_release_fulfillment_order_hold',
      'idempotent',
      strictObj(
        {
          fulfillment_order_id: str(128),
          hold_id: str(128),
          hold_ids: arr(str(128), 50),
          release_all: bool(),
        },
        ['fulfillment_order_id'],
      ),
    ),
    makeDesc('shopify_cancel_order', 'non_idempotent', strictObj({ order_id: str(64), reason: str(64), restock: bool(), notify_customer: bool() }, ['order_id'])),
    makeDesc(
      'shopify_create_draft_order',
      'non_idempotent',
      strictObj({
        email: str(254),
        customer_id: str(128),
        note: str(4000),
        tags: arr(str(64), 50),
        line_items: arr(
          {
            type: 'object',
            properties: {
              variant_id: str(128),
              title: str(256),
              quantity: int(1),
              original_unit_price: { type: ['string', 'number'] },
              sku: str(128),
              taxable: bool(),
              requires_shipping: bool(),
            },
            additionalProperties: true,
          },
          250,
        ),
        shipping_address: {
          type: 'object',
          properties: {
            first_name: str(128),
            last_name: str(128),
            company: str(256),
            address1: str(256),
            address2: str(256),
            city: str(128),
            province: str(128),
            province_code: str(32),
            country: str(128),
            country_code: str(8),
            zip: str(32),
            phone: str(64),
          },
          additionalProperties: true,
        },
        applied_discount: {
          type: 'object',
          properties: {
            title: str(128),
            description: str(512),
            value: { type: ['number', 'string'] },
            value_type: str(32),
          },
          additionalProperties: true,
        },
        custom_attributes: arr(strictObj({ key: str(128), value: { type: 'string', maxLength: 2000 } }, ['key', 'value']), 100),
      }),
    ),
    makeDesc('shopify_send_order_invoice', 'non_idempotent', strictObj({ order_id: str(64), to: str(254), subject: str(200), message: str(4000) }, ['order_id'])),
    makeDesc('shopify_get_customer', 'none', strictObj({ customer_id: str(128) }, ['customer_id'])),
    makeDesc('shopify_add_customer_tags', 'idempotent', strictObj({ customer_id: str(128), tags: arr(str(64), 50) }, ['customer_id', 'tags'])),
    makeDesc('shopify_remove_customer_tags', 'idempotent', strictObj({ customer_id: str(128), tags: arr(str(64), 50) }, ['customer_id', 'tags'])),
    makeDesc('shopify_get_product', 'none', strictObj({ product_id: str(128) }, ['product_id'])),
    makeDesc('shopify_add_product_tags', 'idempotent', strictObj({ product_id: str(128), tags: arr(str(64), 50) }, ['product_id', 'tags'])),
    makeDesc('shopify_remove_product_tags', 'idempotent', strictObj({ product_id: str(128), tags: arr(str(64), 50) }, ['product_id', 'tags'])),
    makeDesc('shopify_set_metafield', 'idempotent', strictObj({ owner_id: str(128), owner_type: str(64), namespace: str(64), key: str(64), type: str(64), value: str(8000) }, ['owner_id', 'namespace', 'key', 'type', 'value'])),
    makeDesc('shopify_graphql_request', 'non_idempotent', strictObj({ query: str(16000), variables: { type: 'object', additionalProperties: true } }, ['query'])),
    makeDesc('shopify_get_order_data', 'none', strictObj({ query: str(2000), limit: int(1), sort_by: str(64), reverse: bool() })),
    makeDesc('shopify_capture_payment', 'non_idempotent', strictObj({ order_id: str(64), amount: str(32), currency: str(8) }, ['order_id'])),
    makeDesc('shopify_add_order_line_item', 'non_idempotent', strictObj({ order_id: str(64), variant_id: str(128), quantity: int(1), allow_duplicates: bool() }, ['order_id', 'variant_id', 'quantity'])),
    makeDesc('shopify_archive_order', 'idempotent', strictObj({ order_id: str(64) }, ['order_id'])),
    makeDesc('shopify_get_product_data', 'none', strictObj({ query: str(2000), limit: int(1), sort_by: str(64), reverse: bool() })),
    makeDesc('shopify_get_inventory_data', 'none', strictObj({ query: str(2000), limit: int(1), sort_by: str(64), reverse: bool() })),
    makeDesc('shopify_hide_product', 'idempotent', strictObj({ product_id: str(128), publication_id: str(128) }, ['product_id'])),
    makeDesc('shopify_publish_product', 'idempotent', strictObj({ product_id: str(128), publication_id: str(128) }, ['product_id'])),
  ];

  return all26Shopify.filter(desc => !existingNames.has(desc.name));
}

test('importShopifyFlow consumes TOP25_CONNECTOR_PACK descriptors directly with exact schemaHash pinning and TS + WASM parity', async () => {
  const top25Tools = exportTop25ConnectTools();
  assert.ok(TOP25_CONNECTOR_PACK.some(connector => connector.slug === 'shopify'));
  const byName = new Map(top25Tools.map(tool => [tool.name, tool]));
  assert.ok(byName.has('shopify_add_order_tag'));
  assert.ok(byName.has('slack_post_message'));
  assert.ok(byName.has('resend_send_email'));

  const directFlow = {
    __metadata: { version: 0.1, name: 'TOP25 Direct Shopify Tag And Slack' },
    root: {
      steps: [
        { step_id: 's1', task_id: 'shopify::admin::order_created', task_type: 'TRIGGER', name: 'Order created', config_field_values: [] },
        { step_id: 's2', task_id: 'shopify::admin::add_order_tags', task_type: 'ACTION', name: 'Tag order', config_field_values: [{ config_field_id: 'tags', value: '["VIP"]' }] },
        {
          step_id: 's3',
          task_id: 'slack::send_slack_message',
          task_type: 'ACTION',
          name: 'Notify Slack',
          config_field_values: [
            { config_field_id: 'channel', value: '#vip' },
            { config_field_id: 'message', value: 'Order {{ order.name }}' },
          ],
        },
      ],
      links: [
        { from_step_id: 's1', from_port_id: 'output', to_step_id: 's2', to_port_id: 'input' },
        { from_step_id: 's2', from_port_id: 'output', to_step_id: 's3', to_port_id: 'input' },
      ],
    },
  };

  const directResult = importShopifyFlow(directFlow, { toolDescriptors: top25Tools });
  assert.equal(directResult.ok, true, JSON.stringify(directResult.report.validation.findings));
  assert.equal(directResult.report.migrationStatus, 'complete');
  assert.deepEqual(directResult.report.unresolvedPlaceholderIds, []);
  assert.equal(directResult.report.migrationAssessment.activationBlocked, false);
  const nodes = directResult.definition.nodes as Array<Record<string, unknown>>;
  const tagNode = nodes.find(node => node.tool === 'shopify_add_order_tag');
  const slackNode = nodes.find(node => node.tool === 'slack_post_message');
  assert.equal(tagNode?.schemaHash, byName.get('shopify_add_order_tag')!.schemaHash);
  assert.equal(tagNode?.sideEffects, 'idempotent');
  assert.equal(slackNode?.schemaHash, byName.get('slack_post_message')!.schemaHash);
  assert.equal(slackNode?.sideEffects, 'non_idempotent');
  assert.ok(slackNode?.idempotencyKey);

  // Fixture 05 (Resend email) and Fixture 08 (HTTP webhook) also work directly with origin/main TOP25_CONNECTOR_PACK alone.
  for (const name of ['05-liquid-control-tags-invoice-digest.flow', '08-high-risk-http-webhook-auth.flow']) {
    const res = importShopifyFlow(loadShopifyFixture(name), { toolDescriptors: top25Tools });
    assert.equal(res.ok, true, `${name}: ${JSON.stringify(res.report.validation.findings)}`);
    assert.equal(res.report.migrationStatus, 'complete', name);
    assert.equal(res.report.migrationAssessment.activationBlocked, false, name);
    const wasm = await wasmValidateFlow(res.definition);
    assert.equal(wasm.valid, true, `${name}: ${JSON.stringify(wasm.errors)}`);
  }

  // Merge TOP25_CONNECTOR_PACK with local fallback descriptors for any of the 26 Shopify Admin tools not yet in TOP25_CONNECTOR_PACK.
  const mergedDescriptors: ShopifyToolDescriptorPin[] = [
    ...top25Tools,
    ...buildMissingShopifyFallbackDescriptors(new Set(top25Tools.map(t => t.name))),
  ];
  const toolSchemas = new Map(
    mergedDescriptors.map(desc => [
      desc.name,
      {
        name: desc.name,
        schemaHash: desc.schemaHash,
        inputSchema: desc.inputSchema ?? {},
        readOnly: desc.readOnly ?? desc.sideEffects === 'none',
        idempotent: desc.idempotent ?? desc.sideEffects !== 'non_idempotent',
        nonIdempotent: desc.nonIdempotent ?? desc.sideEffects === 'non_idempotent',
      },
    ]),
  );

  for (const name of ALL_SHOPIFY_FIXTURES) {
    const result = importShopifyFlow(loadShopifyFixture(name), { toolDescriptors: mergedDescriptors });
    assert.equal(result.ok, true, `${name}: ${JSON.stringify(result.report.validation.findings)}`);
    assert.deepEqual(result.report.unresolvedPlaceholderIds, [], name);
    if (name === '07-draft-order-and-core-admin-actions.flow') {
      const defNodes = result.definition.nodes as Array<Record<string, unknown>>;
      const captureNode = defNodes.find(node => node.type === 'connect_tool' && node.tool === 'shopify_capture_payment');
      assert.ok(captureNode, `${name}: expected shopify_capture_payment node`);
      assert.equal(captureNode.manualReviewRequired, true, name);
      assert.deepEqual(captureNode.config, {
        manualReviewRequired: true,
        manualReviewReasons: ['SHOPIFY_CAPTURE_SHOP_CURRENCY_REVIEW'],
      });
      assert.ok(
        result.report.warnings.some(
          w => w.code === 'SHOPIFY_CAPTURE_SHOP_CURRENCY_REVIEW' && w.nodeId === captureNode.id,
        ),
        `${name}: expected SHOPIFY_CAPTURE_SHOP_CURRENCY_REVIEW warning`,
      );
      assert.equal(result.report.migrationStatus, 'partial', name);
      assert.deepEqual(result.report.manualReviewNodeIds, [String(captureNode.id)], name);
      assert.equal(result.report.migrationAssessment.status, 'blocked', name);
      assert.equal(result.report.migrationAssessment.activationBlocked, true, name);
    } else {
      assert.equal(result.report.migrationStatus, 'complete', name);
      assert.deepEqual(result.report.manualReviewNodeIds, [], name);
      assert.equal(result.report.migrationAssessment.status, 'ready', name);
      assert.equal(result.report.migrationAssessment.activationBlocked, false, name);
    }
    assert.deepEqual(scanRawSecrets(result.definition), [], name);
    const ts = validateFlowDefinition(result.definition, {
      strict: true,
      toolSchemasByProfile: new Map([['default', toolSchemas]]),
    });
    assert.deepEqual(ts.findings.filter(f => f.severity === 'error'), [], `${name}: ${JSON.stringify(ts.findings)}`);
    const wasm = await wasmValidateFlow(result.definition);
    assert.equal(wasm.valid, true, `${name}: ${JSON.stringify(wasm.errors)}`);
  }
});
