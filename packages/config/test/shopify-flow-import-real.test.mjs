import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import {
  DEFAULT_COMMERCE_TOOL_DESCRIPTORS,
  SHOPIFY_REFRESHED_RESOURCE_FIELDS,
  SHOPIFY_TRIGGER_MAPPINGS,
  evaluateKernelExpr,
  importShopifyFlow,
  parseShopifyFlowJsonPreservingUnsafeIds as parseJsonPreservingUnsafeIds,
  scanRawSecrets,
  sha256Hex,
  simulateFlowDryRun,
  validateFlowDefinition,
} from '../dist/index.js';
import { validateFlow as wasmValidateFlow } from '../../kernel-wasm/dist/index.js';

const loadFixture = name => readFileSync(new URL(`./fixtures/shopify-flow/${name}`, import.meta.url), 'utf8');

const DEFAULT_SCHEMAS = new Map([
  ['default', new Map(DEFAULT_COMMERCE_TOOL_DESCRIPTORS.map(desc => [desc.name, { ...desc, inputSchema: desc.inputSchema ?? {} }]))],
]);

const EVENT_META = { deliveryId: 'deliv-1001', receivedAt: '2026-12-24T12:00:00.000Z', scheduledAt: '2026-12-24T09:00:00.000Z' };

async function assertFullValidationParity(result) {
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  assert.deepEqual(scanRawSecrets(result.definition), []);
  const ts = validateFlowDefinition(result.definition, { strict: true, toolSchemasByProfile: DEFAULT_SCHEMAS });
  assert.deepEqual(ts.findings.filter(f => f.severity === 'error'), [], JSON.stringify(ts.findings));
  const wasm = await wasmValidateFlow(result.definition);
  assert.equal(wasm.valid, true, JSON.stringify(wasm.errors));
  assert.deepEqual(wasm.errors, []);
}

async function execCodeNode(codeNode, context) {
  const transformed = codeNode.code.replace(/\bexport\s+default\s+/, 'const __exported = ');
  const run = runInNewContext(`(() => {\n${transformed}\nreturn __exported;\n})()`, Object.create(null));
  const resolveInput = value => {
    if (value && typeof value === 'object' && !Array.isArray(value) && typeof value.$expr === 'string') {
      return evaluateKernelExpr(value.$expr, context);
    }
    if (Array.isArray(value)) return value.map(resolveInput);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveInput(v)]));
    }
    return value;
  };
  const resolved = resolveInput(codeNode.input ?? {});
  return JSON.parse(JSON.stringify(run(JSON.parse(JSON.stringify(resolved)))));
}

async function executeCodeAndSimulate(definition, triggerPayload, { readOnlyOutputs = {}, loopItemOverride } = {}) {
  const stepOutputs = {};
  const context = {
    trigger: triggerPayload,
    steps: stepOutputs,
    ...(loopItemOverride ? { loop: { item: loopItemOverride, index: 0 } } : {}),
  };
  for (const [id, output] of Object.entries(readOnlyOutputs)) {
    stepOutputs[id] = { output };
  }
  const pinData = { ...readOnlyOutputs };
  const orderedNodes = definition.nodes;
  for (let pass = 0; pass < 3; pass += 1) {
    for (const node of orderedNodes) {
      if (node.type !== 'code' || Object.hasOwn(pinData, node.id)) continue;
      try {
        const output = await execCodeNode(node, context);
        pinData[node.id] = output;
        stepOutputs[node.id] = { output };
      } catch {
      }
    }
  }
  const sim = await simulateFlowDryRun(definition, {
    strictKernelExpr: true,
    triggerPayload,
    pinData,
    onReadOnlyTool: async node => readOnlyOutputs[node.id] ?? { ok: true, tool: node.tool },
  });
  return { sim, pinData, stepOutputs, context };
}

const warningCodes = result => result.report.warnings.map(w => w.code);

test('01: real Shopify .flow export with checksum, root.steps/links, config_field_values, money and if Liquid imports and simulates end-to-end', async () => {
  const raw = loadFixture('01-vip-order-tag-and-slack.flow');
  const result = importShopifyFlow(raw, { useDefaultCommerceDescriptors: true });
  await assertFullValidationParity(result);

  assert.equal(result.report.sourceName, 'VIP Order Tag and Slack Alert');
  assert.equal(result.definition.trigger.type, 'webhook');
  assert.equal(result.definition.trigger.topic, 'orders/create');

  const tagNodes = result.definition.nodes.filter(n => n.type === 'connect_tool' && n.tool === 'shopify_add_order_tag');
  assert.equal(tagNodes.length, 2);
  assert.deepEqual(tagNodes.map(n => n.args.tag), ['VIP-Order', 'Priority']);

  const payload = {
    id: 5001,
    name: '#5001',
    total_price: '349.50',
    note: 'Gift wrap',
    customer: { id: 901, tags: 'VIP, returning' },
  };
  const { sim, context } = await executeCodeAndSimulate(result.definition, { ...EVENT_META, payload });
  assert.equal(sim.ok, true, sim.error);
  const slackNode = result.definition.nodes.find(n => n.type === 'connect_tool' && n.tool === 'slack_post_message');
  assert.ok(slackNode);
  assert.equal(slackNode.sideEffects, 'idempotent');
  assert.equal(slackNode.idempotencyKey, undefined);
  assert.equal(evaluateKernelExpr(slackNode.args.text.$expr, context), 'VIP #5001 ($349.50) - Note: Gift wrap');
  assert.ok(sim.steps.some(entry => entry.nodeId === slackNode.id));
});

