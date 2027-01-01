import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import {
  DEFAULT_COMMERCE_TOOL_DESCRIPTORS,
  evaluateKernelExpr,
  importShopifyFlow,
  scanRawSecrets,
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
  assert.ok(result.definition.edges.some(e => e.from === waitNode.id && e.to === refreshNode.id));
  assert.ok(JSON.stringify(branchNode.condition).includes(`steps.${refreshNode.id}.output.fulfillment_status`));
  assert.equal(slackNode.sideEffects, 'idempotent');
  assert.equal(metaNode.args.owner_type, undefined);
  assert.deepEqual(metaNode.args.owner_id, { $expr: "concat('gid://shopify/Order/', str(trigger.payload.id))" });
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
  assert.deepEqual(draft.args.line_items, [{ variant_id: 'gid://shopify/ProductVariant/9001', quantity: 1 }]);
  assert.deepEqual(draft.args.shipping_address, { city: 'Austin', country_code: 'US' });
  assert.deepEqual(draft.args.customer_id, { $expr: 'str(trigger.payload.customer.id)' });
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
  assert.ok(warningCodes(result).includes('SHOPIFY_POST_WAIT_REFRESH_INSERTED'));

  const metafields = result.definition.nodes.filter(n => n.type === 'connect_tool' && n.tool === 'shopify_set_metafield');
  assert.deepEqual(metafields.map(n => n.args.owner_type), [undefined, undefined]);
  assert.deepEqual(metafields.map(n => n.args.owner_id), [
    { $expr: "concat('gid://shopify/Customer/', str(trigger.payload.id))" },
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
