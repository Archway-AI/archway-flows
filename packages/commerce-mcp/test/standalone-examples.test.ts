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
import { validateFlow, validateFlowWithSchemas } from '../../kernel-wasm/dist/index.js';
import { buildCommerceToolRegistry } from '../dist/index.js';

const STANDALONE_DIR = new URL('../../../examples/standalone/', import.meta.url);

const EXPECTED_STANDALONE_FILES = [
  'shopify-loop-return-triage.flow.json',
  'shopify-recharge-failed-charge-recovery.flow.json',
  'shopify-vip-order-thank-you-email.flow.json',
  'shopify-webhook-48h-unfulfilled-alert.flow.json',
  'shopify-webhook-customer-vip-klaviyo.flow.json',
  'shopify-webhook-high-risk-approval-capture.flow.json',
  'shopify-webhook-high-value-hold-slack.flow.json',
  'shopify-webhook-low-inventory-restock.flow.json',
  'shopify-webhook-order-cancel-triage.flow.json',
  'shopify-webhook-vip-order-tag.flow.json',
] as const;

const STANDALONE_FLOW_JSON: Record<(typeof EXPECTED_STANDALONE_FILES)[number], string> = {
  'shopify-loop-return-triage.flow.json': readFileSync(new URL('../../../examples/standalone/shopify-loop-return-triage.flow.json', import.meta.url), 'utf8'),
  'shopify-recharge-failed-charge-recovery.flow.json': readFileSync(new URL('../../../examples/standalone/shopify-recharge-failed-charge-recovery.flow.json', import.meta.url), 'utf8'),
  'shopify-vip-order-thank-you-email.flow.json': readFileSync(new URL('../../../examples/standalone/shopify-vip-order-thank-you-email.flow.json', import.meta.url), 'utf8'),
  'shopify-webhook-48h-unfulfilled-alert.flow.json': readFileSync(new URL('../../../examples/standalone/shopify-webhook-48h-unfulfilled-alert.flow.json', import.meta.url), 'utf8'),
  'shopify-webhook-customer-vip-klaviyo.flow.json': readFileSync(new URL('../../../examples/standalone/shopify-webhook-customer-vip-klaviyo.flow.json', import.meta.url), 'utf8'),
  'shopify-webhook-high-risk-approval-capture.flow.json': readFileSync(new URL('../../../examples/standalone/shopify-webhook-high-risk-approval-capture.flow.json', import.meta.url), 'utf8'),
  'shopify-webhook-high-value-hold-slack.flow.json': readFileSync(new URL('../../../examples/standalone/shopify-webhook-high-value-hold-slack.flow.json', import.meta.url), 'utf8'),
  'shopify-webhook-low-inventory-restock.flow.json': readFileSync(new URL('../../../examples/standalone/shopify-webhook-low-inventory-restock.flow.json', import.meta.url), 'utf8'),
  'shopify-webhook-order-cancel-triage.flow.json': readFileSync(new URL('../../../examples/standalone/shopify-webhook-order-cancel-triage.flow.json', import.meta.url), 'utf8'),
  'shopify-webhook-vip-order-tag.flow.json': readFileSync(new URL('../../../examples/standalone/shopify-webhook-vip-order-tag.flow.json', import.meta.url), 'utf8'),
};

function loadStandaloneFlow(filename: (typeof EXPECTED_STANDALONE_FILES)[number]): Record<string, unknown> {
  return JSON.parse(STANDALONE_FLOW_JSON[filename]) as Record<string, unknown>;
}

function stripPins(definition: Record<string, unknown>): Record<string, unknown> {
  const clone = structuredClone(definition);
  delete clone.pinData;
  return clone;
}

function makeShopifyEnvelope(eventType: string, payload: Record<string, unknown>, deliveryId = 'del_unpinned_1') {
  return {
    provider: 'shopify',
    eventType,
    deliveryId,
    verified: true,
    receivedAt: '2026-01-01T00:00:00.000Z',
    payload,
  };
}