test('02: post-wait mutable order check auto-inserts shopify_get_order refresh_entity and evaluates fresh snapshot', async () => {
  const raw = loadFixture('02-wait-48h-unfulfilled-alert.flow');
  const result = importShopifyFlow(raw, { useDefaultCommerceDescriptors: true });
  await assertFullValidationParity(result);

  assert.equal(warningCodes(result).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'), false);
  assert.ok(warningCodes(result).includes('SHOPIFY_POST_WAIT_REFRESH_INSERTED'));

  const waitNode = result.definition.nodes.find(n => n.type === 'wait');
  const refreshNode = result.definition.nodes.find(n => n.type === 'refresh_entity');
  const branchNode = result.definition.nodes.find(n => n.type === 'branch');
  const slackNode = result.definition.nodes.find(n => n.type === 'connect_tool' && n.tool === 'slack_post_message');
  const metaNode = result.definition.nodes.find(n => n.type === 'connect_tool' && n.tool === 'shopify_set_metafield');

  assert.ok(waitNode && refreshNode && branchNode && slackNode && metaNode);
  assert.equal(waitNode.durationSec, 48 * 3600);
  assert.equal(refreshNode.tool, 'shopify_get_order');
  assert.equal(refreshNode.sideEffects, 'none');
  assert.deepEqual(refreshNode.args, {
    order_id: { $expr: 'coalesce(trigger.payload.admin_graphql_api_id, str(trigger.payload.id))' },
  });
  assert.ok(result.definition.edges.some(e => e.from === waitNode.id && e.to === refreshNode.id));
  assert.ok(JSON.stringify(branchNode.condition).includes(`steps.${refreshNode.id}.output.fulfillment_status`));
  assert.equal(slackNode.sideEffects, 'idempotent');
  assert.equal(metaNode.args.owner_type, undefined);
  assert.deepEqual(metaNode.args.owner_id, {
    $expr: "coalesce(trigger.payload.admin_graphql_api_id, concat('gid://shopify/Order/', str(trigger.payload.id)))",
  });
  assert.equal(metaNode.args.namespace, 'ops');
  assert.equal(metaNode.args.key, 'sla_breach');

  const refreshedOrder = {
    id: 7001,
    name: '#7001',
    fulfillment_status: null,
    total_price: '129.00',
    tags: 'priority, wholesale',
    note: 'Warehouse delay',
  };
  const { sim, context } = await executeCodeAndSimulate(
    result.definition,
    { ...EVENT_META, payload: { id: 7001, name: '#7001', fulfillment_status: null, total_price: '99.00', tags: 'old', note: 'old' } },
    { readOnlyOutputs: { [refreshNode.id]: refreshedOrder } },
  );
  assert.equal(sim.ok, true, sim.error);
  assert.ok(sim.steps.some(entry => entry.nodeId === refreshNode.id));
  assert.ok(sim.steps.some(entry => entry.nodeId === slackNode.id));
  assert.ok(sim.steps.some(entry => entry.nodeId === metaNode.id));
  assert.equal(
    evaluateKernelExpr(slackNode.args.text.$expr, context),
    'Order #7001 ($129.00) still unfulfilled after 48h. Tags: priority, wholesale',
  );
  assert.equal(evaluateKernelExpr(metaNode.args.owner_id.$expr, context), 'gid://shopify/Order/7001');
  assert.equal(evaluateKernelExpr(metaNode.args.value.$expr, context), 'breached:Warehouse delay');
});

test('03: shopify::flow::run_code compiles main(input) to a QuickJS code node feeding downstream conditions and actions', async () => {
  const raw = loadFixture('03-run-code-risk-scoring.flow');
  const result = importShopifyFlow(raw, { useDefaultCommerceDescriptors: true });
  await assertFullValidationParity(result);

  const codeNode = result.definition.nodes.find(n => n.type === 'code' && n.title === 'Compute risk score');
  const branchNode = result.definition.nodes.find(n => n.type === 'branch');
  const approvalNode = result.definition.nodes.find(n => n.type === 'approval');
  const cancelNode = result.definition.nodes.find(n => n.type === 'connect_tool' && n.tool === 'shopify_cancel_order');
  const noteNode = result.definition.nodes.find(n => n.type === 'connect_tool' && n.tool === 'shopify_update_order_note');

  assert.ok(codeNode && branchNode && approvalNode && cancelNode && noteNode);
  assert.equal(codeNode.language, 'javascript');
  assert.deepEqual(codeNode.input, { order: { $expr: 'trigger.payload' } });
  assert.equal(cancelNode.args.restock, true);
  assert.equal(cancelNode.args.notify_customer, false);

  const highRisk = await executeCodeAndSimulate(result.definition, {
    ...EVENT_META,
    payload: { id: 8001, total_price: '1250.00', risk_level: 'HIGH' },
  });
  assert.equal(highRisk.sim.ok, true, highRisk.sim.error);
  assert.deepEqual(highRisk.pinData[codeNode.id], { score: 95, isHighRisk: true, reason: 'high-risk-threshold' });
  assert.ok(highRisk.sim.steps.some(entry => entry.nodeId === approvalNode.id));
  assert.ok(highRisk.sim.steps.some(entry => entry.nodeId === cancelNode.id));
  assert.equal(highRisk.sim.steps.some(entry => entry.nodeId === noteNode.id), false);

  const lowRisk = await executeCodeAndSimulate(result.definition, {
    ...EVENT_META,
    payload: { id: 8002, total_price: '45.00', risk_level: 'LOW' },
  });
  assert.equal(lowRisk.sim.ok, true, lowRisk.sim.error);
  assert.deepEqual(lowRisk.pinData[codeNode.id], { score: 10, isHighRisk: false, reason: 'ok' });
  assert.ok(lowRisk.sim.steps.some(entry => entry.nodeId === noteNode.id));
  assert.equal(evaluateKernelExpr(noteNode.args.note.$expr, lowRisk.context), 'Risk score 10 (ok)');
});

test('04: flat root.links for_each with do/done ports scopes loop body and runs Liquid templates inside for_each', async () => {
  const raw = loadFixture('04-for-each-line-items-liquid.flow');
  const result = importShopifyFlow(raw, { useDefaultCommerceDescriptors: true });
  await assertFullValidationParity(result);

  const loopNode = result.definition.nodes.find(n => n.type === 'for_each');
  const metaNode = result.definition.nodes.find(n => n.type === 'connect_tool' && n.tool === 'shopify_set_metafield');
  assert.ok(loopNode && metaNode);
  assert.deepEqual(loopNode.items, { $expr: 'trigger.payload.line_items' });
  assert.ok(result.definition.edges.some(e => e.from === loopNode.id && e.port === 'after_loop' && e.to === metaNode.id));

  const bodyBranch = loopNode.body.nodes.find(n => n.type === 'branch');
  const bodyLiquid = loopNode.body.nodes.find(n => n.type === 'code');
  const bodySlack = loopNode.body.nodes.find(n => n.type === 'connect_tool' && n.tool === 'slack_post_message');
  assert.ok(bodyBranch && bodyLiquid && bodySlack);
  assert.equal(bodyBranch.condition.path, 'loop.item.variant.inventory_quantity');

  const rendered = await execCodeNode(bodyLiquid, {
    trigger: EVENT_META,
    loop: { item: { sku: 'tee-blk-m', title: 'Organic Cotton Heavyweight T-Shirt', variant: { inventory_quantity: 2 } } },
  });
  assert.equal(rendered.value, 'Low stock SKU TEE-BLK-M: Organic Cotton He... (2 left)');

  const sim = await simulateFlowDryRun(result.definition, {
    strictKernelExpr: true,
    triggerPayload: {
      ...EVENT_META,
      payload: {
        id: 4001,
        line_items: [
          { id: 1, sku: 'tee-blk-m', title: 'Organic Cotton Heavyweight T-Shirt', variant: { inventory_quantity: 2 } },
          { id: 2, sku: 'hat-red', title: 'Cap', variant: { inventory_quantity: 25 } },
        ],
      },
    },
    pinData: { [bodyLiquid.id]: rendered },
  });
  assert.equal(sim.ok, true, sim.error);
  assert.ok(sim.steps.some(entry => entry.nodeId === loopNode.id));
  assert.ok(sim.steps.some(entry => entry.nodeId === metaNode.id));
});

test('05: Liquid control tags (assign, capture, for, if/elsif/else, unless), .size/.first and commerce filters execute accurately', async () => {
  const raw = loadFixture('05-liquid-control-tags-invoice-digest.flow');
  const result = importShopifyFlow(raw, { useDefaultCommerceDescriptors: true });
  await assertFullValidationParity(result);

  const emailNode = result.definition.nodes.find(n => n.type === 'connect_tool' && n.tool === 'resend_send_email');
  assert.ok(emailNode);

  const payload = {
    id: 5501,
    name: '#5501',
    currency: 'EUR',
    total_price: '1299.5',
    line_items: [
      { title: '<b>Espresso</b> Machine', sku: 'ESP-1', quantity: 2, price: '599.75' },
      { title: '<i>Filters</i>', sku: 'FLT-9', quantity: 1, price: '100.00' },
      { title: 'Filters Bonus', sku: 'FLT-9', quantity: 1, price: '0.00' },
    ],
  };
  const { sim, context } = await executeCodeAndSimulate(result.definition, { ...EVENT_META, payload });
  assert.equal(sim.ok, true, sim.error);

  assert.equal(evaluateKernelExpr(emailNode.args.subject.$expr, context), 'Paid #5501 (3 items, first=ESP-1)');
  assert.equal(
    evaluateKernelExpr(emailNode.args.text.$expr, context),
    'BULK: 1. Espresso Machine x2 €599.75 EUR; 2. Filters x1 €100.00 EUR; 3. Filters Bonus x1 €0.00 EUR | SKUs=ESP-1,FLT-9 | Total=1,299.50',
  );
});

test('06: scheduled trigger, get_order_data query node, and send_admin_api_request work both with descriptors and with http_request fallback', async () => {
  const raw = loadFixture('06-send-admin-api-request-and-queries.flow');

  const withDefaults = importShopifyFlow(raw, { useDefaultCommerceDescriptors: true });
  await assertFullValidationParity(withDefaults);
  assert.deepEqual(withDefaults.definition.trigger, {
    id: withDefaults.definition.trigger.id,
    type: 'schedule',
    cron: '0 9 * * *',
    timezone: 'America/New_York',
  });
  const queryNode = withDefaults.definition.nodes.find(n => n.type === 'query' && n.tool === 'shopify_get_order_data');
  const gqlNode = withDefaults.definition.nodes.find(n => n.type === 'connect_tool' && n.tool === 'shopify_graphql_request');
  assert.ok(queryNode && gqlNode);
  assert.equal(queryNode.sideEffects, 'none');
  assert.equal(queryNode.args.query, 'fulfillment_status:unshipped status:open');
  assert.equal(queryNode.args.reverse, true);
  assert.match(gqlNode.args.query, /mutation tagsAdd/);
  assert.deepEqual(gqlNode.args.variables, {
    id: { $expr: `steps.${queryNode.id}.output.firstOrderId` },
    tags: ['morning-batch'],
  });
  const { sim } = await executeCodeAndSimulate(withDefaults.definition, EVENT_META, {
    readOnlyOutputs: { [queryNode.id]: { firstOrderId: 'gid://shopify/Order/999' } },
  });
  assert.equal(sim.ok, true, sim.error);
  assert.ok(sim.steps.some(entry => entry.nodeId === queryNode.id));
  assert.ok(sim.steps.some(entry => entry.nodeId === gqlNode.id));

  const withoutDescriptors = importShopifyFlow(raw);
  const httpFallback = withoutDescriptors.definition.nodes.find(n => n.type === 'http_request');
  assert.ok(httpFallback);
  assert.equal(httpFallback.method, 'POST');
  assert.equal(httpFallback.url, 'https://store.myshopify.com/admin/api/2025-01/graphql.json');
  assert.deepEqual(httpFallback.headers['X-Shopify-Access-Token'], { $secretRef: 'connect:default/shopify_admin_api_token' });
  assert.ok(warningCodes(withoutDescriptors).includes('SHOPIFY_ADMIN_API_HTTP_FALLBACK'));
  assert.deepEqual(scanRawSecrets(withoutDescriptors.definition), []);
});

test('07: create_draft_order with lineItems/customer/shippingAddress plus capture_payment, add_order_line_item, archive_order and shop metafield import cleanly', async () => {
  const raw = loadFixture('07-draft-order-and-core-admin-actions.flow');
  const result = importShopifyFlow(raw, { useDefaultCommerceDescriptors: true });
  await assertFullValidationParity(result);

  const byTool = tool => result.definition.nodes.find(n => n.type === 'connect_tool' && n.tool === tool);
  const draft = byTool('shopify_create_draft_order');
  const capture = byTool('shopify_capture_payment');
  const lineItem = byTool('shopify_add_order_line_item');
  const archive = byTool('shopify_archive_order');
  const shopMeta = byTool('shopify_set_metafield');

  assert.ok(draft && capture && lineItem && archive && shopMeta);
  assert.equal(capture.manualReviewRequired, true);
  assert.deepEqual(capture.config, {
    manualReviewRequired: true,
    manualReviewReasons: ['SHOPIFY_CAPTURE_SHOP_CURRENCY_REVIEW'],
  });
  assert.ok(
    result.report.warnings.some(
      w => w.code === 'SHOPIFY_CAPTURE_SHOP_CURRENCY_REVIEW' && w.nodeId === capture.id,
    ),
  );
  assert.deepEqual(result.report.manualReviewNodeIds, [capture.id]);
  assert.equal(result.report.migrationStatus, 'partial');
  assert.equal(result.report.migrationAssessment.status, 'blocked');
  assert.equal(result.report.migrationAssessment.activationBlocked, true);
  assert.deepEqual(draft.args.line_items, [{ variant_id: 'gid://shopify/ProductVariant/9001', quantity: 1 }]);
  assert.deepEqual(draft.args.shipping_address, { city: 'Austin', country_code: 'US' });
  assert.deepEqual(draft.args.customer_id, {
    $expr: 'coalesce(trigger.payload.customer.admin_graphql_api_id, str(trigger.payload.customer.id))',
  });
  assert.equal(draft.args.customer, undefined);
  assert.equal(lineItem.args.allow_duplicates, false);
  assert.equal(shopMeta.args.owner_type, undefined);
  assert.equal(shopMeta.args.owner_id, 'gid://shopify/Shop/current');

  const { sim } = await executeCodeAndSimulate(result.definition, {
    ...EVENT_META,
    payload: { id: 7701, name: '#7701', currency: 'USD', total_price: '80.00', customer: { id: 301, email: 'vip@example.com' } },
  });
  assert.equal(sim.ok, true, sim.error);
});

test('08: expanded GraphQL fields (riskLevel, paymentGatewayNames, discountCodes, shippingLines, shop.myshopifyDomain) and Bearer auth scrubbing work end-to-end', async () => {
  const raw = loadFixture('08-high-risk-http-webhook-auth.flow');
  const result = importShopifyFlow(raw, { useDefaultCommerceDescriptors: true, connectProfileSlug: 'fraud_ops' });
  await assertFullValidationParity(result);

  const branchNode = result.definition.nodes.find(n => n.type === 'branch');
  const httpNode = result.definition.nodes.find(n => n.type === 'http_request');
  assert.ok(branchNode && httpNode);
  assert.equal(branchNode.condition.op, 'or');
  assert.equal(httpNode.headers.Authorization.prefix, 'Bearer ');
  assert.match(httpNode.headers.Authorization.$secretRef, /^connect:fraud_ops\//);
  assert.equal(JSON.stringify(result.definition).includes('fraud_demo_placeholder_token_9999'), false);
  assert.ok(result.report.strippedCredentials >= 1);

  const payload = {
    id: 8801,
    name: '#8801',
    risk_level: 'HIGH',
    discount_codes: ['WELCOME10'],
    payment_gateway_names: ['shopify_payments', 'gift_card'],
    shipping_lines: [{ title: 'Express' }, { title: 'Insured' }],
    shop: { myshopify_domain: 'acme-test.myshopify.com' },
  };
  const { sim, context } = await executeCodeAndSimulate(result.definition, { ...EVENT_META, payload });
  assert.equal(sim.ok, true, sim.error);
  assert.ok(sim.steps.some(entry => entry.nodeId === httpNode.id));
  assert.equal(evaluateKernelExpr(httpNode.body.shop.$expr, context), 'acme-test.myshopify.com');
  assert.equal(evaluateKernelExpr(httpNode.body.gateways.$expr, context), 'shopify_payments,gift_card');
  assert.equal(evaluateKernelExpr(httpNode.body.shipping.$expr, context), 'Express,Insured');
});

test('09: customer post-wait refresh auto-inserts shopify_get_customer and feeds customer and company metafields', async () => {
  const raw = loadFixture('09-customer-wait-refresh-and-metafield.flow');
  const result = importShopifyFlow(raw, { useDefaultCommerceDescriptors: true });
  await assertFullValidationParity(result);

  const refreshNode = result.definition.nodes.find(n => n.type === 'refresh_entity');
  assert.ok(refreshNode);
  assert.equal(refreshNode.tool, 'shopify_get_customer');
  assert.deepEqual(refreshNode.args, {
    customer_id: { $expr: 'coalesce(trigger.payload.admin_graphql_api_id, str(trigger.payload.id))' },
  });
  assert.ok(warningCodes(result).includes('SHOPIFY_POST_WAIT_REFRESH_INSERTED'));

  const metafields = result.definition.nodes.filter(n => n.type === 'connect_tool' && n.tool === 'shopify_set_metafield');
  assert.deepEqual(metafields.map(n => n.args.owner_type), [undefined, undefined]);
  assert.deepEqual(metafields.map(n => n.args.owner_id), [
    { $expr: "coalesce(trigger.payload.admin_graphql_api_id, concat('gid://shopify/Customer/', str(trigger.payload.id)))" },
    'gid://shopify/Company/42',
  ]);

  const freshCustomer = { id: 9001, total_spent: '1499.60', tags: 'loyalty, early-adopter' };
  const { sim, context } = await executeCodeAndSimulate(
    result.definition,
    { ...EVENT_META, payload: { id: 9001, total_spent: '100.00', tags: '' } },
    { readOnlyOutputs: { [refreshNode.id]: freshCustomer } },
  );
  assert.equal(sim.ok, true, sim.error);
  assert.ok(sim.steps.some(entry => entry.nodeId === metafields[0].id));
  assert.equal(evaluateKernelExpr(metafields[0].args.value.$expr, context), 'gold-1500');
});

test('10: inventory trigger with get_product_data, get_inventory_data, hide_product, publish_product and product metafield imports and simulates', async () => {
  const raw = loadFixture('10-product-inventory-low-hide-and-notify.flow');
  const result = importShopifyFlow(raw, { useDefaultCommerceDescriptors: true });
  await assertFullValidationParity(result);

  assert.equal(result.definition.trigger.topic, 'inventory_levels/update');
  const queries = result.definition.nodes.filter(n => n.type === 'query');
  assert.deepEqual(queries.map(q => q.tool), ['shopify_get_product_data', 'shopify_get_inventory_data']);
  assert.ok(result.definition.nodes.some(n => n.type === 'connect_tool' && n.tool === 'shopify_hide_product'));
  assert.ok(result.definition.nodes.some(n => n.type === 'connect_tool' && n.tool === 'shopify_publish_product'));
  const prodMeta = result.definition.nodes.find(n => n.type === 'connect_tool' && n.tool === 'shopify_set_metafield');
  assert.equal(prodMeta.args.owner_type, undefined);
  assert.equal(prodMeta.args.owner_id, 'gid://shopify/Product/777');

  const { sim } = await executeCodeAndSimulate(result.definition, { ...EVENT_META, payload: { inventory_item_id: 111, available: 0 } });
  assert.equal(sim.ok, true, sim.error);
});

test('post-wait stale reads still fail closed when no refresh tool exists for the resource kind or when autoRefreshAfterWait is false', () => {
  const refundWaitDoc = {
    __metadata: { version: 0.1, name: 'Refund Wait Stale' },
    root: {
      steps: [
        { step_id: 't1', task_id: 'shopify::admin::refund_created', task_type: 'TRIGGER', name: 'Refund created', config_field_values: [] },
        { step_id: 'w1', task_id: 'shopify::flow::wait', task_type: 'WAIT', name: 'Wait', config_field_values: [{ config_field_id: 'duration', value: '1' }, { config_field_id: 'unit', value: 'HOURS' }] },
        { step_id: 'c1', task_id: 'shopify::flow::condition', task_type: 'CONDITION', name: 'Check note', config_field_values: [{ config_field_id: 'condition', value: '{"field":"refund.note","operator":"EQUAL_TO","value":"damaged"}' }] },
      ],
      links: [
        { from_step_id: 't1', from_port_id: 'output', to_step_id: 'w1', to_port_id: 'input' },
        { from_step_id: 'w1', from_port_id: 'output', to_step_id: 'c1', to_port_id: 'input' },
      ],
    },
  };
  const noRefreshForRefund = importShopifyFlow(refundWaitDoc, { useDefaultCommerceDescriptors: true });
  assert.equal(noRefreshForRefund.ok, false);
  assert.ok(warningCodes(noRefreshForRefund).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'));

  const disabled = importShopifyFlow(loadFixture('02-wait-48h-unfulfilled-alert.flow'), {
    useDefaultCommerceDescriptors: true,
    autoRefreshAfterWait: false,
  });
  assert.equal(disabled.ok, false);
  assert.ok(warningCodes(disabled).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'));
});

test('run_code supports plain function main(input) and rejects raw credentials in script source', async () => {
  const plainMain = importShopifyFlow(
    {
      __metadata: { version: 0.1, name: 'Plain main run_code' },
      root: {
        steps: [
          { step_id: 't1', task_id: 'shopify::admin::order_created', task_type: 'TRIGGER', name: 'Order created', config_field_values: [] },
          {
            step_id: 'rc1',
            task_id: 'shopify::flow::run_code',
            task_type: 'ACTION',
            name: 'Normalize tags',
            config_field_values: [{ config_field_id: 'code', value: 'function main(input) { return { upper: String(input.order.name || "").toUpperCase() }; }' }],
          },
        ],
        links: [{ from_step_id: 't1', from_port_id: 'output', to_step_id: 'rc1', to_port_id: 'input' }],
      },
    },
    { useDefaultCommerceDescriptors: true },
  );
  await assertFullValidationParity(plainMain);
  const codeNode = plainMain.definition.nodes.find(n => n.type === 'code');
  const out = await execCodeNode(codeNode, { trigger: { ...EVENT_META, payload: { name: 'ord-7' } } });
  assert.deepEqual(out, { upper: 'ORD-7' });

  const secret = ['sk', 'live', 'abcdefghijklmnop1234'].join('_');
  const secretCode = importShopifyFlow(
    {
      __metadata: { version: 0.1, name: 'Secret run_code' },
      root: {
        steps: [
          { step_id: 't1', task_id: 'shopify::admin::order_created', task_type: 'TRIGGER', name: 'Order created', config_field_values: [] },
          {
            step_id: 'rc1',
            task_id: 'shopify::flow::run_code',
            task_type: 'ACTION',
            name: 'Bad code',
            config_field_values: [{ config_field_id: 'code', value: `export default function main() { return { key: "${secret}" }; }` }],
          },
        ],
        links: [{ from_step_id: 't1', from_port_id: 'output', to_step_id: 'rc1', to_port_id: 'input' }],
      },
    },
    { useDefaultCommerceDescriptors: true },
  );
  assert.equal(secretCode.ok, false);
  assert.ok(warningCodes(secretCode).includes('SHOPIFY_RUN_CODE_CONTAINS_SECRET'));
  assert.equal(JSON.stringify(secretCode.definition).includes(secret), false);
});

test('real Shopify .flow foreach/loop port variants and send_admin_api_request mutation_name+mutation_input import cleanly', async () => {
  for (const bodyPort of ['foreach', 'loop', 'do']) {
    const result = importShopifyFlow(
      {
        __metadata: { version: 0.1, name: `Loop via ${bodyPort}` },
        root: {
          steps: [
            { step_id: 't1', task_id: 'shopify::admin::order_created', task_type: 'TRIGGER', name: 'Order created', config_field_values: [] },
            {
              step_id: 'l1',
              task_id: 'shopify::flow::for_each',
              task_type: 'ACTION',
              name: 'Each line item',
              config_field_values: [
                { config_field_id: 'list', value: 'order.lineItems' },
                { config_field_id: 'variable', value: 'item' },
              ],
            },
            {
              step_id: 'a1',
              task_id: 'shopify::admin::send_admin_api_request',
              task_type: 'ACTION',
              name: 'Update line metafield',
              config_field_values: [
                { config_field_id: 'mutation_name', value: 'metafieldsSet' },
                { config_field_id: 'mutation_input', value: '{"sku":"{{ item.sku | upcase }}"}' },
              ],
            },
            {
              step_id: 'a2',
              task_id: 'shopify::admin::archive_order',
              task_type: 'ACTION',
              name: 'Archive after loop',
              config_field_values: [],
            },
          ],
          links: [
            { from_step_id: 't1', from_port_id: 'output', to_step_id: 'l1', to_port_id: 'input' },
            { from_step_id: 'l1', from_port_id: bodyPort, to_step_id: 'a1', to_port_id: 'input' },
            { from_step_id: 'l1', from_port_id: 'done', to_step_id: 'a2', to_port_id: 'input' },
          ],
        },
      },
      { useDefaultCommerceDescriptors: true },
    );
    await assertFullValidationParity(result);
    const loopNode = result.definition.nodes.find(n => n.type === 'for_each');
    assert.ok(loopNode, bodyPort);
    const gqlBodyNode = loopNode.body.nodes.find(n => n.type === 'connect_tool' && n.tool === 'shopify_graphql_request');
    assert.ok(gqlBodyNode, bodyPort);
    assert.match(gqlBodyNode.args.query, /mutation metafieldsSet/);
    assert.equal(gqlBodyNode.args.mutation_name, undefined);
    assert.equal(gqlBodyNode.args.api_version, undefined);
    const liquidHelper = loopNode.body.nodes.find(n => n.type === 'code');
    assert.ok(liquidHelper, bodyPort);
    const rendered = await execCodeNode(liquidHelper, { trigger: EVENT_META, loop: { item: { sku: 'abc-1' } } });
    assert.deepEqual(rendered, { value: 'ABC-1' });
  }
});

test('send_admin_api_request HTTP fallback defaults to Shopify Admin API 2026-10 and preserves explicit api_version', async () => {
  const buildFlow = apiVersion => ({
    __metadata: { version: 0.1, name: apiVersion ? `Admin API ${apiVersion}` : 'Admin API default version' },
    root: {
      steps: [
        { step_id: 't1', task_id: 'shopify::admin::order_created', task_type: 'TRIGGER', name: 'Order created', config_field_values: [] },
        {
          step_id: 'a1',
          task_id: 'shopify::admin::send_admin_api_request',
          task_type: 'ACTION',
          name: 'Tag via Admin API',
          config_field_values: [
            {
              config_field_id: 'mutation',
              value: 'mutation tagsAdd($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { field message } } }',
            },
            {
              config_field_id: 'variables',
              value: '{"id":"gid://shopify/Order/{{ order.legacyResourceId }}","tags":["vip"]}',
            },
            ...(apiVersion ? [{ config_field_id: 'api_version', value: apiVersion }] : []),
          ],
        },
      ],
      links: [{ from_step_id: 't1', from_port_id: 'output', to_step_id: 'a1', to_port_id: 'input' }],
    },
  });

  const withoutVersion = importShopifyFlow(buildFlow(undefined));
  await assertFullValidationParity(withoutVersion);
  const defaultHttp = withoutVersion.definition.nodes.find(n => n.type === 'http_request');
  assert.ok(defaultHttp);
  assert.equal(defaultHttp.method, 'POST');
  assert.equal(defaultHttp.url, 'https://store.myshopify.com/admin/api/2026-10/graphql.json');
  assert.deepEqual(defaultHttp.headers['X-Shopify-Access-Token'], { $secretRef: 'connect:default/shopify_admin_api_token' });
  assert.ok(warningCodes(withoutVersion).includes('SHOPIFY_ADMIN_API_HTTP_FALLBACK'));

  const withExplicitVersion = importShopifyFlow(buildFlow('2025-07'));
  await assertFullValidationParity(withExplicitVersion);
  const explicitHttp = withExplicitVersion.definition.nodes.find(n => n.type === 'http_request');
  assert.ok(explicitHttp);
  assert.equal(explicitHttp.method, 'POST');
  assert.equal(explicitHttp.url, 'https://store.myshopify.com/admin/api/2025-07/graphql.json');
  assert.ok(warningCodes(withExplicitVersion).includes('SHOPIFY_ADMIN_API_HTTP_FALLBACK'));
});

test('all real Shopify .flow fixtures validate strictly against top25.ts schemas for shopify_set_metafield, shopify_create_draft_order, and slack_post_message', async () => {
  const str = maxLength => ({ type: 'string', minLength: 1, maxLength });
  const int = (minimum = 0) => ({ type: 'integer', minimum });
  const bool = () => ({ type: 'boolean' });
  const strictObj = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
  const strictSchemas = {
    shopify_set_metafield: strictObj(
      { owner_id: str(128), namespace: str(64), key: str(64), type: str(64), value: str(8000) },
      ['owner_id', 'namespace', 'key', 'type', 'value'],
    ),
    shopify_create_draft_order: strictObj(
      {
        email: str(254),
        customer_id: str(128),
        note: str(4000),
        tags: { type: 'array', items: str(64), maxItems: 50 },
        line_items: {
          type: 'array',
          items: {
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
          maxItems: 250,
        },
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
        custom_attributes: {
          type: 'array',
          items: strictObj({ key: str(128), value: { type: 'string', maxLength: 2000 } }, ['key', 'value']),
          maxItems: 100,
        },
      },
      [],
    ),
    slack_post_message: strictObj({ channel: str(64), text: str(4000), thread_ts: str(64) }, ['channel', 'text']),
    shopify_graphql_request: strictObj({ query: str(16000), variables: { type: 'object', additionalProperties: true } }, ['query']),
  };
  const strictDescriptors = DEFAULT_COMMERCE_TOOL_DESCRIPTORS.map(desc =>
    Object.hasOwn(strictSchemas, desc.name)
      ? { ...desc, inputSchema: strictSchemas[desc.name] }
      : desc,
  );
  const fixtures = [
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
  ];
  for (const name of fixtures) {
    const result = importShopifyFlow(loadFixture(name), { toolDescriptors: strictDescriptors });
    assert.equal(result.ok, true, `${name}: ${JSON.stringify(result.report.validation.findings)}`);
    const ts = validateFlowDefinition(result.definition, {
      strict: true,
      toolSchemasByProfile: new Map([['default', new Map(strictDescriptors.map(desc => [desc.name, { ...desc, inputSchema: desc.inputSchema ?? {} }]))]]),
    });
    assert.deepEqual(ts.findings.filter(f => f.severity === 'error'), [], `${name}: ${JSON.stringify(ts.findings)}`);
    const wasm = await wasmValidateFlow(result.definition);
    assert.equal(wasm.valid, true, `${name}: ${JSON.stringify(wasm.errors)}`);
  }
});

test('02 real shopify_get_order output shape: 48h unfulfilled SLA alert runs on unfulfilled, skips on fulfilled, and uses refreshed total_price/note/tags', async () => {
  const raw = loadFixture('02-wait-48h-unfulfilled-alert.flow');
  const result = importShopifyFlow(raw, { useDefaultCommerceDescriptors: true });
  await assertFullValidationParity(result);

  const refreshNode = result.definition.nodes.find(n => n.type === 'refresh_entity');
  const branchNode = result.definition.nodes.find(n => n.type === 'branch');
  const slackNode = result.definition.nodes.find(n => n.type === 'connect_tool' && n.tool === 'slack_post_message');
  const metaNode = result.definition.nodes.find(n => n.type === 'connect_tool' && n.tool === 'shopify_set_metafield');
  assert.ok(refreshNode && branchNode && slackNode && metaNode);

  // Pre-wait webhook payload has stale total_price, tags, and note that change during the 48h wait.
  const staleTriggerPayload = {
    ...EVENT_META,
    payload: {
      id: 101,
      name: '#101',
      fulfillment_status: null,
      total_price: '120.00',
      tags: 'stale-tag',
      note: 'Original stale note',
    },
  };

  // Exact real shopify_get_order connector output shape.
  const realUnfulfilledOrder = {
    order_id: '101',
    order_number: '#101',
    total_cents: 78500,
    total_price: '785.00',
    currency: 'USD',
    fulfillment_status: 'unfulfilled',
    display_fulfillment_status: 'UNFULFILLED',
    financial_status: 'paid',
    tags: ['vip'],
    note: 'Rush shipping',
    email: 'buyer@shop.test',
    customer_id: '501',
    fulfillment_orders: [{ id: 'gid://shopify/FulfillmentOrder/1', status: 'OPEN' }],
  };

  // (a) & (c) Positive case: fulfillment_status='unfulfilled' evaluates true, executes Slack & metafield with refreshed values.
  const positive = await executeCodeAndSimulate(result.definition, staleTriggerPayload, {
    readOnlyOutputs: { [refreshNode.id]: realUnfulfilledOrder },
  });
  assert.equal(positive.sim.ok, true, positive.sim.error);
  const posBranch = positive.sim.steps.find(entry => entry.nodeId === branchNode.id);
  const posSlack = positive.sim.steps.find(entry => entry.nodeId === slackNode.id);
  const posMeta = positive.sim.steps.find(entry => entry.nodeId === metaNode.id);
  assert.equal(posBranch?.output?.result, true);
  assert.ok(posSlack, 'expected Slack escalation step to execute when refreshed order is unfulfilled');
  assert.ok(posMeta, 'expected metafield update step to execute when refreshed order is unfulfilled');
  assert.equal(
    posSlack.output.args.text,
    'Order #101 ($785.00) still unfulfilled after 48h. Tags: vip',
  );
  assert.equal(posSlack.output.args.text.includes('120.00'), false);
  assert.equal(posSlack.output.args.text.includes('stale-tag'), false);
  assert.equal(posMeta.output.args.owner_id, 'gid://shopify/Order/101');
  assert.equal(posMeta.output.args.value, 'breached:Rush shipping');
  assert.equal(posMeta.output.args.value.includes('Original stale note'), false);

  // Also verify direct simulateFlowDryRun (without pre-pinning presence code nodes) routes true for 'unfulfilled'
  // and false for 'fulfilled' via onReadOnlyTool.
  const directPositive = await simulateFlowDryRun(result.definition, {
    strictKernelExpr: true,
    triggerPayload: staleTriggerPayload,
    onReadOnlyTool: async node => (node.id === refreshNode.id ? realUnfulfilledOrder : { ok: true }),
  });
  assert.equal(directPositive.ok, true, directPositive.error);
  assert.equal(directPositive.steps.find(entry => entry.nodeId === branchNode.id)?.output?.result, true);
  assert.ok(directPositive.steps.some(entry => entry.nodeId === slackNode.id));
  assert.ok(directPositive.steps.some(entry => entry.nodeId === metaNode.id));

  // (b) Negative case: fulfillment_status='fulfilled' evaluates false, neither Slack nor metafield executes.
  const realFulfilledOrder = {
    ...realUnfulfilledOrder,
    fulfillment_status: 'fulfilled',
    display_fulfillment_status: 'FULFILLED',
    fulfillment_orders: [{ id: 'gid://shopify/FulfillmentOrder/1', status: 'CLOSED' }],
  };
  const negative = await executeCodeAndSimulate(result.definition, staleTriggerPayload, {
    readOnlyOutputs: { [refreshNode.id]: realFulfilledOrder },
  });
  assert.equal(negative.sim.ok, true, negative.sim.error);
  assert.equal(negative.sim.steps.find(entry => entry.nodeId === branchNode.id)?.output?.result, false);
  assert.equal(negative.sim.steps.some(entry => entry.nodeId === slackNode.id), false);
  assert.equal(negative.sim.steps.some(entry => entry.nodeId === metaNode.id), false);

  // Missing fulfillment_status fails closed and executes neither Slack nor metafield.
  const { fulfillment_status: _omitted, ...missingStatusOrder } = realUnfulfilledOrder;
  const missing = await executeCodeAndSimulate(result.definition, staleTriggerPayload, {
    readOnlyOutputs: { [refreshNode.id]: missingStatusOrder },
  });
  assert.equal(missing.sim.ok, true, missing.sim.error);
  assert.equal(missing.sim.steps.find(entry => entry.nodeId === branchNode.id)?.output?.result, false);
  assert.equal(missing.sim.steps.some(entry => entry.nodeId === slackNode.id), false);
  assert.equal(missing.sim.steps.some(entry => entry.nodeId === metaNode.id), false);
});

test('09 real shopify_get_customer output shape: post-wait customer refresh evaluates total_spent, orders_count, tags accurately', async () => {
  const raw = loadFixture('09-customer-wait-refresh-and-metafield.flow');
  const result = importShopifyFlow(raw, { useDefaultCommerceDescriptors: true });
  await assertFullValidationParity(result);

  const refreshNode = result.definition.nodes.find(n => n.type === 'refresh_entity');
  const branchNode = result.definition.nodes.find(n => n.type === 'branch');
  const metafields = result.definition.nodes.filter(n => n.type === 'connect_tool' && n.tool === 'shopify_set_metafield');
  assert.ok(refreshNode && branchNode && metafields.length === 2);

  const staleTriggerPayload = {
    ...EVENT_META,
    payload: {
      id: 9001,
      email: 'stale@shop.test',
      total_spent: '50.00',
      orders_count: 1,
      tags: '',
    },
  };

  // Exact real shopify_get_customer connector output shape.
  const realCustomerGold = {
    customer_id: '9001',
    email: 'ada@shop.test',
    first_name: 'Ada',
    last_name: 'Lovelace',
    state: 'enabled',
    tags: ['loyalty', 'early-adopter'],
    orders_count: 14,
    total_spent: '1499.60',
    currency: 'USD',
    email_marketing_consent: { state: 'subscribed', opt_in_level: 'single_opt_in' },
  };

  const positive = await executeCodeAndSimulate(result.definition, staleTriggerPayload, {
    readOnlyOutputs: { [refreshNode.id]: realCustomerGold },
  });
  assert.equal(positive.sim.ok, true, positive.sim.error);
  assert.equal(positive.sim.steps.find(entry => entry.nodeId === branchNode.id)?.output?.result, true);
  const custMetaStep = positive.sim.steps.find(entry => entry.nodeId === metafields[0].id);
  const companyMetaStep = positive.sim.steps.find(entry => entry.nodeId === metafields[1].id);
  assert.ok(custMetaStep && companyMetaStep);
  assert.equal(custMetaStep.output.args.owner_id, 'gid://shopify/Customer/9001');
  assert.equal(custMetaStep.output.args.value, 'gold-1500');
  assert.equal(companyMetaStep.output.args.owner_id, 'gid://shopify/Company/42');
  assert.equal(companyMetaStep.output.args.value, 'gold');

  // Below spend threshold -> branch false, neither metafield executes.
  const belowSpend = await executeCodeAndSimulate(result.definition, staleTriggerPayload, {
    readOnlyOutputs: { [refreshNode.id]: { ...realCustomerGold, total_spent: '420.00', orders_count: 3 } },
  });
  assert.equal(belowSpend.sim.ok, true, belowSpend.sim.error);
  assert.equal(belowSpend.sim.steps.find(entry => entry.nodeId === branchNode.id)?.output?.result, false);
  assert.equal(belowSpend.sim.steps.some(entry => entry.nodeId === metafields[0].id), false);
  assert.equal(belowSpend.sim.steps.some(entry => entry.nodeId === metafields[1].id), false);

  // Missing loyalty tag -> branch false, neither metafield executes.
  const missingTag = await executeCodeAndSimulate(result.definition, staleTriggerPayload, {
    readOnlyOutputs: { [refreshNode.id]: { ...realCustomerGold, tags: ['newsletter'] } },
  });
  assert.equal(missingTag.sim.ok, true, missingTag.sim.error);
  assert.equal(missingTag.sim.steps.find(entry => entry.nodeId === branchNode.id)?.output?.result, false);
  assert.equal(missingTag.sim.steps.some(entry => entry.nodeId === metafields[0].id), false);

  // Also test post-wait customer condition reading orders_count + state + tags + total_spent.
  const ordersCountFlow = importShopifyFlow(
    {
      __metadata: { version: 0.1, name: 'Customer Orders Count Post-Wait' },
      root: {
        steps: [
          { step_id: 't1', task_id: 'shopify::admin::customer_updated', task_type: 'TRIGGER', name: 'Customer updated', config_field_values: [] },
          { step_id: 'w1', task_id: 'shopify::flow::wait', task_type: 'WAIT', name: 'Wait 12h', config_field_values: [{ config_field_id: 'duration', value: '12' }, { config_field_id: 'unit', value: 'HOURS' }] },
          {
            step_id: 'c1',
            task_id: 'shopify::flow::condition',
            task_type: 'CONDITION',
            name: 'Repeat buyer',
            config_field_values: [
              {
                config_field_id: 'condition',
                value: JSON.stringify({
                  operator: 'AND',
                  conditions: [
                    { field: 'customer.numberOfOrders', operator: 'GREATER_THAN_OR_EQUAL_TO', value: 10 },
                    { field: 'customer.state', operator: 'EQUAL_TO', value: 'ENABLED' },
                    { field: 'customer.tags', operator: 'INCLUDES', value: 'loyalty' },
                  ],
                }),
              },
            ],
          },
          {
            step_id: 'a1',
            task_id: 'slack::send_slack_message',
            task_type: 'ACTION',
            name: 'Notify VIP desk',
            config_field_values: [
              { config_field_id: 'channel', value: '#vip' },
              { config_field_id: 'message', value: 'VIP {{ customer.firstName }} has {{ customer.ordersCount }} orders (${{ customer.totalSpent }})' },
            ],
          },
        ],
        links: [
          { from_step_id: 't1', from_port_id: 'output', to_step_id: 'w1', to_port_id: 'input' },
          { from_step_id: 'w1', from_port_id: 'output', to_step_id: 'c1', to_port_id: 'input' },
          { from_step_id: 'c1', from_port_id: 'then', to_step_id: 'a1', to_port_id: 'input' },
        ],
      },
    },
    { useDefaultCommerceDescriptors: true },
  );
  await assertFullValidationParity(ordersCountFlow);
  const custRefresh = ordersCountFlow.definition.nodes.find(n => n.type === 'refresh_entity');
  const custSlack = ordersCountFlow.definition.nodes.find(n => n.type === 'connect_tool' && n.tool === 'slack_post_message');
  assert.ok(custRefresh && custSlack);

  const repeatHit = await executeCodeAndSimulate(ordersCountFlow.definition, staleTriggerPayload, {
    readOnlyOutputs: { [custRefresh.id]: realCustomerGold },
  });
  assert.equal(repeatHit.sim.ok, true, repeatHit.sim.error);
  const repeatSlack = repeatHit.sim.steps.find(entry => entry.nodeId === custSlack.id);
  assert.ok(repeatSlack);
  assert.equal(repeatSlack.output.args.text, 'VIP Ada has 14 orders ($1499.60)');

  const repeatMiss = await executeCodeAndSimulate(ordersCountFlow.definition, staleTriggerPayload, {
    readOnlyOutputs: { [custRefresh.id]: { ...realCustomerGold, orders_count: 2 } },
  });
  assert.equal(repeatMiss.sim.ok, true, repeatMiss.sim.error);
  assert.equal(repeatMiss.sim.steps.some(entry => entry.nodeId === custSlack.id), false);
});

test('fulfillment_status enum normalization handles UNFULFILLED, != UNFULFILLED, PARTIALLY_FULFILLED, ON_HOLD, IN_PROGRESS, RESTOCKED, and IS_ONE_OF across refreshed and webhook outputs', async () => {
  const buildPostWaitStatusFlow = (operator, value) =>
    importShopifyFlow(
      {
        __metadata: { version: 0.1, name: `Status ${operator} ${JSON.stringify(value)}` },
        root: {
          steps: [
            { step_id: 't1', task_id: 'shopify::admin::order_created', task_type: 'TRIGGER', name: 'Order created', config_field_values: [] },
            { step_id: 'w1', task_id: 'shopify::flow::wait', task_type: 'WAIT', name: 'Wait 1h', config_field_values: [{ config_field_id: 'duration', value: '1' }, { config_field_id: 'unit', value: 'HOURS' }] },
            {
              step_id: 'c1',
              task_id: 'shopify::flow::condition',
              task_type: 'CONDITION',
              name: 'Check status',
              config_field_values: [
                { config_field_id: 'condition', value: JSON.stringify({ field: 'order.displayFulfillmentStatus', operator, value }) },
              ],
            },
            {
              step_id: 'a1',
              task_id: 'slack::send_slack_message',
              task_type: 'ACTION',
              name: 'Notify',
              config_field_values: [
                { config_field_id: 'channel', value: '#ops' },
                { config_field_id: 'message', value: 'Matched' },
              ],
            },
          ],
          links: [
            { from_step_id: 't1', from_port_id: 'output', to_step_id: 'w1', to_port_id: 'input' },
            { from_step_id: 'w1', from_port_id: 'output', to_step_id: 'c1', to_port_id: 'input' },
            { from_step_id: 'c1', from_port_id: 'then', to_step_id: 'a1', to_port_id: 'input' },
          ],
        },
      },
      { useDefaultCommerceDescriptors: true },
    );

  const checkStatus = async (imported, refreshedOutput) => {
    const refreshNode = imported.definition.nodes.find(n => n.type === 'refresh_entity');
    const slackNode = imported.definition.nodes.find(n => n.type === 'connect_tool' && n.tool === 'slack_post_message');
    const { sim } = await executeCodeAndSimulate(
      imported.definition,
      { ...EVENT_META, payload: { id: 101, name: '#101', fulfillment_status: null } },
      { readOnlyOutputs: { [refreshNode.id]: refreshedOutput } },
    );
    assert.equal(sim.ok, true, sim.error);
    return sim.steps.some(entry => entry.nodeId === slackNode.id);
  };

  // != UNFULFILLED must reject both 'unfulfilled' AND null AND missing, and accept 'fulfilled' / 'partial' / 'on_hold' / 'in_progress'.
  const neqUnfulfilled = buildPostWaitStatusFlow('NOT_EQUAL_TO', 'UNFULFILLED');
  await assertFullValidationParity(neqUnfulfilled);
  assert.equal(await checkStatus(neqUnfulfilled, { order_id: '101', fulfillment_status: 'fulfilled' }), true);
  assert.equal(await checkStatus(neqUnfulfilled, { order_id: '101', fulfillment_status: 'partial' }), true);
  assert.equal(await checkStatus(neqUnfulfilled, { order_id: '101', fulfillment_status: 'on_hold' }), true);
  assert.equal(await checkStatus(neqUnfulfilled, { order_id: '101', fulfillment_status: 'unfulfilled' }), false);
  assert.equal(await checkStatus(neqUnfulfilled, { order_id: '101', fulfillment_status: null }), false);
  assert.equal(await checkStatus(neqUnfulfilled, { order_id: '101' }), false);

  // Normalized enum comparisons for FULFILLED, PARTIALLY_FULFILLED, ON_HOLD, IN_PROGRESS, RESTOCKED.
  for (const [graphqlEnum, connectorValue] of [
    ['FULFILLED', 'fulfilled'],
    ['PARTIALLY_FULFILLED', 'partial'],
    ['ON_HOLD', 'on_hold'],
    ['IN_PROGRESS', 'in_progress'],
    ['RESTOCKED', 'restocked'],
  ]) {
    const imported = buildPostWaitStatusFlow('EQUAL_TO', graphqlEnum);
    await assertFullValidationParity(imported);
    assert.equal(await checkStatus(imported, { order_id: '101', fulfillment_status: connectorValue }), true, graphqlEnum);
    assert.equal(await checkStatus(imported, { order_id: '101', fulfillment_status: 'unfulfilled' }), false, graphqlEnum);
  }

  // IS_ONE_OF / IS_NOT_ONE_OF including UNFULFILLED matches both 'unfulfilled' and null while failing closed when missing.
  const oneOf = buildPostWaitStatusFlow('IS_ONE_OF', ['UNFULFILLED', 'ON_HOLD']);
  await assertFullValidationParity(oneOf);
  assert.equal(await checkStatus(oneOf, { order_id: '101', fulfillment_status: 'unfulfilled' }), true);
  assert.equal(await checkStatus(oneOf, { order_id: '101', fulfillment_status: null }), true);
  assert.equal(await checkStatus(oneOf, { order_id: '101', fulfillment_status: 'on_hold' }), true);
  assert.equal(await checkStatus(oneOf, { order_id: '101', fulfillment_status: 'fulfilled' }), false);
  assert.equal(await checkStatus(oneOf, { order_id: '101' }), false);

  const notOneOf = buildPostWaitStatusFlow('IS_NOT_ONE_OF', ['UNFULFILLED', 'ON_HOLD']);
  await assertFullValidationParity(notOneOf);
  assert.equal(await checkStatus(notOneOf, { order_id: '101', fulfillment_status: 'fulfilled' }), true);
  assert.equal(await checkStatus(notOneOf, { order_id: '101', fulfillment_status: 'unfulfilled' }), false);
  assert.equal(await checkStatus(notOneOf, { order_id: '101', fulfillment_status: null }), false);
  assert.equal(await checkStatus(notOneOf, { order_id: '101', fulfillment_status: 'on_hold' }), false);
  assert.equal(await checkStatus(notOneOf, { order_id: '101' }), false);

  // Negated NOT (fulfillment_status != UNFULFILLED) hoists presence guard and fails closed when field is missing.
  const notNeqUnfulfilled = importShopifyFlow(
    {
      __metadata: { version: 0.1, name: 'NOT NEQ UNFULFILLED' },
      root: {
        steps: [
          { step_id: 't1', task_id: 'shopify::admin::order_created', task_type: 'TRIGGER', name: 'Order created', config_field_values: [] },
          { step_id: 'w1', task_id: 'shopify::flow::wait', task_type: 'WAIT', name: 'Wait 1h', config_field_values: [{ config_field_id: 'duration', value: '1' }, { config_field_id: 'unit', value: 'HOURS' }] },
          {
            step_id: 'c1',
            task_id: 'shopify::flow::condition',
            task_type: 'CONDITION',
            name: 'Negated check',
            config_field_values: [
              {
                config_field_id: 'condition',
                value: JSON.stringify({
                  combinator: 'NOT',
                  conditions: [{ field: 'order.displayFulfillmentStatus', operator: 'NOT_EQUAL_TO', value: 'UNFULFILLED' }],
                }),
              },
            ],
          },
          {
            step_id: 'a1',
            task_id: 'slack::send_slack_message',
            task_type: 'ACTION',
            name: 'Notify',
            config_field_values: [
              { config_field_id: 'channel', value: '#ops' },
              { config_field_id: 'message', value: 'Still unfulfilled' },
            ],
          },
        ],
        links: [
          { from_step_id: 't1', from_port_id: 'output', to_step_id: 'w1', to_port_id: 'input' },
          { from_step_id: 'w1', from_port_id: 'output', to_step_id: 'c1', to_port_id: 'input' },
          { from_step_id: 'c1', from_port_id: 'then', to_step_id: 'a1', to_port_id: 'input' },
        ],
      },
    },
    { useDefaultCommerceDescriptors: true },
  );
  await assertFullValidationParity(notNeqUnfulfilled);
  assert.equal(await checkStatus(notNeqUnfulfilled, { order_id: '101', fulfillment_status: 'unfulfilled' }), true);
  assert.equal(await checkStatus(notNeqUnfulfilled, { order_id: '101', fulfillment_status: null }), true);
  assert.equal(await checkStatus(notNeqUnfulfilled, { order_id: '101', fulfillment_status: 'fulfilled' }), false);
  assert.equal(await checkStatus(notNeqUnfulfilled, { order_id: '101' }), false);

  // Raw pre-wait webhook payloads also match BOTH 'unfulfilled' and null for UNFULFILLED.
  const rawWebhookUnfulfilled = importShopifyFlow(
    {
      __metadata: { version: 0.1, name: 'Webhook UNFULFILLED' },
      root: {
        steps: [
          { step_id: 't1', task_id: 'shopify::admin::order_created', task_type: 'TRIGGER', name: 'Order created', config_field_values: [] },
          {
            step_id: 'c1',
            task_id: 'shopify::flow::condition',
            task_type: 'CONDITION',
            name: 'Unfulfilled webhook',
            config_field_values: [
              { config_field_id: 'condition', value: JSON.stringify({ field: 'order.displayFulfillmentStatus', operator: 'EQUAL_TO', value: 'UNFULFILLED' }) },
            ],
          },
          {
            step_id: 'a1',
            task_id: 'slack::send_slack_message',
            task_type: 'ACTION',
            name: 'Notify',
            config_field_values: [
              { config_field_id: 'channel', value: '#ops' },
              { config_field_id: 'message', value: 'Webhook unfulfilled' },
            ],
          },
        ],
        links: [
          { from_step_id: 't1', from_port_id: 'output', to_step_id: 'c1', to_port_id: 'input' },
          { from_step_id: 'c1', from_port_id: 'then', to_step_id: 'a1', to_port_id: 'input' },
        ],
      },
    },
    { useDefaultCommerceDescriptors: true },
  );
  await assertFullValidationParity(rawWebhookUnfulfilled);
  const webhookSlack = rawWebhookUnfulfilled.definition.nodes.find(n => n.type === 'connect_tool' && n.tool === 'slack_post_message');
  for (const [payload, expected] of [
    [{ id: 101, fulfillment_status: 'unfulfilled' }, true],
    [{ id: 101, fulfillment_status: null }, true],
    [{ id: 101, fulfillment_status: 'fulfilled' }, false],
    [{ id: 101 }, false],
  ]) {
    const { sim } = await executeCodeAndSimulate(rawWebhookUnfulfilled.definition, { ...EVENT_META, payload });
    assert.equal(sim.ok, true, sim.error);
    assert.equal(sim.steps.some(entry => entry.nodeId === webhookSlack.id), expected, JSON.stringify(payload));
  }
});

test('authoritative refreshed resource contract blocks post-wait order/customer fields missing from shopify_get_order / shopify_get_customer', () => {
  assert.deepEqual([...SHOPIFY_REFRESHED_RESOURCE_FIELDS.shopify_get_order].sort(), [
    'currency',
    'customer_id',
    'display_fulfillment_status',
    'email',
    'financial_status',
    'fulfillment_orders',
    'fulfillment_status',
    'note',
    'order_id',
    'order_number',
    'tags',
    'total_cents',
    'total_price',
  ]);
  assert.deepEqual([...SHOPIFY_REFRESHED_RESOURCE_FIELDS.shopify_get_customer].sort(), [
    'currency',
    'customer_id',
    'email',
    'email_marketing_consent',
    'first_name',
    'last_name',
    'orders_count',
    'state',
    'tags',
    'total_spent',
  ]);

  // Post-wait order condition reading cancelledAt (not returned by shopify_get_order) fails closed instead of reading undefined.
  const unrefreshedOrderCondition = importShopifyFlow(
    {
      __metadata: { version: 0.1, name: 'Unrefreshed Order Field Condition' },
      root: {
        steps: [
          { step_id: 't1', task_id: 'shopify::admin::order_created', task_type: 'TRIGGER', name: 'Order created', config_field_values: [] },
          { step_id: 'w1', task_id: 'shopify::flow::wait', task_type: 'WAIT', name: 'Wait 48h', config_field_values: [{ config_field_id: 'duration', value: '48' }, { config_field_id: 'unit', value: 'HOURS' }] },
          { step_id: 'c1', task_id: 'shopify::flow::condition', task_type: 'CONDITION', name: 'Not cancelled', config_field_values: [{ config_field_id: 'condition', value: '{"field":"order.cancelledAt","operator":"IS_EMPTY"}' }] },
          { step_id: 'a1', task_id: 'slack::send_slack_message', task_type: 'ACTION', name: 'Notify', config_field_values: [{ config_field_id: 'channel', value: '#ops' }, { config_field_id: 'message', value: 'Active order' }] },
        ],
        links: [
          { from_step_id: 't1', from_port_id: 'output', to_step_id: 'w1', to_port_id: 'input' },
          { from_step_id: 'w1', from_port_id: 'output', to_step_id: 'c1', to_port_id: 'input' },
          { from_step_id: 'c1', from_port_id: 'then', to_step_id: 'a1', to_port_id: 'input' },
        ],
      },
    },
    { useDefaultCommerceDescriptors: true },
  );
  assert.equal(unrefreshedOrderCondition.ok, false);
  assert.ok(warningCodes(unrefreshedOrderCondition).includes('SHOPIFY_POST_WAIT_UNREFRESHED_FIELD'));
  assert.equal(warningCodes(unrefreshedOrderCondition).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'), false);
  assert.equal(unrefreshedOrderCondition.definition.nodes.some(n => n.type === 'refresh_entity'), false);
  assert.equal(JSON.stringify(unrefreshedOrderCondition.definition).includes('cancelled_at'), false);
  assert.equal(unrefreshedOrderCondition.definition.nodes.some(n => n.type === 'connect_tool'), false);

  // Post-wait order template reading shippingAddress.city (not returned by shopify_get_order) fails closed.
  const unrefreshedOrderTemplate = importShopifyFlow(
    {
      __metadata: { version: 0.1, name: 'Unrefreshed Order Field Template' },
      root: {
        steps: [
          { step_id: 't1', task_id: 'shopify::admin::order_created', task_type: 'TRIGGER', name: 'Order created', config_field_values: [] },
          { step_id: 'w1', task_id: 'shopify::flow::wait', task_type: 'WAIT', name: 'Wait 48h', config_field_values: [{ config_field_id: 'duration', value: '48' }, { config_field_id: 'unit', value: 'HOURS' }] },
          { step_id: 'a1', task_id: 'slack::send_slack_message', task_type: 'ACTION', name: 'Send city', config_field_values: [{ config_field_id: 'channel', value: '#ops' }, { config_field_id: 'message', value: 'City: {{ order.shippingAddress.city | upcase }}' }] },
        ],
        links: [
          { from_step_id: 't1', from_port_id: 'output', to_step_id: 'w1', to_port_id: 'input' },
          { from_step_id: 'w1', from_port_id: 'output', to_step_id: 'a1', to_port_id: 'input' },
        ],
      },
    },
    { useDefaultCommerceDescriptors: true },
  );
  assert.equal(unrefreshedOrderTemplate.ok, false);
  assert.ok(warningCodes(unrefreshedOrderTemplate).includes('SHOPIFY_POST_WAIT_UNREFRESHED_FIELD'));
  assert.equal(JSON.stringify(unrefreshedOrderTemplate.definition).includes('shipping_address'), false);

  // Post-wait customer template reading customer.phone (not returned by shopify_get_customer) fails closed.
  const unrefreshedCustomerTemplate = importShopifyFlow(
    {
      __metadata: { version: 0.1, name: 'Unrefreshed Customer Field Template' },
      root: {
        steps: [
          { step_id: 't1', task_id: 'shopify::admin::customer_updated', task_type: 'TRIGGER', name: 'Customer updated', config_field_values: [] },
          { step_id: 'w1', task_id: 'shopify::flow::wait', task_type: 'WAIT', name: 'Wait 24h', config_field_values: [{ config_field_id: 'duration', value: '24' }, { config_field_id: 'unit', value: 'HOURS' }] },
          { step_id: 'a1', task_id: 'slack::send_slack_message', task_type: 'ACTION', name: 'Call customer', config_field_values: [{ config_field_id: 'channel', value: '#ops' }, { config_field_id: 'message', value: 'Phone: {{ customer.phone }}' }] },
        ],
        links: [
          { from_step_id: 't1', from_port_id: 'output', to_step_id: 'w1', to_port_id: 'input' },
          { from_step_id: 'w1', from_port_id: 'output', to_step_id: 'a1', to_port_id: 'input' },
        ],
      },
    },
    { useDefaultCommerceDescriptors: true },
  );
  assert.equal(unrefreshedCustomerTemplate.ok, false);
  assert.ok(warningCodes(unrefreshedCustomerTemplate).includes('SHOPIFY_POST_WAIT_UNREFRESHED_FIELD'));
  assert.equal(JSON.stringify(unrefreshedCustomerTemplate.definition).includes('phone'), false);
});

const ALL_REAL_FIXTURES = [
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
];

function buildCanonicalShopify26Descriptors() {
  const str = maxLength => ({ type: 'string', minLength: 1, maxLength });
  const int = (minimum = 0) => ({ type: 'integer', minimum });
  const bool = () => ({ type: 'boolean' });
  const arr = (items, maxItems = 100) => ({ type: 'array', items, maxItems });
  const strictObj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

  const makeTop25StyleDescriptor = (name, sideEffects, inputSchema) => ({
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

  // 18 existing Shopify Admin tools with strict closed input schemas
  const existing18Shopify = [
    makeTop25StyleDescriptor('shopify_get_order', 'none', strictObj({ order_id: str(64) }, ['order_id'])),
    makeTop25StyleDescriptor('shopify_list_orders', 'none', strictObj({ cursor: str(256), limit: int(1), status: str(32) }, [])),
    makeTop25StyleDescriptor('shopify_add_order_tag', 'idempotent', strictObj({ order_id: str(64), tag: str(64) }, ['order_id', 'tag'])),
    makeTop25StyleDescriptor('shopify_remove_order_tags', 'idempotent', strictObj({ order_id: str(64), tags: arr(str(64), 50) }, ['order_id', 'tags'])),
    makeTop25StyleDescriptor('shopify_update_order_note', 'idempotent', strictObj({ order_id: str(64), note: str(4000) }, ['order_id', 'note'])),
    makeTop25StyleDescriptor('shopify_hold_fulfillment_order', 'non_idempotent', strictObj({ fulfillment_order_id: str(128), reason: str(64), reason_notes: str(1000) }, ['fulfillment_order_id', 'reason'])),
    makeTop25StyleDescriptor(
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
    makeTop25StyleDescriptor('shopify_cancel_order', 'non_idempotent', strictObj({ order_id: str(64), reason: str(64), restock: bool(), notify_customer: bool() }, ['order_id'])),
    makeTop25StyleDescriptor(
      'shopify_create_draft_order',
      'non_idempotent',
      strictObj(
        {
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
        },
        [],
      ),
    ),
    makeTop25StyleDescriptor('shopify_send_order_invoice', 'non_idempotent', strictObj({ order_id: str(64), to: str(254), subject: str(200), message: str(4000) }, ['order_id'])),
    makeTop25StyleDescriptor('shopify_get_customer', 'none', strictObj({ customer_id: str(128) }, ['customer_id'])),
    makeTop25StyleDescriptor('shopify_add_customer_tags', 'idempotent', strictObj({ customer_id: str(128), tags: arr(str(64), 50) }, ['customer_id', 'tags'])),
    makeTop25StyleDescriptor('shopify_remove_customer_tags', 'idempotent', strictObj({ customer_id: str(128), tags: arr(str(64), 50) }, ['customer_id', 'tags'])),
    makeTop25StyleDescriptor('shopify_get_product', 'none', strictObj({ product_id: str(128) }, ['product_id'])),
    makeTop25StyleDescriptor('shopify_add_product_tags', 'idempotent', strictObj({ product_id: str(128), tags: arr(str(64), 50) }, ['product_id', 'tags'])),
    makeTop25StyleDescriptor('shopify_remove_product_tags', 'idempotent', strictObj({ product_id: str(128), tags: arr(str(64), 50) }, ['product_id', 'tags'])),
    makeTop25StyleDescriptor('shopify_set_metafield', 'idempotent', strictObj({ owner_id: str(128), owner_type: str(64), namespace: str(64), key: str(64), type: str(64), value: str(8000) }, ['owner_id', 'namespace', 'key', 'type', 'value'])),
    makeTop25StyleDescriptor('shopify_graphql_request', 'non_idempotent', strictObj({ query: str(16000), variables: { type: 'object', additionalProperties: true } }, ['query'])),
  ];

  // 8 additional Shopify Admin tools
  const new8Shopify = [
    makeTop25StyleDescriptor('shopify_get_order_data', 'none', strictObj({ query: str(2000), limit: int(1), sort_by: str(64), reverse: bool() }, [])),
    makeTop25StyleDescriptor('shopify_capture_payment', 'non_idempotent', strictObj({ order_id: str(64), amount: str(32), currency: str(8) }, ['order_id'])),
    makeTop25StyleDescriptor('shopify_add_order_line_item', 'non_idempotent', strictObj({ order_id: str(64), variant_id: str(128), quantity: int(1), allow_duplicates: bool() }, ['order_id', 'variant_id', 'quantity'])),
    makeTop25StyleDescriptor('shopify_archive_order', 'idempotent', strictObj({ order_id: str(64) }, ['order_id'])),
    makeTop25StyleDescriptor('shopify_get_product_data', 'none', strictObj({ query: str(2000), limit: int(1), sort_by: str(64), reverse: bool() }, [])),
    makeTop25StyleDescriptor('shopify_get_inventory_data', 'none', strictObj({ query: str(2000), limit: int(1), sort_by: str(64), reverse: bool() }, [])),
    makeTop25StyleDescriptor('shopify_hide_product', 'idempotent', strictObj({ product_id: str(128), publication_id: str(128) }, ['product_id'])),
    makeTop25StyleDescriptor('shopify_publish_product', 'idempotent', strictObj({ product_id: str(128), publication_id: str(128) }, ['product_id'])),
  ];

  // Non-Shopify companion connectors from TOP25_CONNECTOR_PACK
  const companions = [
    makeTop25StyleDescriptor('slack_post_message', 'non_idempotent', strictObj({ channel: str(64), text: str(4000), thread_ts: str(64) }, ['channel', 'text'])),
    makeTop25StyleDescriptor('resend_send_email', 'non_idempotent', strictObj({ to: str(254), from: str(254), subject: str(200), text: str(8000) }, ['to', 'from', 'subject', 'text'])),
    makeTop25StyleDescriptor('google_sheets_append_row', 'non_idempotent', strictObj({ spreadsheet_id: str(128), range: str(128), values: arr(str(512), 50) }, ['spreadsheet_id', 'range', 'values'])),
  ];

  return {
    existing18Shopify,
    new8Shopify,
    companions,
    all26Shopify: [...existing18Shopify, ...new8Shopify],
    allWithCompanions: [...existing18Shopify, ...new8Shopify, ...companions],
    only18WithCompanions: [...existing18Shopify, ...companions],
  };
}

function toValidatorSchemasByProfile(descriptors, profileSlug = 'default') {
  return new Map([
    [
      profileSlug,
      new Map(
        descriptors.map(desc => [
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
      ),
    ],
  ]);
}

test('all 10/10 real Shopify Flow fixtures import with ZERO blocked imports, migrationStatus complete, and TS + WASM parity when all 26 Shopify Admin descriptors are supplied', async () => {
  const { all26Shopify, allWithCompanions, only18WithCompanions } = buildCanonicalShopify26Descriptors();
  assert.equal(all26Shopify.length, 26);

  // First confirm that with only the 18 existing Shopify descriptors, exactly fixtures 06, 07, and 10
  // are blocked/placeholder-bearing because of the 8 missing Shopify descriptors.
  const incompleteWith18Only = [];
  for (const name of ALL_REAL_FIXTURES) {
    const res18 = importShopifyFlow(loadFixture(name), { toolDescriptors: only18WithCompanions });
    if (res18.report.migrationStatus !== 'complete' || res18.report.migrationAssessment.activationBlocked) {
      incompleteWith18Only.push(name);
      assert.ok(res18.report.unresolvedPlaceholderIds.length >= 1, `${name} should report unresolved placeholders`);
      assert.equal(res18.report.migrationAssessment.activationBlocked, true, `${name} should block activation`);
    }
  }
  assert.deepEqual(incompleteWith18Only, [
    '06-send-admin-api-request-and-queries.flow',
    '07-draft-order-and-core-admin-actions.flow',
    '10-product-inventory-low-hide-and-notify.flow',
  ]);

  // Now supply all 26 Shopify Admin descriptors (+ Slack/Resend/Sheets):
  // 9/10 fixtures import cleanly as ready with zero blockers, while fixture 07 intentionally
  // captures using shopMoney/order.currencyCode and is durably flagged for manual review.
  const toolSchemasByProfile = toValidatorSchemasByProfile(allWithCompanions);
  for (const name of ALL_REAL_FIXTURES) {
    const result = importShopifyFlow(loadFixture(name), { toolDescriptors: allWithCompanions });
    assert.equal(result.ok, true, `${name}: ${JSON.stringify(result.report.validation.findings)}`);
    assert.deepEqual(result.report.unresolvedPlaceholderIds, [], `${name}: expected zero unresolved placeholders`);

    const assessment = result.report.migrationAssessment;
    assert.equal(assessment.unresolvedPlaceholderCount, 0, `${name}`);
    assert.equal(assessment.totalSteps, result.report.totalSourceNodes, `${name}`);
    assert.ok(assessment.stepDiffs.length > 0, `${name}`);
    assert.ok(assessment.accountsRequired.includes('shopify'), `${name}: ${JSON.stringify(assessment.accountsRequired)}`);

    if (name === '07-draft-order-and-core-admin-actions.flow') {
      const captureNode = result.definition.nodes.find(
        n => n.type === 'connect_tool' && n.tool === 'shopify_capture_payment',
      );
      assert.ok(captureNode, `${name}: expected shopify_capture_payment node`);
      assert.equal(captureNode.manualReviewRequired, true, `${name}: expected manualReviewRequired on capture node`);
      assert.deepEqual(captureNode.config, {
        manualReviewRequired: true,
        manualReviewReasons: ['SHOPIFY_CAPTURE_SHOP_CURRENCY_REVIEW'],
      });
      const captureWarning = result.report.warnings.find(
        w => w.code === 'SHOPIFY_CAPTURE_SHOP_CURRENCY_REVIEW' && w.nodeId === captureNode.id,
      );
      assert.ok(captureWarning, `${name}: expected SHOPIFY_CAPTURE_SHOP_CURRENCY_REVIEW warning`);
      assert.match(captureWarning.message, /OrderCaptureInput/i);
      assert.match(captureWarning.message, /presentment/i);
      assert.equal(result.report.migrationStatus, 'partial', `${name}: expected partial migrationStatus`);
      assert.deepEqual(result.report.manualReviewNodeIds, [captureNode.id], `${name}: expected capture node in manualReviewNodeIds`);
      assert.equal(assessment.status, 'blocked', `${name}: expected blocked assessment`);
      assert.equal(assessment.activationBlocked, true, `${name}: expected activationBlocked=true`);
      assert.equal(assessment.manualReviewCount, 1, `${name}`);
      assert.equal(assessment.translatedSteps, assessment.totalSteps - 1, `${name}`);
      const captureDiff = assessment.stepDiffs.find(diff => diff.targetNodeId === captureNode.id);
      assert.ok(captureDiff, `${name}: expected stepDiff for capture node`);
      assert.equal(captureDiff.status, 'manual_review', `${name}`);
      assert.ok(
        assessment.stepDiffs
          .filter(diff => diff.targetNodeId !== captureNode.id)
          .every(diff => diff.status === 'translated'),
        `${name}: ${JSON.stringify(assessment.stepDiffs)}`,
      );
    } else {
      assert.equal(result.report.migrationStatus, 'complete', `${name}: expected complete migrationStatus`);
      assert.deepEqual(result.report.manualReviewNodeIds, [], `${name}: expected zero manual review nodes`);
      assert.equal(assessment.status, 'ready', `${name}: expected ready assessment`);
      assert.equal(assessment.activationBlocked, false, `${name}: expected activationBlocked=false`);
      assert.equal(assessment.manualReviewCount, 0, `${name}`);
      assert.equal(assessment.translatedSteps, assessment.totalSteps, `${name}`);
      assert.ok(
        assessment.stepDiffs.every(diff => diff.status === 'translated'),
        `${name}: ${JSON.stringify(assessment.stepDiffs)}`,
      );
    }

    assert.deepEqual(scanRawSecrets(result.definition), [], `${name}: secret scan`);
    const ts = validateFlowDefinition(result.definition, { strict: true, toolSchemasByProfile });
    assert.deepEqual(
      ts.findings.filter(f => f.severity === 'error'),
      [],
      `${name} TS validation: ${JSON.stringify(ts.findings)}`,
    );
    const wasm = await wasmValidateFlow(result.definition);
    assert.equal(wasm.valid, true, `${name} WASM validation: ${JSON.stringify(wasm.errors)}`);
    assert.deepEqual(wasm.errors, [], `${name} WASM errors`);
  }

  // Verify exact canonical field names and integer coercion for all 8 new Shopify Admin tools on fixtures 06, 07, 10.
  const f06 = importShopifyFlow(loadFixture('06-send-admin-api-request-and-queries.flow'), { toolDescriptors: allWithCompanions });
  const getOrderData = f06.definition.nodes.find(n => n.type === 'query' && n.tool === 'shopify_get_order_data');
  assert.ok(getOrderData);
  assert.deepEqual(getOrderData.args, {
    query: 'fulfillment_status:unshipped status:open',
    limit: 50,
    sort_by: 'CREATED_AT',
    reverse: true,
  });

  // Also verify schema-aware `first` adaptation when a descriptor declares `first` instead of `limit`.
  const firstSchema = {
    type: 'object',
    properties: {
      query: { type: 'string', minLength: 1, maxLength: 2000 },
      first: { type: 'integer', minimum: 1 },
      sort_by: { type: 'string', minLength: 1, maxLength: 64 },
      reverse: { type: 'boolean' },
    },
    required: [],
    additionalProperties: false,
  };
  const withFirstDescriptors = allWithCompanions.map(desc =>
    desc.name === 'shopify_get_order_data'
      ? {
          ...desc,
          inputSchema: firstSchema,
          schemaHash: `sha256:${sha256Hex(JSON.stringify({ name: desc.name, firstSchema }))}`,
        }
      : desc,
  );
  const f06First = importShopifyFlow(loadFixture('06-send-admin-api-request-and-queries.flow'), { toolDescriptors: withFirstDescriptors });
  assert.equal(f06First.ok, true, JSON.stringify(f06First.report.validation.findings));
  const getOrderDataFirst = f06First.definition.nodes.find(n => n.type === 'query' && n.tool === 'shopify_get_order_data');
  assert.equal(getOrderDataFirst.args.first, 50);
  assert.equal(getOrderDataFirst.args.limit, undefined);

  const f07 = importShopifyFlow(loadFixture('07-draft-order-and-core-admin-actions.flow'), { toolDescriptors: allWithCompanions });
  const capture = f07.definition.nodes.find(n => n.type === 'connect_tool' && n.tool === 'shopify_capture_payment');
  const addLine = f07.definition.nodes.find(n => n.type === 'connect_tool' && n.tool === 'shopify_add_order_line_item');
  const archive = f07.definition.nodes.find(n => n.type === 'connect_tool' && n.tool === 'shopify_archive_order');
  assert.deepEqual(capture.args, {
    order_id: { $expr: 'coalesce(trigger.payload.admin_graphql_api_id, str(trigger.payload.id))' },
    amount: { $expr: 'str(trigger.payload.total_price)' },
    currency: { $expr: 'str(trigger.payload.currency)' },
  });
  assert.deepEqual(addLine.args, {
    order_id: { $expr: 'coalesce(trigger.payload.admin_graphql_api_id, str(trigger.payload.id))' },
    variant_id: 'gid://shopify/ProductVariant/9002',
    quantity: 1,
    allow_duplicates: false,
  });
  assert.deepEqual(archive.args, {
    order_id: { $expr: 'coalesce(trigger.payload.admin_graphql_api_id, str(trigger.payload.id))' },
  });

  const f10 = importShopifyFlow(loadFixture('10-product-inventory-low-hide-and-notify.flow'), { toolDescriptors: allWithCompanions });
  const getProductData = f10.definition.nodes.find(n => n.type === 'query' && n.tool === 'shopify_get_product_data');
  const getInventoryData = f10.definition.nodes.find(n => n.type === 'query' && n.tool === 'shopify_get_inventory_data');
  const hideProduct = f10.definition.nodes.find(n => n.type === 'connect_tool' && n.tool === 'shopify_hide_product');
  const publishProduct = f10.definition.nodes.find(n => n.type === 'connect_tool' && n.tool === 'shopify_publish_product');
  assert.deepEqual(getProductData.args, { query: 'status:active', limit: 10 });
  assert.deepEqual(getInventoryData.args, { query: 'sku:SKU-100' });
  assert.deepEqual(hideProduct.args, { product_id: 'gid://shopify/Product/777', publication_id: 'gid://shopify/Publication/1' });
  assert.deepEqual(publishProduct.args, { product_id: 'gid://shopify/Product/778', publication_id: 'gid://shopify/Publication/1' });
});

test('unsupported Shopify action stamps migrationPlaceholder metadata, sets migrationStatus partial and activationBlocked true, and passes TS + Rust WASM validation as a draft', async () => {
  const { allWithCompanions } = buildCanonicalShopify26Descriptors();
  const toolSchemasByProfile = toValidatorSchemasByProfile(allWithCompanions);

  const unsupportedActionFlow = {
    __metadata: { version: 0.1, name: 'VIP Order Tag Plus Unsupported Loyalty Action' },
    root: {
      steps: [
        {
          step_id: 'u1',
          task_id: 'shopify::admin::order_created',
          task_type: 'TRIGGER',
          name: 'Order created',
          config_field_values: [],
        },
        {
          step_id: 'u2',
          task_id: 'shopify::admin::add_order_tags',
          task_type: 'ACTION',
          name: 'Tag VIP order',
          config_field_values: [{ config_field_id: 'tags', value: '["VIP"]' }],
        },
        {
          step_id: 'u3',
          task_id: 'acme_loyalty::award_tier_points',
          task_type: 'ACTION',
          name: 'Award Acme loyalty points',
          config_field_values: [{ config_field_id: 'points', value: '500' }],
        },
      ],
      links: [
        { from_step_id: 'u1', from_port_id: 'output', to_step_id: 'u2', to_port_id: 'input' },
        { from_step_id: 'u2', from_port_id: 'output', to_step_id: 'u3', to_port_id: 'input' },
      ],
    },
  };

  const result = importShopifyFlow(unsupportedActionFlow, { toolDescriptors: allWithCompanions });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  assert.equal(result.report.migrationStatus, 'partial');
  assert.deepEqual(result.report.unresolvedPlaceholderIds, ['u3']);
  assert.deepEqual(result.report.manualReviewNodeIds, []);

  const assessment = result.report.migrationAssessment;
  assert.equal(assessment.status, 'blocked');
  assert.equal(assessment.activationBlocked, true);
  assert.equal(assessment.totalSteps, 3);
  assert.equal(assessment.translatedSteps, 2);
  assert.equal(assessment.unresolvedPlaceholderCount, 1);
  assert.equal(assessment.manualReviewCount, 0);
  assert.ok(assessment.accountsRequired.includes('shopify'));

  const placeholderDiff = assessment.stepDiffs.find(diff => diff.sourceStepId === 'u3');
  assert.ok(placeholderDiff);
  assert.equal(placeholderDiff.status, 'placeholder');
  assert.equal(placeholderDiff.targetNodeId, 'u3');
  assert.equal(placeholderDiff.targetNodeType, 'noop');
  assert.equal(placeholderDiff.sourceNodeType, 'acme_loyalty::award_tier_points');
  assert.equal(placeholderDiff.suggestedConnectTool, 'acme_loyalty_award_tier_points');
  assert.equal(typeof placeholderDiff.reason, 'string');
  assert.ok(placeholderDiff.reason.length > 0);

  const placeholder = result.definition.nodes.find(n => n.id === 'u3');
  assert.ok(placeholder);
  assert.equal(placeholder.type, 'noop');
  assert.equal(placeholder.migrationPlaceholder, true);
  assert.equal(typeof placeholder.placeholderReason, 'string');
  assert.ok(placeholder.placeholderReason.length > 0);
  assert.equal(placeholder.sourceNodeType, 'acme_loyalty::award_tier_points');
  assert.equal(placeholder.config.migrationPlaceholder, true);
  assert.equal(placeholder.config.placeholderReason, placeholder.placeholderReason);
  assert.equal(placeholder.config.sourceNodeType, 'acme_loyalty::award_tier_points');
  assert.equal(placeholder.config.suggestedConnectTool, 'acme_loyalty_award_tier_points');

  // Must pass BOTH strict TypeScript validation AND Rust WASM validateFlow cleanly as a draft!
  assert.deepEqual(scanRawSecrets(result.definition), []);
  const ts = validateFlowDefinition(result.definition, { strict: true, toolSchemasByProfile });
  assert.deepEqual(ts.findings.filter(f => f.severity === 'error'), [], JSON.stringify(ts.findings));
  const wasm = await wasmValidateFlow(result.definition);
  assert.equal(wasm.valid, true, JSON.stringify(wasm.errors));
  assert.deepEqual(wasm.errors, []);

  // Nested unsupported action inside a for_each body is also detected in unresolvedPlaceholderIds and blocks activation while passing WASM validation.
  const nestedUnsupportedFlow = {
    __metadata: { version: 0.1, name: 'Loop With Unsupported Action' },
    root: {
      steps: [
        { step_id: 't1', task_id: 'shopify::admin::order_created', task_type: 'TRIGGER', name: 'Order created', config_field_values: [] },
        {
          step_id: 'l1',
          task_id: 'shopify::flow::for_each',
          task_type: 'LOOP',
          name: 'Each line item',
          config_field_values: [
            { config_field_id: 'list_field', value: 'order.lineItems' },
            { config_field_id: 'item_name', value: 'item' },
          ],
        },
        {
          step_id: 'bad_inner',
          task_id: 'partner_wms::reserve_bin',
          task_type: 'ACTION',
          name: 'Reserve WMS bin',
          config_field_values: [],
        },
      ],
      links: [
        { from_step_id: 't1', from_port_id: 'output', to_step_id: 'l1', to_port_id: 'input' },
        { from_step_id: 'l1', from_port_id: 'do', to_step_id: 'bad_inner', to_port_id: 'input' },
      ],
    },
  };
  const nested = importShopifyFlow(nestedUnsupportedFlow, { toolDescriptors: allWithCompanions });
  assert.equal(nested.ok, true, JSON.stringify(nested.report.validation.findings));
  assert.equal(nested.report.migrationStatus, 'partial');
  assert.deepEqual(nested.report.unresolvedPlaceholderIds, ['bad_inner']);
  assert.equal(nested.report.migrationAssessment.activationBlocked, true);
  const loopNode = nested.definition.nodes.find(n => n.type === 'for_each');
  const innerPlaceholder = loopNode.body.nodes.find(n => n.id === 'bad_inner');
  assert.equal(innerPlaceholder.migrationPlaceholder, true);
  assert.equal(innerPlaceholder.sourceNodeType, 'partner_wms::reserve_bin');
  assert.equal(innerPlaceholder.config.migrationPlaceholder, true);
  const nestedWasm = await wasmValidateFlow(nested.definition);
  assert.equal(nestedWasm.valid, true, JSON.stringify(nestedWasm.errors));

  // Manual-review-only case: Admin API HTTP fallback (shopify_get_order_data present, shopify_graphql_request absent)
  // sets migrationStatus 'partial', migrationAssessment.status 'needs_review', activationBlocked false.
  const withoutGraphql = allWithCompanions.filter(d => d.name !== 'shopify_graphql_request');
  const httpFallback = importShopifyFlow(loadFixture('06-send-admin-api-request-and-queries.flow'), { toolDescriptors: withoutGraphql });
  assert.equal(httpFallback.ok, true, JSON.stringify(httpFallback.report.validation.findings));
  assert.equal(httpFallback.report.migrationStatus, 'partial');
  assert.deepEqual(httpFallback.report.unresolvedPlaceholderIds, []);
  assert.equal(httpFallback.report.manualReviewNodeIds.length, 1);
  assert.equal(httpFallback.report.migrationAssessment.status, 'needs_review');
  assert.equal(httpFallback.report.migrationAssessment.activationBlocked, false);
  assert.equal(httpFallback.report.migrationAssessment.manualReviewCount, 1);
  const fallbackWasm = await wasmValidateFlow(httpFallback.definition);
  assert.equal(fallbackWasm.valid, true, JSON.stringify(fallbackWasm.errors));
});

test('derived Shopify trigger probes emit SHOPIFY_TRIGGER_APPROXIMATION, block accidental activation, and pass TS + Rust WASM validation as drafts', async () => {
  const { allWithCompanions } = buildCanonicalShopify26Descriptors();
  const toolSchemasByProfile = toValidatorSchemasByProfile(allWithCompanions);

  // Verify trigger classification table explicitly marks every entry as exact or derived
  // and requires approximationReason on every derived entry.
  const exactExpected = [
    'order_created',
    'order_paid',
    'order_cancelled',
    'order_fulfilled',
    'order_updated',
    'customer_created',
    'customer_updated',
    'product_created',
    'product_updated',
    'inventory_quantity_changed',
    'product_variant_inventory_quantity_changed',
    'refund_created',
    'fulfillment_created',
    'draft_order_created',
    'scheduled_time',
  ];
  for (const key of exactExpected) {
    assert.equal(SHOPIFY_TRIGGER_MAPPINGS[key]?.fidelity, 'exact', `${key} should be exact`);
  }
  for (const [key, mapping] of Object.entries(SHOPIFY_TRIGGER_MAPPINGS)) {
    assert.ok(mapping.fidelity === 'exact' || mapping.fidelity === 'derived', `${key} must classify fidelity`);
    if (mapping.fidelity === 'derived') {
      assert.equal(typeof mapping.approximationReason, 'string', `${key} derived mapping needs approximationReason`);
      assert.ok(mapping.approximationReason.length > 20, `${key} approximationReason should explain the gap`);
    }
  }

  // Derived Shopify trigger probes mapped to broader webhook topics
  const derivedProbes = [
    { taskId: 'shopify::admin::order_risk_analyzed', name: 'Order risk analyzed', expectedTopic: 'orders/updated' },
    { taskId: 'shopify::admin::order_ready_to_fulfill', name: 'Order ready to fulfill', expectedTopic: 'orders/updated' },
    { taskId: 'shopify::admin::order_transaction_created', name: 'Order transaction created', expectedTopic: 'orders/paid' },
    { taskId: 'shopify::admin::product_status_updated', name: 'Product status updated', expectedTopic: 'products/update' },
    { taskId: 'shopify::admin::fulfillment_event_created', name: 'Fulfillment event created', expectedTopic: 'fulfillments/update' },
    { taskId: 'shopify::admin::inventory_item_created', name: 'Inventory item created', expectedTopic: 'inventory_levels/connect' },
  ];

  for (const probe of derivedProbes) {
    const flowDoc = {
      __metadata: { version: 0.1, name: `Derived Probe: ${probe.name}` },
      root: {
        steps: [
          {
            step_id: 'trig_step',
            task_id: probe.taskId,
            task_type: 'TRIGGER',
            name: probe.name,
            config_field_values: [],
          },
          {
            step_id: 'notify_ops',
            task_id: 'slack::send_slack_message',
            task_type: 'ACTION',
            name: 'Notify ops',
            config_field_values: [
              { config_field_id: 'channel', value: '#ops-alerts' },
              { config_field_id: 'message', value: `Triggered by ${probe.name}` },
            ],
          },
        ],
        links: [
          { from_step_id: 'trig_step', from_port_id: 'output', to_step_id: 'notify_ops', to_port_id: 'input' },
        ],
      },
    };

    const result = importShopifyFlow(flowDoc, { toolDescriptors: allWithCompanions });
    assert.equal(result.ok, true, `${probe.taskId}: ${JSON.stringify(result.report.validation.findings)}`);
    assert.equal(result.definition.trigger.type, 'webhook', probe.taskId);
    assert.equal(result.definition.trigger.topic, probe.expectedTopic, probe.taskId);
    assert.deepEqual(result.definition.trigger.eventTypes, [probe.expectedTopic], probe.taskId);
    assert.equal(result.definition.trigger.manualReviewRequired, true, probe.taskId);
    assert.equal(result.definition.trigger.triggerApproximation, true, probe.taskId);
    assert.equal(result.definition.trigger.triggerFidelity, 'derived', probe.taskId);

    const approxWarning = result.report.warnings.find(w => w.code === 'SHOPIFY_TRIGGER_APPROXIMATION');
    assert.ok(approxWarning, `${probe.taskId}: expected SHOPIFY_TRIGGER_APPROXIMATION warning`);
    assert.equal(approxWarning.nodeId, 'trig_step', probe.taskId);
    assert.match(approxWarning.message, /guard condition/i, probe.taskId);

    assert.deepEqual(result.report.unresolvedPlaceholderIds, [], probe.taskId);
    assert.deepEqual(result.report.manualReviewNodeIds, ['trig_step'], probe.taskId);
    assert.equal(result.report.migrationStatus, 'partial', probe.taskId);

    const assessment = result.report.migrationAssessment;
    assert.equal(assessment.status, 'blocked', probe.taskId);
    assert.equal(assessment.activationBlocked, true, probe.taskId);
    assert.equal(assessment.manualReviewCount, 1, probe.taskId);
    assert.equal(assessment.totalSteps, 2, probe.taskId);
    assert.equal(assessment.translatedSteps, 1, probe.taskId);

    const triggerDiff = assessment.stepDiffs.find(diff => diff.sourceStepId === 'trig_step');
    assert.ok(triggerDiff, probe.taskId);
    assert.equal(triggerDiff.status, 'manual_review', probe.taskId);
    assert.ok(typeof triggerDiff.reason === 'string' && triggerDiff.reason.length > 0, probe.taskId);

    assert.deepEqual(scanRawSecrets(result.definition), [], probe.taskId);
    const ts = validateFlowDefinition(result.definition, { strict: true, toolSchemasByProfile });
    assert.deepEqual(
      ts.findings.filter(f => f.severity === 'error'),
      [],
      `${probe.taskId} TS validation: ${JSON.stringify(ts.findings)}`,
    );
    const wasm = await wasmValidateFlow(result.definition);
    assert.equal(wasm.valid, true, `${probe.taskId} WASM validation: ${JSON.stringify(wasm.errors)}`);
    assert.deepEqual(wasm.errors, [], `${probe.taskId} WASM errors`);
  }

  // Also verify top-level trigger envelope form places 'trigger' in manualReviewNodeIds and marks trigger stepDiff as manual_review.
  const topLevelProbe = importShopifyFlow(
    {
      name: 'Top-Level Risk Probe',
      trigger: { type: 'order_risk_analyzed', name: 'Order risk analyzed' },
      steps: [
        {
          id: 'tag_order',
          type: 'ACTION',
          action: 'add_order_tags',
          properties: { tags: ['high-risk-review'] },
        },
      ],
    },
    { toolDescriptors: allWithCompanions },
  );
  assert.equal(topLevelProbe.ok, true, JSON.stringify(topLevelProbe.report.validation.findings));
  assert.equal(topLevelProbe.definition.trigger.id, 'trigger');
  assert.equal(topLevelProbe.definition.trigger.manualReviewRequired, true);
  assert.equal(topLevelProbe.definition.trigger.triggerApproximation, true);
  assert.deepEqual(topLevelProbe.report.manualReviewNodeIds, ['trigger']);
  assert.equal(topLevelProbe.report.migrationStatus, 'partial');
  assert.equal(topLevelProbe.report.migrationAssessment.status, 'blocked');
  assert.equal(topLevelProbe.report.migrationAssessment.activationBlocked, true);
  assert.equal(topLevelProbe.report.migrationAssessment.stepDiffs[0]?.status, 'manual_review');
  const topLevelWasm = await wasmValidateFlow(topLevelProbe.definition);
  assert.equal(topLevelWasm.valid, true, JSON.stringify(topLevelWasm.errors));
});

test('release_fulfillment_order_hold maps explicit hold_id/hold_ids and upstream hold_fulfillment_order references, while unscoped release blocks activation cleanly', async () => {
  const { allWithCompanions } = buildCanonicalShopify26Descriptors();
  const toolSchemasByProfile = toValidatorSchemasByProfile(allWithCompanions);

  // 1. Explicit literal hold_id -> complete + ready + activationBlocked: false + TS & WASM valid
  const withExplicitHoldId = importShopifyFlow(
    {
      __metadata: { version: 0.1, name: 'Release Specific Hold' },
      root: {
        steps: [
          { step_id: 't1', task_id: 'shopify::admin::order_updated', task_type: 'TRIGGER', name: 'Order updated', config_field_values: [] },
          {
            step_id: 'rel1',
            task_id: 'shopify::admin::release_fulfillment_order_hold',
            task_type: 'ACTION',
            name: 'Release address hold',
            config_field_values: [
              { config_field_id: 'fulfillment_order_id', value: 'gid://shopify/FulfillmentOrder/5001' },
              { config_field_id: 'hold_id', value: 'gid://shopify/FulfillmentHold/9001' },
            ],
          },
        ],
        links: [{ from_step_id: 't1', from_port_id: 'output', to_step_id: 'rel1', to_port_id: 'input' }],
      },
    },
    { toolDescriptors: allWithCompanions },
  );
  assert.equal(withExplicitHoldId.ok, true, JSON.stringify(withExplicitHoldId.report.validation.findings));
  assert.equal(withExplicitHoldId.report.migrationStatus, 'complete');
  assert.equal(withExplicitHoldId.report.migrationAssessment.status, 'ready');
  assert.equal(withExplicitHoldId.report.migrationAssessment.activationBlocked, false);
  assert.deepEqual(withExplicitHoldId.report.manualReviewNodeIds, []);
  assert.equal(
    withExplicitHoldId.report.warnings.some(w => w.code === 'SHOPIFY_RELEASE_HOLD_SCOPE_WARNING'),
    false,
  );
  const relNode1 = withExplicitHoldId.definition.nodes.find(n => n.id === 'rel1');
  assert.deepEqual(relNode1.args, {
    fulfillment_order_id: 'gid://shopify/FulfillmentOrder/5001',
    hold_id: 'gid://shopify/FulfillmentHold/9001',
  });
  const ts1 = validateFlowDefinition(withExplicitHoldId.definition, { strict: true, toolSchemasByProfile });
  assert.deepEqual(ts1.findings.filter(f => f.severity === 'error'), [], JSON.stringify(ts1.findings));
  const wasm1 = await wasmValidateFlow(withExplicitHoldId.definition);
  assert.equal(wasm1.valid, true, JSON.stringify(wasm1.errors));

  // 2. Explicit hold_ids array -> complete + ready + activationBlocked: false + TS & WASM valid
  const withHoldIds = importShopifyFlow(
    {
      __metadata: { version: 0.1, name: 'Release Multiple Holds' },
      root: {
        steps: [
          { step_id: 't1', task_id: 'shopify::admin::order_updated', task_type: 'TRIGGER', name: 'Order updated', config_field_values: [] },
          {
            step_id: 'rel_multi',
            task_id: 'shopify::admin::release_fulfillment_order_hold',
            task_type: 'ACTION',
            name: 'Release listed holds',
            config_field_values: [
              { config_field_id: 'fulfillment_order_id', value: 'gid://shopify/FulfillmentOrder/5002' },
              { config_field_id: 'hold_ids', value: '["gid://shopify/FulfillmentHold/9002","gid://shopify/FulfillmentHold/9003"]' },
            ],
          },
        ],
        links: [{ from_step_id: 't1', from_port_id: 'output', to_step_id: 'rel_multi', to_port_id: 'input' }],
      },
    },
    { toolDescriptors: allWithCompanions },
  );
  assert.equal(withHoldIds.ok, true, JSON.stringify(withHoldIds.report.validation.findings));
  assert.equal(withHoldIds.report.migrationStatus, 'complete');
  assert.equal(withHoldIds.report.migrationAssessment.activationBlocked, false);
  const relMultiNode = withHoldIds.definition.nodes.find(n => n.id === 'rel_multi');
  assert.deepEqual(relMultiNode.args, {
    fulfillment_order_id: 'gid://shopify/FulfillmentOrder/5002',
    hold_ids: ['gid://shopify/FulfillmentHold/9002', 'gid://shopify/FulfillmentHold/9003'],
  });
  const tsMulti = validateFlowDefinition(withHoldIds.definition, { strict: true, toolSchemasByProfile });
  assert.deepEqual(tsMulti.findings.filter(f => f.severity === 'error'), [], JSON.stringify(tsMulti.findings));
  const wasmMulti = await wasmValidateFlow(withHoldIds.definition);
  assert.equal(wasmMulti.valid, true, JSON.stringify(wasmMulti.errors));

  // 3. Reference to upstream hold_fulfillment_order step's hold_id (both by step_id and by holdFulfillmentOrder alias)
  for (const refExpr of ['{{ hold_step.hold_id }}', '{{ hold_step.holdId }}', '{{ holdFulfillmentOrder.hold_id }}']) {
    const chained = importShopifyFlow(
      {
        __metadata: { version: 0.1, name: `Hold Then Release (${refExpr})` },
        root: {
          steps: [
            { step_id: 't1', task_id: 'shopify::admin::order_created', task_type: 'TRIGGER', name: 'Order created', config_field_values: [] },
            {
              step_id: 'hold_step',
              task_id: 'shopify::admin::hold_fulfillment_order',
              task_type: 'ACTION',
              name: 'Place temporary hold',
              config_field_values: [
                { config_field_id: 'fulfillment_order_id', value: 'gid://shopify/FulfillmentOrder/5003' },
                { config_field_id: 'reason', value: 'AWAITING_PAYMENT' },
              ],
            },
            {
              step_id: 'rel_step',
              task_id: 'shopify::admin::release_fulfillment_order_hold',
              task_type: 'ACTION',
              name: 'Release created hold',
              config_field_values: [
                { config_field_id: 'fulfillment_order_id', value: 'gid://shopify/FulfillmentOrder/5003' },
                { config_field_id: 'hold_id', value: refExpr },
              ],
            },
          ],
          links: [
            { from_step_id: 't1', from_port_id: 'output', to_step_id: 'hold_step', to_port_id: 'input' },
            { from_step_id: 'hold_step', from_port_id: 'output', to_step_id: 'rel_step', to_port_id: 'input' },
          ],
        },
      },
      { toolDescriptors: allWithCompanions },
    );
    assert.equal(chained.ok, true, `${refExpr}: ${JSON.stringify(chained.report.validation.findings)}`);
    assert.equal(chained.report.migrationStatus, 'complete', refExpr);
    assert.equal(chained.report.migrationAssessment.status, 'ready', refExpr);
    assert.equal(chained.report.migrationAssessment.activationBlocked, false, refExpr);
    assert.deepEqual(chained.report.manualReviewNodeIds, [], refExpr);
    const relStep = chained.definition.nodes.find(n => n.id === 'rel_step');
    assert.deepEqual(
      relStep.args,
      {
        fulfillment_order_id: 'gid://shopify/FulfillmentOrder/5003',
        hold_id: { $expr: 'str(steps.hold_step.output.hold_id)' },
      },
      refExpr,
    );
    const tsChained = validateFlowDefinition(chained.definition, { strict: true, toolSchemasByProfile });
    assert.deepEqual(tsChained.findings.filter(f => f.severity === 'error'), [], `${refExpr}: ${JSON.stringify(tsChained.findings)}`);
    const wasmChained = await wasmValidateFlow(chained.definition);
    assert.equal(wasmChained.valid, true, `${refExpr}: ${JSON.stringify(wasmChained.errors)}`);
  }

  // 4. Without hold_id or hold_ids -> emits SHOPIFY_RELEASE_HOLD_SCOPE_WARNING, flags manualReviewNodeIds,
  // sets migrationStatus 'partial', migrationAssessment.status 'blocked', activationBlocked true,
  // does NOT silently set release_all: true, and still passes TS + Rust WASM validation as a draft!
  const unscoped = importShopifyFlow(
    {
      __metadata: { version: 0.1, name: 'Unscoped Release Hold' },
      root: {
        steps: [
          { step_id: 't1', task_id: 'shopify::admin::order_updated', task_type: 'TRIGGER', name: 'Order updated', config_field_values: [] },
          {
            step_id: 'rel_all_risk',
            task_id: 'shopify::admin::release_fulfillment_order_hold',
            task_type: 'ACTION',
            name: 'Release fulfillment hold',
            config_field_values: [
              { config_field_id: 'fulfillment_order_id', value: 'gid://shopify/FulfillmentOrder/5004' },
            ],
          },
        ],
        links: [{ from_step_id: 't1', from_port_id: 'output', to_step_id: 'rel_all_risk', to_port_id: 'input' }],
      },
    },
    { toolDescriptors: allWithCompanions },
  );
  assert.equal(unscoped.ok, true, JSON.stringify(unscoped.report.validation.findings));
  assert.equal(unscoped.report.migrationStatus, 'partial');
  assert.deepEqual(unscoped.report.unresolvedPlaceholderIds, []);
  assert.deepEqual(unscoped.report.manualReviewNodeIds, ['rel_all_risk']);
  assert.equal(unscoped.report.migrationAssessment.status, 'blocked');
  assert.equal(unscoped.report.migrationAssessment.activationBlocked, true);
  assert.equal(unscoped.report.migrationAssessment.manualReviewCount, 1);

  const scopeWarning = unscoped.report.warnings.find(w => w.code === 'SHOPIFY_RELEASE_HOLD_SCOPE_WARNING');
  assert.ok(scopeWarning, 'expected SHOPIFY_RELEASE_HOLD_SCOPE_WARNING');
  assert.equal(scopeWarning.nodeId, 'rel_all_risk');
  assert.match(scopeWarning.message, /release_all:\s*true/i);
  assert.match(scopeWarning.message, /ALL holds/i);

  const relDiff = unscoped.report.migrationAssessment.stepDiffs.find(diff => diff.sourceStepId === 'rel_all_risk');
  assert.ok(relDiff);
  assert.equal(relDiff.status, 'manual_review');

  const relUnscopedNode = unscoped.definition.nodes.find(n => n.id === 'rel_all_risk');
  assert.deepEqual(relUnscopedNode.args, { fulfillment_order_id: 'gid://shopify/FulfillmentOrder/5004' });
  assert.equal(relUnscopedNode.args.release_all, undefined);

  assert.deepEqual(scanRawSecrets(unscoped.definition), []);
  const tsUnscoped = validateFlowDefinition(unscoped.definition, { strict: true, toolSchemasByProfile });
  assert.deepEqual(tsUnscoped.findings.filter(f => f.severity === 'error'), [], JSON.stringify(tsUnscoped.findings));
  const wasmUnscoped = await wasmValidateFlow(unscoped.definition);
  assert.equal(wasmUnscoped.valid, true, JSON.stringify(wasmUnscoped.errors));
  assert.deepEqual(wasmUnscoped.errors, []);
});

test('post-wait refresh_entity and Shopify actions prefer admin_graphql_api_id across order, customer, product, fulfillment_order, and nested customer events while preserving explicit GIDs and upstream step IDs', async () => {
  const { allWithCompanions } = buildCanonicalShopify26Descriptors();
  const fulfillmentRefreshSchema = {
    type: 'object',
    properties: { fulfillment_order_id: { type: 'string', minLength: 1, maxLength: 128 } },
    required: ['fulfillment_order_id'],
    additionalProperties: false,
  };
  const fulfillmentRefreshDesc = {
    name: 'shopify_get_fulfillment_order',
    schemaHash: `sha256:${sha256Hex(JSON.stringify({ name: 'shopify_get_fulfillment_order', inputSchema: fulfillmentRefreshSchema }))}`,
    sideEffects: 'none',
    readOnly: true,
    idempotent: true,
    nonIdempotent: false,
    inputSchema: fulfillmentRefreshSchema,
  };
  const fullDescriptors = [...allWithCompanions, fulfillmentRefreshDesc];
  const toolSchemasByProfile = toValidatorSchemasByProfile(fullDescriptors);
  const CANONICAL_TOP = { $expr: 'coalesce(trigger.payload.admin_graphql_api_id, str(trigger.payload.id))' };
  const CANONICAL_NESTED_CUSTOMER = {
    $expr: 'coalesce(trigger.payload.customer.admin_graphql_api_id, str(trigger.payload.customer.id))',
  };

  // 1. Order event with post-wait refresh, order actions, nested customer actions, governed cancel, explicit GID, and upstream step ID.
  const orderFlow = importShopifyFlow(
    {
      __metadata: { version: 0.1, name: 'Order Canonical GID Coverage' },
      root: {
        steps: [
          { step_id: 't1', task_id: 'shopify::admin::order_created', task_type: 'TRIGGER', name: 'Order created', config_field_values: [] },
          {
            step_id: 'w1',
            task_id: 'shopify::flow::wait',
            task_type: 'WAIT',
            name: 'Wait 1h',
            config_field_values: [
              { config_field_id: 'duration', value: '1' },
              { config_field_id: 'unit', value: 'HOURS' },
            ],
          },
          {
            step_id: 'c1',
            task_id: 'shopify::flow::condition',
            task_type: 'CONDITION',
            name: 'Still unfulfilled',
            config_field_values: [
              { config_field_id: 'condition', value: JSON.stringify({ field: 'order.displayFulfillmentStatus', operator: 'EQUAL_TO', value: 'UNFULFILLED' }) },
            ],
          },
          {
            step_id: 'tag_order',
            task_id: 'shopify::admin::add_order_tags',
            task_type: 'ACTION',
            name: 'Tag order',
            config_field_values: [{ config_field_id: 'tags', value: '["vip"]' }],
          },
          {
            step_id: 'tag_customer',
            task_id: 'shopify::admin::add_customer_tags',
            task_type: 'ACTION',
            name: 'Tag nested customer',
            config_field_values: [{ config_field_id: 'tags', value: '["repeat"]' }],
          },
          {
            step_id: 'meta_customer',
            task_id: 'shopify::admin::update_customer_metafield',
            task_type: 'ACTION',
            name: 'Set nested customer metafield',
            config_field_values: [
              { config_field_id: 'namespace', value: 'loyalty' },
              { config_field_id: 'key', value: 'status' },
              { config_field_id: 'value', value: 'vip' },
            ],
          },
          {
            step_id: 'explicit_gid_tag',
            task_id: 'shopify::admin::add_order_tags',
            task_type: 'ACTION',
            name: 'Tag explicit GID order',
            config_field_values: [
              { config_field_id: 'order_id', value: 'gid://shopify/Order/820982911946154599' },
              { config_field_id: 'tags', value: '["pinned"]' },
            ],
          },
          {
            step_id: 'lookup_orders',
            task_id: 'shopify::admin::get_order_data',
            task_type: 'ACTION',
            name: 'Query order data',
            config_field_values: [{ config_field_id: 'query', value: 'status:open' }],
          },
          {
            step_id: 'tag_upstream_order',
            task_id: 'shopify::admin::add_order_tags',
            task_type: 'ACTION',
            name: 'Tag upstream step order',
            config_field_values: [
              { config_field_id: 'order_id', value: '{{ get_order_data.firstOrderId }}' },
              { config_field_id: 'tags', value: '["queried"]' },
            ],
          },
          {
            step_id: 'cancel_it',
            task_id: 'shopify::admin::cancel_order',
            task_type: 'ACTION',
            name: 'Cancel order',
            config_field_values: [{ config_field_id: 'reason', value: 'FRAUD' }],
          },
        ],
        links: [
          { from_step_id: 't1', from_port_id: 'output', to_step_id: 'w1', to_port_id: 'input' },
          { from_step_id: 'w1', from_port_id: 'output', to_step_id: 'c1', to_port_id: 'input' },
          { from_step_id: 'c1', from_port_id: 'then', to_step_id: 'tag_order', to_port_id: 'input' },
          { from_step_id: 'tag_order', from_port_id: 'output', to_step_id: 'tag_customer', to_port_id: 'input' },
          { from_step_id: 'tag_customer', from_port_id: 'output', to_step_id: 'meta_customer', to_port_id: 'input' },
          { from_step_id: 'meta_customer', from_port_id: 'output', to_step_id: 'explicit_gid_tag', to_port_id: 'input' },
          { from_step_id: 'explicit_gid_tag', from_port_id: 'output', to_step_id: 'lookup_orders', to_port_id: 'input' },
          { from_step_id: 'lookup_orders', from_port_id: 'output', to_step_id: 'tag_upstream_order', to_port_id: 'input' },
          { from_step_id: 'tag_upstream_order', from_port_id: 'output', to_step_id: 'cancel_it', to_port_id: 'input' },
        ],
      },
    },
    { toolDescriptors: allWithCompanions },
  );
  assert.equal(orderFlow.ok, true, JSON.stringify(orderFlow.report.validation.findings));
  assert.equal(JSON.stringify(orderFlow.definition).includes('string('), false, 'never emit invalid string(...) built-in');

  const orderRefresh = orderFlow.definition.nodes.find(n => n.type === 'refresh_entity');
  const tagOrder = orderFlow.definition.nodes.find(n => n.id === 'tag_order');
  const tagCustomer = orderFlow.definition.nodes.find(n => n.id === 'tag_customer');
  const metaCustomer = orderFlow.definition.nodes.find(n => n.id === 'meta_customer');
  const explicitGidTag = orderFlow.definition.nodes.find(n => n.id === 'explicit_gid_tag');
  const tagUpstream = orderFlow.definition.nodes.find(n => n.id === 'tag_upstream_order');
  const cancelApproval = orderFlow.definition.nodes.find(n => n.type === 'approval');
  const cancelNode = orderFlow.definition.nodes.find(n => n.id === 'cancel_it');

  assert.deepEqual(orderRefresh.args, { order_id: CANONICAL_TOP });
  assert.deepEqual(tagOrder.args.order_id, CANONICAL_TOP);
  assert.deepEqual(tagCustomer.args.customer_id, CANONICAL_NESTED_CUSTOMER);
  assert.deepEqual(metaCustomer.args.owner_id, {
    $expr: "coalesce(trigger.payload.customer.admin_graphql_api_id, concat('gid://shopify/Customer/', str(trigger.payload.customer.id)))",
  });
  assert.equal(explicitGidTag.args.order_id, 'gid://shopify/Order/820982911946154599');
  assert.deepEqual(tagUpstream.args.order_id, { $expr: 'steps.lookup_orders.output.firstOrderId' });
  assert.deepEqual(cancelNode.args.order_id, CANONICAL_TOP);
  assert.deepEqual(cancelApproval.target, {
    $expr: "concat('order:', coalesce(trigger.payload.admin_graphql_api_id, str(trigger.payload.id)))",
  });

  const tsOrder = validateFlowDefinition(orderFlow.definition, { strict: true, toolSchemasByProfile });
  assert.deepEqual(tsOrder.findings.filter(f => f.severity === 'error'), [], JSON.stringify(tsOrder.findings));
  const wasmOrder = await wasmValidateFlow(orderFlow.definition);
  assert.equal(wasmOrder.valid, true, JSON.stringify(wasmOrder.errors));
  assert.deepEqual(wasmOrder.errors, []);

  // 2. Customer, product, and fulfillment_order triggers all prefer admin_graphql_api_id for refresh_entity and actions.
  const familyCases = [
    {
      name: 'Customer',
      triggerTask: 'shopify::admin::customer_updated',
      condField: 'customer.state',
      condVal: 'ENABLED',
      actionTask: 'shopify::admin::add_customer_tags',
      actionFields: [{ config_field_id: 'tags', value: '["vip"]' }],
      refreshTool: 'shopify_get_customer',
      idArg: 'customer_id',
    },
    {
      name: 'Product',
      triggerTask: 'shopify::admin::product_created',
      condField: 'product.status',
      condVal: 'ACTIVE',
      actionTask: 'shopify::admin::add_product_tags',
      actionFields: [{ config_field_id: 'tags', value: '["featured"]' }],
      refreshTool: 'shopify_get_product',
      idArg: 'product_id',
    },
    {
      name: 'FulfillmentOrder',
      triggerTask: 'shopify::admin::fulfillment_order_updated',
      condField: 'fulfillmentOrder.status',
      condVal: 'OPEN',
      actionTask: 'shopify::admin::hold_fulfillment_order',
      actionFields: [{ config_field_id: 'reason', value: 'HIGH_RISK_OF_FRAUD' }],
      refreshTool: 'shopify_get_fulfillment_order',
      idArg: 'fulfillment_order_id',
    },
  ];
  for (const fc of familyCases) {
    const imported = importShopifyFlow(
      {
        __metadata: { version: 0.1, name: `${fc.name} Canonical GID` },
        root: {
          steps: [
            { step_id: 't1', task_id: fc.triggerTask, task_type: 'TRIGGER', name: `${fc.name} trigger`, config_field_values: [] },
            {
              step_id: 'w1',
              task_id: 'shopify::flow::wait',
              task_type: 'WAIT',
              name: 'Wait 1h',
              config_field_values: [
                { config_field_id: 'duration', value: '1' },
                { config_field_id: 'unit', value: 'HOURS' },
              ],
            },
            {
              step_id: 'c1',
              task_id: 'shopify::flow::condition',
              task_type: 'CONDITION',
              name: 'Check state',
              config_field_values: [
                { config_field_id: 'condition', value: JSON.stringify({ field: fc.condField, operator: 'EQUAL_TO', value: fc.condVal }) },
              ],
            },
            { step_id: 'act', task_id: fc.actionTask, task_type: 'ACTION', name: 'Run action', config_field_values: fc.actionFields },
          ],
          links: [
            { from_step_id: 't1', from_port_id: 'output', to_step_id: 'w1', to_port_id: 'input' },
            { from_step_id: 'w1', from_port_id: 'output', to_step_id: 'c1', to_port_id: 'input' },
            { from_step_id: 'c1', from_port_id: 'then', to_step_id: 'act', to_port_id: 'input' },
          ],
        },
      },
      { toolDescriptors: fullDescriptors },
    );
    assert.equal(imported.ok, true, `${fc.name}: ${JSON.stringify(imported.report.validation.findings)}`);
    assert.equal(JSON.stringify(imported.definition).includes('string('), false, fc.name);
    const refresh = imported.definition.nodes.find(n => n.type === 'refresh_entity');
    const act = imported.definition.nodes.find(n => n.id === 'act');
    assert.equal(refresh.tool, fc.refreshTool, fc.name);
    assert.deepEqual(refresh.args, { [fc.idArg]: CANONICAL_TOP }, fc.name);
    assert.deepEqual(act.args[fc.idArg], CANONICAL_TOP, fc.name);

    const ts = validateFlowDefinition(imported.definition, { strict: true, toolSchemasByProfile });
    assert.deepEqual(ts.findings.filter(f => f.severity === 'error'), [], `${fc.name}: ${JSON.stringify(ts.findings)}`);
    const wasm = await wasmValidateFlow(imported.definition);
    assert.equal(wasm.valid, true, `${fc.name}: ${JSON.stringify(wasm.errors)}`);
    assert.deepEqual(wasm.errors, [], fc.name);
  }
});

test('dry-run preserves two distinct >53-bit order IDs losslessly via admin_graphql_api_id and falls back to str(id) when absent', async () => {
  const { allWithCompanions } = buildCanonicalShopify26Descriptors();
  const toolSchemasByProfile = toValidatorSchemasByProfile(allWithCompanions);

  const gid1 = 'gid://shopify/Order/820982911946154501';
  const gid2 = 'gid://shopify/Order/820982911946154502';
  const custGid1 = 'gid://shopify/Customer/820982911946154601';
  const custGid2 = 'gid://shopify/Customer/820982911946154602';

  // Parse raw JSON with >53-bit numeric IDs to prove IEEE 754 collides .id while admin_graphql_api_id stays lossless.
  const rawOrder1 = JSON.parse(
    `{"id":820982911946154501,"admin_graphql_api_id":"${gid1}","name":"#501","currency":"USD","total_price":"199.00","fulfillment_status":null,"tags":"stale","note":"stale","customer":{"id":820982911946154601,"admin_graphql_api_id":"${custGid1}","email":"a@example.com"}}`,
  );
  const rawOrder2 = JSON.parse(
    `{"id":820982911946154502,"admin_graphql_api_id":"${gid2}","name":"#502","currency":"USD","total_price":"299.00","fulfillment_status":null,"tags":"stale","note":"stale","customer":{"id":820982911946154602,"admin_graphql_api_id":"${custGid2}","email":"b@example.com"}}`,
  );
  assert.equal(rawOrder1.id, rawOrder2.id, 'IEEE 754 collides >53-bit numeric JSON IDs');
  assert.equal(rawOrder1.customer.id, rawOrder2.customer.id, 'IEEE 754 collides >53-bit nested customer numeric IDs');

  // A. Fixture 02 (post-wait refresh_entity + shopify_set_metafield): TS + WASM valid, distinct lossless GIDs in dry-run.
  const f02 = importShopifyFlow(loadFixture('02-wait-48h-unfulfilled-alert.flow'), { toolDescriptors: allWithCompanions });
  assert.equal(f02.ok, true, JSON.stringify(f02.report.validation.findings));
  assert.deepEqual(
    validateFlowDefinition(f02.definition, { strict: true, toolSchemasByProfile }).findings.filter(f => f.severity === 'error'),
    [],
  );
  assert.equal((await wasmValidateFlow(f02.definition)).valid, true);

  const f02Refresh = f02.definition.nodes.find(n => n.type === 'refresh_entity');
  const f02Meta = f02.definition.nodes.find(n => n.type === 'connect_tool' && n.tool === 'shopify_set_metafield');
  const seenRefreshIds = [];
  const runF02 = async payload => {
    const sim = await simulateFlowDryRun(f02.definition, {
      strictKernelExpr: true,
      triggerPayload: { ...EVENT_META, payload },
      onReadOnlyTool: async (node, resolvedArgs) => {
        if (node.id === f02Refresh.id) {
          seenRefreshIds.push(resolvedArgs.order_id);
          return {
            order_id: resolvedArgs.order_id,
            name: payload.name,
            fulfillment_status: 'unfulfilled',
            total_price: payload.total_price,
            tags: ['sla'],
            note: 'delayed',
          };
        }
        return { ok: true };
      },
    });
    assert.equal(sim.ok, true, sim.error);
    return sim.steps.find(step => step.nodeId === f02Meta.id);
  };

  const f02MetaStep1 = await runF02(rawOrder1);
  const f02MetaStep2 = await runF02(rawOrder2);
  assert.deepEqual(seenRefreshIds, [gid1, gid2]);
  assert.equal(f02MetaStep1.output.args.owner_id, gid1);
  assert.equal(f02MetaStep2.output.args.owner_id, gid2);
  assert.notEqual(f02MetaStep1.output.args.owner_id, f02MetaStep2.output.args.owner_id);

  // Absent admin_graphql_api_id: string >53-bit id and numeric safe id both coerce cleanly via str(...).
  seenRefreshIds.length = 0;
  const stringIdMetaStep1 = await runF02({
    id: '820982911946154501',
    name: '#501',
    total_price: '199.00',
    fulfillment_status: null,
  });
  const stringIdMetaStep2 = await runF02({
    id: '820982911946154502',
    name: '#502',
    total_price: '299.00',
    fulfillment_status: null,
  });
  const numericIdMetaStep = await runF02({
    id: 7001,
    name: '#7001',
    total_price: '99.00',
    fulfillment_status: null,
  });
  assert.deepEqual(seenRefreshIds, ['820982911946154501', '820982911946154502', '7001']);
  assert.equal(stringIdMetaStep1.output.args.owner_id, gid1);
  assert.equal(stringIdMetaStep2.output.args.owner_id, gid2);
  assert.equal(numericIdMetaStep.output.args.owner_id, 'gid://shopify/Order/7001');

  // B. Fixture 07 (create_draft_order nested customer_id + capture_payment + add_order_line_item + archive_order):
  // dry-runs cleanly with both >53-bit orders and distinct nested customer GIDs + distinct fallback idempotency keys.
  const f07 = importShopifyFlow(loadFixture('07-draft-order-and-core-admin-actions.flow'), { toolDescriptors: allWithCompanions });
  assert.equal(f07.ok, true, JSON.stringify(f07.report.validation.findings));
  assert.deepEqual(
    validateFlowDefinition(f07.definition, { strict: true, toolSchemasByProfile }).findings.filter(f => f.severity === 'error'),
    [],
  );
  assert.equal((await wasmValidateFlow(f07.definition)).valid, true);

  const byTool07 = tool => f07.definition.nodes.find(n => n.type === 'connect_tool' && n.tool === tool);
  const draftNode = byTool07('shopify_create_draft_order');
  const captureNode = byTool07('shopify_capture_payment');
  const addLineNode = byTool07('shopify_add_order_line_item');
  const archiveNode = byTool07('shopify_archive_order');

  const sim07Order1 = await simulateFlowDryRun(f07.definition, {
    strictKernelExpr: true,
    triggerPayload: { receivedAt: EVENT_META.receivedAt, payload: rawOrder1 },
  });
  const sim07Order2 = await simulateFlowDryRun(f07.definition, {
    strictKernelExpr: true,
    triggerPayload: { receivedAt: EVENT_META.receivedAt, payload: rawOrder2 },
  });
  assert.equal(sim07Order1.ok, true, sim07Order1.error);
  assert.equal(sim07Order2.ok, true, sim07Order2.error);

  const stepArgs = (sim, nodeId) => sim.steps.find(step => step.nodeId === nodeId)?.output?.args;
  assert.equal(stepArgs(sim07Order1, draftNode.id).customer_id, custGid1);
  assert.equal(stepArgs(sim07Order2, draftNode.id).customer_id, custGid2);
  assert.equal(stepArgs(sim07Order1, captureNode.id).order_id, gid1);
  assert.equal(stepArgs(sim07Order2, captureNode.id).order_id, gid2);
  assert.equal(stepArgs(sim07Order1, addLineNode.id).order_id, gid1);
  assert.equal(stepArgs(sim07Order2, addLineNode.id).order_id, gid2);
  assert.equal(stepArgs(sim07Order1, archiveNode.id).order_id, gid1);
  assert.equal(stepArgs(sim07Order2, archiveNode.id).order_id, gid2);

  // Fallback idempotency key (no deliveryId, identical receivedAt) stays distinct across >53-bit orders.
  const key1 = evaluateKernelExpr(captureNode.idempotencyKey.$expr, {
    trigger: { receivedAt: EVENT_META.receivedAt, payload: rawOrder1 },
  });
  const key2 = evaluateKernelExpr(captureNode.idempotencyKey.$expr, {
    trigger: { receivedAt: EVENT_META.receivedAt, payload: rawOrder2 },
  });
  assert.notEqual(key1, key2);
  assert.ok(key1.endsWith(`:${gid1}`));
  assert.ok(key2.endsWith(`:${gid2}`));
});

test('capture_payment durably flags shop-money / non-presentment currency imports for activation-blocking review while keeping omitted and presentment-money captures ready', async () => {
  const { allWithCompanions } = buildCanonicalShopify26Descriptors();
  const toolSchemasByProfile = toValidatorSchemasByProfile(allWithCompanions);

  const buildCaptureFlow = (name, fields) => ({
    __metadata: { version: 0.1, name },
    root: {
      steps: [
        {
          step_id: 't_order',
          task_id: 'shopify::admin::order_created',
          task_type: 'TRIGGER',
          name: 'Order created',
          config_field_values: [],
        },
        {
          step_id: 'cap_step',
          task_id: 'shopify::admin::capture_payment',
          task_type: 'ACTION',
          name: 'Capture order payment',
          config_field_values: fields,
        },
      ],
      links: [{ from_step_id: 't_order', from_port_id: 'output', to_step_id: 'cap_step', to_port_id: 'input' }],
    },
  });

  // 1. Positive cases that MUST remain ready with activationBlocked: false and zero manual review flags.
  const readyCases = [
    {
      label: 'omitted amount and currency',
      fields: [],
      expectedAmount: undefined,
      expectedCurrency: undefined,
    },
    {
      label: 'totalPriceSet.presentmentMoney amount + currencyCode',
      fields: [
        { config_field_id: 'amount', value: '{{ order.totalPriceSet.presentmentMoney.amount }}' },
        { config_field_id: 'currency', value: '{{ order.totalPriceSet.presentmentMoney.currencyCode }}' },
      ],
      expectedAmount: { $expr: 'str(trigger.payload.total_price_set.presentment_money.amount)' },
      expectedCurrency: { $expr: 'str(trigger.payload.total_price_set.presentment_money.currency_code)' },
      expectedSimAmount: '92.50',
      expectedSimCurrency: 'EUR',
    },
    {
      label: 'currentTotalPriceSet.presentmentMoney.amount + order.presentmentCurrencyCode',
      fields: [
        { config_field_id: 'amount', value: '{{ order.currentTotalPriceSet.presentmentMoney.amount }}' },
        { config_field_id: 'currency', value: '{{ order.presentmentCurrencyCode }}' },
      ],
      expectedAmount: { $expr: 'str(trigger.payload.current_total_price_set.presentment_money.amount)' },
      expectedCurrency: { $expr: 'str(trigger.payload.presentment_currency)' },
      expectedSimAmount: '92.50',
      expectedSimCurrency: 'EUR',
    },
    {
      label: 'REST presentment_money amount + presentment_currency',
      fields: [
        { config_field_id: 'amount', value: '{{ order.total_price_set.presentment_money.amount }}' },
        { config_field_id: 'currency', value: '{{ order.presentment_currency }}' },
      ],
      expectedAmount: { $expr: 'str(trigger.payload.total_price_set.presentment_money.amount)' },
      expectedCurrency: { $expr: 'str(trigger.payload.presentment_currency)' },
      expectedSimAmount: '92.50',
      expectedSimCurrency: 'EUR',
    },
    {
      label: 'omitted amount + order.presentment_currency',
      fields: [{ config_field_id: 'currency', value: '{{ order.presentment_currency }}' }],
      expectedAmount: undefined,
      expectedCurrency: { $expr: 'str(trigger.payload.presentment_currency)' },
      expectedSimCurrency: 'EUR',
    },
    {
      label: 'presentmentMoney amount + omitted currency',
      fields: [{ config_field_id: 'amount', value: '{{ order.totalPriceSet.presentmentMoney.amount }}' }],
      expectedAmount: { $expr: 'str(trigger.payload.total_price_set.presentment_money.amount)' },
      expectedCurrency: undefined,
      expectedSimAmount: '92.50',
    },
  ];

  const multiCurrencyPayload = {
    id: 7702,
    admin_graphql_api_id: 'gid://shopify/Order/7702',
    currency: 'USD',
    presentment_currency: 'EUR',
    total_price: '100.00',
    total_price_set: {
      shop_money: { amount: '100.00', currency_code: 'USD' },
      presentment_money: { amount: '92.50', currency_code: 'EUR' },
    },
    current_total_price_set: {
      shop_money: { amount: '100.00', currency_code: 'USD' },
      presentment_money: { amount: '92.50', currency_code: 'EUR' },
    },
  };

  for (const tc of readyCases) {
    const res = importShopifyFlow(buildCaptureFlow(`Ready Capture (${tc.label})`, tc.fields), {
      toolDescriptors: allWithCompanions,
    });
    assert.equal(res.ok, true, `${tc.label}: ${JSON.stringify(res.report.validation.findings)}`);
    assert.equal(res.report.migrationStatus, 'complete', tc.label);
    assert.deepEqual(res.report.unresolvedPlaceholderIds, [], tc.label);
    assert.deepEqual(res.report.manualReviewNodeIds, [], tc.label);
    assert.equal(res.report.migrationAssessment.status, 'ready', tc.label);
    assert.equal(res.report.migrationAssessment.activationBlocked, false, tc.label);
    assert.equal(res.report.migrationAssessment.manualReviewCount, 0, tc.label);
    assert.equal(
      res.report.warnings.some(w => w.code === 'SHOPIFY_CAPTURE_SHOP_CURRENCY_REVIEW'),
      false,
      tc.label,
    );

    const captureNode = res.definition.nodes.find(n => n.id === 'cap_step');
    assert.ok(captureNode, tc.label);
    assert.equal(captureNode.manualReviewRequired, undefined, tc.label);
    assert.equal(captureNode.config, undefined, tc.label);
    assert.deepEqual(captureNode.args.amount, tc.expectedAmount, tc.label);
    assert.deepEqual(captureNode.args.currency, tc.expectedCurrency, tc.label);

    assert.deepEqual(scanRawSecrets(res.definition), [], tc.label);
    const ts = validateFlowDefinition(res.definition, { strict: true, toolSchemasByProfile });
    assert.deepEqual(ts.findings.filter(f => f.severity === 'error'), [], `${tc.label}: ${JSON.stringify(ts.findings)}`);
    const wasm = await wasmValidateFlow(res.definition);
    assert.equal(wasm.valid, true, `${tc.label}: ${JSON.stringify(wasm.errors)}`);
    assert.deepEqual(wasm.errors, [], tc.label);

    const sim = await simulateFlowDryRun(res.definition, {
      strictKernelExpr: true,
      triggerPayload: { ...EVENT_META, payload: multiCurrencyPayload },
    });
    assert.equal(sim.ok, true, `${tc.label}: ${sim.error}`);
    const captureOutArgs = sim.steps.find(step => step.nodeId === 'cap_step')?.output?.args;
    assert.equal(captureOutArgs.order_id, 'gid://shopify/Order/7702', tc.label);
    if (tc.expectedSimAmount !== undefined) assert.equal(captureOutArgs.amount, tc.expectedSimAmount, tc.label);
    if (tc.expectedSimCurrency !== undefined) assert.equal(captureOutArgs.currency, tc.expectedSimCurrency, tc.label);
  }

  // 2. Negative cases referencing shop money or non-presentment currency MUST be durably flagged and block activation
  // while still validating cleanly as drafts in both TS and Rust WASM.
  const flaggedCases = [
    {
      label: 'totalPriceSet.shopMoney.amount + order.currencyCode',
      fields: [
        { config_field_id: 'amount', value: '{{ order.totalPriceSet.shopMoney.amount }}' },
        { config_field_id: 'currency', value: '{{ order.currencyCode }}' },
      ],
    },
    {
      label: 'currentTotalPriceSet.shopMoney.amount only',
      fields: [{ config_field_id: 'amount', value: '{{ order.currentTotalPriceSet.shopMoney.amount }}' }],
    },
    {
      label: 'REST order.total_price only',
      fields: [{ config_field_id: 'amount', value: '{{ order.total_price }}' }],
    },
    {
      label: 'order.currencyCode only',
      fields: [{ config_field_id: 'currency', value: '{{ order.currencyCode }}' }],
    },
    {
      label: 'REST order.currency only',
      fields: [{ config_field_id: 'currency', value: '{{ order.currency }}' }],
    },
    {
      label: 'static hardcoded USD currency',
      fields: [
        { config_field_id: 'amount', value: '50.00' },
        { config_field_id: 'currency', value: 'USD' },
      ],
    },
    {
      label: 'shopMoney amount mixed with presentment_currency',
      fields: [
        { config_field_id: 'amount', value: '{{ order.totalPriceSet.shopMoney.amount }}' },
        { config_field_id: 'currency', value: '{{ order.presentment_currency }}' },
      ],
    },
    {
      label: 'presentmentMoney amount mixed with order.currencyCode',
      fields: [
        { config_field_id: 'amount', value: '{{ order.totalPriceSet.presentmentMoney.amount }}' },
        { config_field_id: 'currency', value: '{{ order.currencyCode }}' },
      ],
    },
  ];

  for (const tc of flaggedCases) {
    const res = importShopifyFlow(buildCaptureFlow(`Flagged Capture (${tc.label})`, tc.fields), {
      toolDescriptors: allWithCompanions,
    });
    assert.equal(res.ok, true, `${tc.label}: ${JSON.stringify(res.report.validation.findings)}`);
    assert.equal(res.report.migrationStatus, 'partial', tc.label);
    assert.deepEqual(res.report.unresolvedPlaceholderIds, [], tc.label);
    assert.deepEqual(res.report.manualReviewNodeIds, ['cap_step'], tc.label);
    assert.equal(res.report.migrationAssessment.status, 'blocked', tc.label);
    assert.equal(res.report.migrationAssessment.activationBlocked, true, tc.label);
    assert.equal(res.report.migrationAssessment.manualReviewCount, 1, tc.label);

    const warn = res.report.warnings.find(w => w.code === 'SHOPIFY_CAPTURE_SHOP_CURRENCY_REVIEW');
    assert.ok(warn, `${tc.label}: expected SHOPIFY_CAPTURE_SHOP_CURRENCY_REVIEW warning`);
    assert.equal(warn.nodeId, 'cap_step', tc.label);
    assert.match(warn.message, /OrderCaptureInput/i, tc.label);
    assert.match(warn.message, /presentment/i, tc.label);
    assert.match(warn.message, /authorization transaction/i, tc.label);

    const captureNode = res.definition.nodes.find(n => n.id === 'cap_step');
    assert.ok(captureNode, tc.label);
    assert.equal(captureNode.manualReviewRequired, true, tc.label);
    assert.deepEqual(
      captureNode.config,
      {
        manualReviewRequired: true,
        manualReviewReasons: ['SHOPIFY_CAPTURE_SHOP_CURRENCY_REVIEW'],
      },
      tc.label,
    );

    const capDiff = res.report.migrationAssessment.stepDiffs.find(diff => diff.sourceStepId === 'cap_step');
    assert.ok(capDiff, tc.label);
    assert.equal(capDiff.status, 'manual_review', tc.label);

    assert.deepEqual(scanRawSecrets(res.definition), [], tc.label);
    const ts = validateFlowDefinition(res.definition, { strict: true, toolSchemasByProfile });
    assert.deepEqual(ts.findings.filter(f => f.severity === 'error'), [], `${tc.label}: ${JSON.stringify(ts.findings)}`);
    const wasm = await wasmValidateFlow(res.definition);
    assert.equal(wasm.valid, true, `${tc.label}: ${JSON.stringify(wasm.errors)}`);
    assert.deepEqual(wasm.errors, [], tc.label);
  }
});

test('lossless 64-bit JSON scanner preserves unquoted >53-bit integer IDs in .flow exports without IEEE 754 rounding', async () => {
  const { allWithCompanions } = buildCanonicalShopify26Descriptors();
  const toolSchemasByProfile = toValidatorSchemasByProfile(allWithCompanions);

  // Direct RFC 8259 scanner checks: safe boundaries stay numbers, unsafe integers become exact strings,
  // floats/exponents/strings remain intact, and malformed JSON is rejected identically to native JSON.parse.
  const scanned = parseJsonPreservingUnsafeIds(
    '{"maxSafe":9007199254740991,"minSafe":-9007199254740991,"plusTwo":9007199254740993,"minusTwo":-9007199254740993,"i64Max":9223372036854775807,"u64Max":18446744073709551615,"floatVal":0.12345678901234567890,"expVal":1e-9007199254740993,"quoted":"id=\\"9007199254740993\\" \\\\ 9007199254740993","escapedSlash":"\\\\","afterSlash":9007199254740993}',
  );
  assert.equal(scanned.maxSafe, 9007199254740991);
  assert.equal(scanned.minSafe, -9007199254740991);
  assert.equal(scanned.plusTwo, '9007199254740993');
  assert.notEqual(scanned.plusTwo, '9007199254740992');
  assert.equal(scanned.minusTwo, '-9007199254740993');
  assert.equal(scanned.i64Max, '9223372036854775807');
  assert.equal(scanned.u64Max, '18446744073709551615');
  assert.equal(typeof scanned.floatVal, 'number');
  assert.equal(scanned.expVal, 0);
  assert.equal(scanned.quoted, 'id="9007199254740993" \\ 9007199254740993');
  assert.equal(scanned.escapedSlash, '\\');
  assert.equal(scanned.afterSlash, '9007199254740993');

  for (const malformed of [
    '{9007199254740993: 1}',
    '{"a": 1, 9007199254740993: 2}',
    '{"id": 09007199254740993}',
    '{"id": +9007199254740993}',
    '{"id": -}',
    '{"s": "unterminated 9007199254740993',
  ]) {
    assert.throws(() => parseJsonPreservingUnsafeIds(malformed), SyntaxError, malformed);
  }

  // Raw .flow JSON string with unquoted 9007199254740993 in top-level config_field_values,
  // nested JSON-encoded line_items, and an HTTP action JSON body.
  const rawFlowJson = `{
    "__metadata": { "version": 0.1, "name": "Lossless 64-bit ID Export" },
    "root": {
      "steps": [
        {
          "step_id": "t1",
          "task_id": "shopify::admin::order_created",
          "task_type": "TRIGGER",
          "name": "Order created",
          "config_field_values": []
        },
        {
          "step_id": "tag_step",
          "task_id": "shopify::admin::add_order_tags",
          "task_type": "ACTION",
          "name": "Tag exact 64-bit order",
          "config_field_values": [
            { "config_field_id": "order_id", "value": 9007199254740993 },
            { "config_field_id": "tags", "value": "[\\"vip\\"]" }
          ]
        },
        {
          "step_id": "draft_step",
          "task_id": "shopify::admin::create_draft_order",
          "task_type": "ACTION",
          "name": "Create draft order with 64-bit variant",
          "config_field_values": [
            { "config_field_id": "customer_id", "value": 9007199254740993 },
            { "config_field_id": "line_items", "value": "[{\\"variant_id\\": 9007199254740993, \\"quantity\\": 1}]" }
          ]
        },
        {
          "step_id": "webhook_step",
          "task_id": "shopify::flow::send_http_request",
          "task_type": "ACTION",
          "name": "Notify ERP with exact order ID",
          "config_field_values": [
            { "config_field_id": "method", "value": "POST" },
            { "config_field_id": "url", "value": "https://erp.example.com/hooks/orders" },
            { "config_field_id": "body", "value": "{\\"order_id\\": 9007199254740993, \\"note\\": \\"literal 9007199254740993\\"}" }
          ]
        }
      ],
      "links": [
        { "from_step_id": "t1", "from_port_id": "output", "to_step_id": "tag_step", "to_port_id": "input" },
        { "from_step_id": "tag_step", "from_port_id": "output", "to_step_id": "draft_step", "to_port_id": "input" },
        { "from_step_id": "draft_step", "from_port_id": "output", "to_step_id": "webhook_step", "to_port_id": "input" }
      ]
    }
  }`;

  const checksum = sha256Hex(rawFlowJson);
  const rawBinaryPrefix = Uint8Array.from({ length: 32 }, (_, idx) => (idx * 17 + 3) % 256);
  const rawBytes = new Uint8Array(rawBinaryPrefix.length + Buffer.byteLength(rawFlowJson, 'utf8'));
  rawBytes.set(rawBinaryPrefix, 0);
  rawBytes.set(Buffer.from(rawFlowJson, 'utf8'), rawBinaryPrefix.length);

  for (const [label, input] of [
    ['raw JSON string', rawFlowJson],
    ['checksum-prefixed .flow text', `sha256:${checksum}:\n${rawFlowJson}`],
    ['binary-digest-prefixed .flow bytes', rawBytes],
  ]) {
    const result = importShopifyFlow(input, { toolDescriptors: allWithCompanions });
    assert.equal(result.ok, true, `${label}: ${JSON.stringify(result.report.validation.findings)}`);
    assert.equal(result.report.migrationStatus, 'complete', label);

    const tagNode = result.definition.nodes.find(n => n.id === 'tag_step');
    const draftNode = result.definition.nodes.find(n => n.id === 'draft_step');
    const httpNode = result.definition.nodes.find(n => n.id === 'webhook_step');
    assert.ok(tagNode && draftNode && httpNode, label);

    assert.equal(tagNode.args.order_id, '9007199254740993', label);
    assert.equal(draftNode.args.customer_id, '9007199254740993', label);
    assert.deepEqual(draftNode.args.line_items, [{ variant_id: '9007199254740993', quantity: 1 }], label);
    assert.deepEqual(httpNode.body, { order_id: '9007199254740993', note: 'literal 9007199254740993' }, label);

    const serialized = JSON.stringify(result.definition);
    assert.equal(serialized.includes('9007199254740993'), true, label);
    assert.equal(serialized.includes('9007199254740992'), false, `${label}: must never round to 9007199254740992`);

    assert.deepEqual(scanRawSecrets(result.definition), [], label);
    const ts = validateFlowDefinition(result.definition, { strict: true, toolSchemasByProfile });
    assert.deepEqual(ts.findings.filter(f => f.severity === 'error'), [], `${label}: ${JSON.stringify(ts.findings)}`);
    const wasm = await wasmValidateFlow(result.definition);
    assert.equal(wasm.valid, true, `${label}: ${JSON.stringify(wasm.errors)}`);
    assert.deepEqual(wasm.errors, [], label);
  }
});