function makeOrderOutput(
  orderId: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    order_id: orderId,
    order_number: `#${orderId}`,
    name: `#${orderId}`,
    total_cents: 65000,
    total_price: '650.00',
    currency: 'USD',
    fulfillment_status: 'unfulfilled',
    display_fulfillment_status: 'UNFULFILLED',
    financial_status: 'paid',
    tags: [],
    note: null,
    email: 'buyer@shop.test',
    customer_email: 'buyer@shop.test',
    customer_id: '8001',
    fulfillment_orders: [{ id: `9900${orderId}`, status: 'open' }],
    holdable_fulfillment_orders: [{ id: `9900${orderId}`, status: 'open' }],
    ...overrides,
  };
}

test('P0-4 all 10 examples/standalone/*.flow.json validate strictly (TS + WASM) against bundled 60-tool commerce-mcp registry with zero UNKNOWN_TOOL findings', async () => {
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

  const wasmSchemas = Object.fromEntries(
    [...registry.tools.values()].map(tool => [
      tool.descriptor.name,
      {
        name: tool.descriptor.name,
        description: tool.descriptor.description,
        inputSchema: tool.descriptor.inputSchema,
        outputSchema: tool.descriptor.outputSchema,
        annotations: tool.descriptor.annotations,
      },
    ]),
  );

  const actualFiles = readdirSync(STANDALONE_DIR)
    .filter(name => name.endsWith('.flow.json'))
    .sort();
  assert.equal(actualFiles.length, 10, 'expected 10 standalone workflow examples');
  assert.deepEqual(actualFiles, [...EXPECTED_STANDALONE_FILES]);

  const recipesBySlug = new Map(STANDALONE_SHOPIFY_RECIPE_CATALOG.map(item => [item.slug, item]));

  for (const filename of actualFiles) {
    const definition = loadStandaloneFlow(filename);
    const slug = filename.replace(/\.flow\.json$/, '');
    assert.equal(definition.slug, slug, `${filename} slug mismatch`);

    // Preserve exact parity for recipes mirrored in STANDALONE_SHOPIFY_RECIPE_CATALOG
    const catalogRecipe = recipesBySlug.get(slug);
    if (catalogRecipe) {
      assert.deepEqual(definition, catalogRecipe.buildDefinition(), `${filename} drifted from STANDALONE_SHOPIFY_RECIPE_CATALOG`);
    }

    assert.deepEqual(scanRawSecrets(definition), [], `${filename} raw secret scan`);

    // 1. Strict TypeScript validator against bundled 60-tool commerce-mcp catalog
    const validation = validateFlowDefinition(definition, {
      strict: true,
      toolSchemas,
      requireLiveReadOnlyVerification: true,
    });
    const unknownToolFindings = validation.findings.filter(f => f.rule === 'UNKNOWN_TOOL');
    assert.deepEqual(unknownToolFindings, [], `${filename} UNKNOWN_TOOL findings`);
    assert.deepEqual(validation.findings, [], `${filename} validation findings`);
    assert.equal(validation.ok, true, filename);

    // 2. Rust/WASM kernel validator (both structural and strict schema-pin checks)
    const wasmReport = await validateFlow(definition);
    assert.deepEqual(wasmReport, { valid: true, errors: [], warnings: [] }, `${filename} WASM validateFlow`);
    const wasmSchemaReport = await validateFlowWithSchemas(definition, wasmSchemas, { strictTools: true });
    assert.deepEqual(wasmSchemaReport, { valid: true, errors: [], warnings: [] }, `${filename} WASM validateFlowWithSchemas`);

    // 3. Exact schemaHash parity on every tool and governed approval node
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

    // 4. Pinned dry-run succeeds cleanly with zero external writes
    const sim = await simulateFlowDryRun(definition, { strictKernelExpr: true });
    assert.equal(sim.ok, true, `${filename}: ${JSON.stringify(sim)}`);
    assert.equal(sim.executedExternalWrites, 0, filename);
    assert.equal(sim.finalStatus, 'succeeded', filename);
  }
});

test('P0-4 all 6 new standalone workflows dry-run cleanly unpinned across positive and safety-guard branches', async () => {
  // 5. shopify-webhook-48h-unfulfilled-alert: unfulfilled -> Slack + metafield; fulfilled -> skip
  const unfulfilled48h = stripPins(loadStandaloneFlow('shopify-webhook-48h-unfulfilled-alert.flow.json'));
  const unfulfilledPos = await simulateFlowDryRun(unfulfilled48h, {
    strictKernelExpr: true,
    triggerPayload: makeShopifyEnvelope('orders/create', {
      id: 5001,
      admin_graphql_api_id: 'gid://shopify/Order/5001',
      name: '#5001',
    }),
    onReadOnlyTool: (node, args) => {
      assert.equal(node.tool, 'shopify_get_order');
      assert.deepEqual(args, { order_id: 'gid://shopify/Order/5001' });
      return makeOrderOutput('5001', { fulfillment_status: 'unfulfilled' });
    },
  });
  assert.equal(unfulfilledPos.ok, true, JSON.stringify(unfulfilledPos));
  assert.deepEqual(unfulfilledPos.steps.map(s => s.nodeId), [
    'extract_order',
    'has_order_id',
    'wait_48h',
    'refresh_order',
    'is_still_unfulfilled',
    'alert_unfulfilled_slack',
    'mark_sla_metafield',
  ]);

  const unfulfilledNeg = await simulateFlowDryRun(unfulfilled48h, {
    strictKernelExpr: true,
    triggerPayload: makeShopifyEnvelope('orders/create', {
      id: 5002,
      admin_graphql_api_id: 'gid://shopify/Order/5002',
    }),
    onReadOnlyTool: () => makeOrderOutput('5002', { fulfillment_status: 'fulfilled' }),
  });
  assert.equal(unfulfilledNeg.ok, true, JSON.stringify(unfulfilledNeg));
  assert.equal(unfulfilledNeg.steps.some(s => s.nodeId === 'alert_unfulfilled_slack'), false);
  assert.equal(unfulfilledNeg.steps.at(-1)!.nodeId, 'skip_already_fulfilled');

  // 6. shopify-webhook-low-inventory-restock: total_available < 10 -> Slack; >= 10 or truncated -> skip
  const lowInv = stripPins(loadStandaloneFlow('shopify-webhook-low-inventory-restock.flow.json'));
  const lowInvPos = await simulateFlowDryRun(lowInv, {
    strictKernelExpr: true,
    triggerPayload: makeShopifyEnvelope('inventory_levels/update', {
      inventory_item_id: 6101,
      location_id: 101,
      available: 3,
    }, 'del_inv_1'),
    onReadOnlyTool: (node, args) => {
      assert.equal(node.tool, 'shopify_get_inventory_data');
      assert.deepEqual(args, { query: 'id:6101', max_items: 10 });
      return {
        inventory_items: [{
          inventory_item_id: '6101',
          sku: 'ESPRESSO-PRO',
          tracked: true,
          total_available: 3,
          inventory_levels: [{ location_id: '101', location_name: 'PDX-01', available: 3 }],
        }],
        count: 1,
        has_next_page: false,
        end_cursor: null,
        locations_complete: true,
        truncated: false,
      };
    },
  });
  assert.equal(lowInvPos.ok, true, JSON.stringify(lowInvPos));
  assert.equal(lowInvPos.steps.some(s => s.nodeId === 'notify_restock_slack'), true);

  const lowInvTruncated = await simulateFlowDryRun(lowInv, {
    strictKernelExpr: true,
    triggerPayload: makeShopifyEnvelope('inventory_levels/update', { inventory_item_id: 6101, available: 0 }, 'del_inv_2'),
    onReadOnlyTool: () => ({
      inventory_items: [{
        inventory_item_id: '6101',
        sku: 'ESPRESSO-PRO',
        tracked: true,
        total_available: 0,
        inventory_levels: [],
      }],
      count: 1,
      has_next_page: false,
      end_cursor: null,
      locations_complete: false,
      truncated: true,
    }),
  });
  assert.equal(lowInvTruncated.ok, true, JSON.stringify(lowInvTruncated));
  assert.equal(lowInvTruncated.steps.some(s => s.nodeId === 'notify_restock_slack'), false);
  assert.equal(lowInvTruncated.steps.at(-1)!.nodeId, 'skip_sufficient_stock');

  // 7. shopify-webhook-high-risk-approval-capture: approved -> capture + tag; rejected -> declined tag (no capture)
  const highRiskCap = stripPins(loadStandaloneFlow('shopify-webhook-high-risk-approval-capture.flow.json'));
  const capApproved = await simulateFlowDryRun(highRiskCap, {
    strictKernelExpr: true,
    triggerPayload: makeShopifyEnvelope('orders/create', {
      id: 5099,
      admin_graphql_api_id: 'gid://shopify/Order/5099',
      risk_level: 'high',
    }),
    onReadOnlyTool: () => makeOrderOutput('5099', {
      total_cents: 92000,
      total_price: '920.00',
      financial_status: 'authorized',
      tags: ['high-risk'],
    }),
  });
  assert.equal(capApproved.ok, true, JSON.stringify(capApproved));
  assert.deepEqual(capApproved.steps.map(s => s.nodeId), [
    'extract_order',
    'has_order_id',
    'get_order',
    'needs_capture_review',
    'approve_capture',
    'capture_payment',
    'tag_captured',
  ]);

  const capRejected = await simulateFlowDryRun(highRiskCap, {
    strictKernelExpr: true,
    triggerPayload: makeShopifyEnvelope('orders/create', {
      id: 5099,
      admin_graphql_api_id: 'gid://shopify/Order/5099',
      risk_level: 'high',
    }),
    onReadOnlyTool: () => makeOrderOutput('5099', {
      total_cents: 92000,
      total_price: '920.00',
      financial_status: 'authorized',
      tags: ['high-risk'],
    }),
    onApprovalDryRun: () => ({ decision: 'rejected' }),
  });
  assert.equal(capRejected.ok, true, JSON.stringify(capRejected));
  assert.equal(capRejected.steps.some(s => s.nodeId === 'capture_payment'), false);
  assert.equal(capRejected.steps.at(-1)!.nodeId, 'tag_capture_declined');

  // 8. shopify-loop-return-triage: non-null order_id -> tag + Gorgias; null order_id -> stops cleanly (P0-7)
  const loopTriage = stripPins(loadStandaloneFlow('shopify-loop-return-triage.flow.json'));
  const loopPos = await simulateFlowDryRun(loopTriage, {
    strictKernelExpr: true,
    triggerPayload: {
      deliveryId: 'del_lr_1',
      payload: { return_id: 'lr_1001', customer_email: 'returner@merchant.test' },
    },
    onReadOnlyTool: (node, args) => {
      assert.equal(node.tool, 'loop_returns_get_return');
      assert.deepEqual(args, { return_id: 'lr_1001' });
      return { return_id: 'lr_1001', order_id: '10001', refund_cents: 14900, state: 'flagged' };
    },
  });
  assert.equal(loopPos.ok, true, JSON.stringify(loopPos));
  assert.deepEqual(loopPos.steps.map(s => s.nodeId), [
    'extract_return',
    'has_required_inputs',
    'get_return',
    'has_linked_order',
    'tag_shopify_order',
    'open_return_ticket',
  ]);

  const loopNullOrder = await simulateFlowDryRun(loopTriage, {
    strictKernelExpr: true,
    triggerPayload: {
      deliveryId: 'del_lr_null',
      payload: { return_id: 'lr_no_order', customer_email: 'returner@merchant.test' },
    },
    onReadOnlyTool: () => ({ return_id: 'lr_no_order', order_id: null, state: 'open' }),
  });
  assert.equal(loopNullOrder.ok, false);
  assert.equal(loopNullOrder.error, 'STOP_AND_ERROR');
  assert.equal(loopNullOrder.steps.some(s => s.nodeId === 'tag_shopify_order'), false);

  // 9. shopify-recharge-failed-charge-recovery: active -> Klaviyo + Resend; cancelled -> skip
  const rechargeFlow = stripPins(loadStandaloneFlow('shopify-recharge-failed-charge-recovery.flow.json'));
  const rcPos = await simulateFlowDryRun(rechargeFlow, {
    strictKernelExpr: true,
    triggerPayload: {
      deliveryId: 'del_rc_1',
      payload: { subscription_id: 'rc_sub_801', charge_id: 'rc_chg_801', customer_email: 'vip-repeat@merchant.test' },
    },
    onReadOnlyTool: (node, args) => {
      assert.equal(node.tool, 'recharge_get_subscription');
      assert.deepEqual(args, { subscription_id: 'rc_sub_801' });
      return { subscription_id: 'rc_sub_801', status: 'active', next_charge_at: '2026-02-01T00:00:00Z' };
    },
  });
  assert.equal(rcPos.ok, true, JSON.stringify(rcPos));
  assert.deepEqual(rcPos.steps.map(s => s.nodeId), [
    'extract_charge',
    'has_required_fields',
    'get_subscription',
    'is_active_subscription',
    'track_dunning_klaviyo',
    'send_recovery_email',
  ]);

  const rcInactive = await simulateFlowDryRun(rechargeFlow, {
    strictKernelExpr: true,
    triggerPayload: {
      deliveryId: 'del_rc_2',
      payload: { subscription_id: 'rc_sub_802', charge_id: 'rc_chg_802', customer_email: 'first-time@merchant.test' },
    },
    onReadOnlyTool: () => ({ subscription_id: 'rc_sub_802', status: 'cancelled' }),
  });
  assert.equal(rcInactive.ok, true, JSON.stringify(rcInactive));
  assert.equal(rcInactive.steps.some(s => s.nodeId === 'send_recovery_email'), false);
  assert.equal(rcInactive.steps.at(-1)!.nodeId, 'skip_inactive_subscription');

  // 10. shopify-vip-order-thank-you-email: VIP buyer -> tag customer + Resend; standard buyer -> skip
  const vipThanks = stripPins(loadStandaloneFlow('shopify-vip-order-thank-you-email.flow.json'));
  const vipPos = await simulateFlowDryRun(vipThanks, {
    strictKernelExpr: true,
    triggerPayload: makeShopifyEnvelope('orders/paid', {
      id: 5001,
      admin_graphql_api_id: 'gid://shopify/Order/5001',
      customer: { id: 8001, admin_graphql_api_id: 'gid://shopify/Customer/8001' },
    }),
    onReadOnlyTool: (node) => {
      if (node.tool === 'shopify_get_order') return makeOrderOutput('5001', { total_cents: 65000, total_price: '650.00' });
      return {
        customer_id: '8001',
        email: 'vip-repeat@merchant.test',
        first_name: 'Maya',
        last_name: 'Chen',
        state: 'enabled',
        tags: ['repeat'],
        orders_count: 5,
        total_spent: '1850.00',
        currency: 'USD',
        email_marketing_consent: 'subscribed',
      };
    },
  });
  assert.equal(vipPos.ok, true, JSON.stringify(vipPos));
  assert.deepEqual(vipPos.steps.map(s => s.nodeId), [
    'extract_order_customer',
    'has_required_ids',
    'get_order',
    'get_customer',
    'is_vip_buyer',
    'tag_vip_customer',
    'send_vip_thank_you',
  ]);

  const vipNeg = await simulateFlowDryRun(vipThanks, {
    strictKernelExpr: true,
    triggerPayload: makeShopifyEnvelope('orders/paid', {
      id: 5002,
      admin_graphql_api_id: 'gid://shopify/Order/5002',
      customer: { id: 8002, admin_graphql_api_id: 'gid://shopify/Customer/8002' },
    }),
    onReadOnlyTool: (node) => {
      if (node.tool === 'shopify_get_order') return makeOrderOutput('5002', { total_cents: 4500, total_price: '45.00' });
      return {
        customer_id: '8002',
        email: 'first-time@merchant.test',
        first_name: 'Alex',
        last_name: 'Rivera',
        state: 'enabled',
        tags: [],
        orders_count: 1,
        total_spent: '45.00',
        currency: 'USD',
        email_marketing_consent: 'subscribed',
      };
    },
  });
  assert.equal(vipNeg.ok, true, JSON.stringify(vipNeg));
  assert.equal(vipNeg.steps.some(s => s.nodeId === 'send_vip_thank_you'), false);
  assert.equal(vipNeg.steps.at(-1)!.nodeId, 'skip_standard_buyer');
});
