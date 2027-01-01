import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import {
  scanRawSecrets,
  simulateFlowDryRun,
  validateFlowDefinition,
  type ToolSchemaPinDescriptor,
} from '@archwayai/flows-config';
import { STANDALONE_SHOPIFY_RECIPE_CATALOG, collectScopedFlowNodes } from '@archwayai/flows-extensions';
import { resolveTriggerWebhookProvider, verifyProviderWebhook } from '../../../apps/api/dist/webhook-providers.js';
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
    presentment_total_price: '650.00',
    presentment_currency: 'USD',
    capturable_amount: null,
    capturable_currency: null,
    authorization_transaction_id: null,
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

test('all 10 examples/standalone/*.flow.json validate strictly (TS + WASM) against bundled 60-tool commerce-mcp registry with zero UNKNOWN_TOOL findings', async () => {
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

  assert.equal(STANDALONE_SHOPIFY_RECIPE_CATALOG.length, 10, 'STANDALONE_SHOPIFY_RECIPE_CATALOG must expose all 10 standalone workflows');
  const recipesBySlug = new Map(STANDALONE_SHOPIFY_RECIPE_CATALOG.map(item => [item.slug, item]));

  for (const filename of actualFiles) {
    const definition = loadStandaloneFlow(filename);
    const slug = filename.replace(/\.flow\.json$/, '');
    assert.equal(definition.slug, slug, `${filename} slug mismatch`);

    // Exact 1:1 parity across ALL 10 recipes in STANDALONE_SHOPIFY_RECIPE_CATALOG
    const catalogRecipe = recipesBySlug.get(slug);
    assert.ok(catalogRecipe, `${filename} missing from STANDALONE_SHOPIFY_RECIPE_CATALOG`);
    assert.deepEqual(definition, catalogRecipe.buildDefinition(), `${filename} drifted from STANDALONE_SHOPIFY_RECIPE_CATALOG`);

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

test('all 6 new standalone workflows dry-run cleanly unpinned across positive and safety-guard branches', async () => {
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

  // 7. shopify-webhook-high-risk-approval-capture (P0-3 & P0-4):
  // - Multi-currency order (USD 610.00 shop / EUR 550.00 presentment + single EUR auth) captures EUR 550.00 (NEVER USD 610.00)
  // - SUCCESS capture (captured: true) routes to tag_captured; PENDING/AWAITING_RESPONSE (captured: false) routes to tag_capture_pending
  // - Ambiguous multiple-authorization order (authorization_transaction_id: null) stops before approval without capturing
  const highRiskCap = stripPins(loadStandaloneFlow('shopify-webhook-high-risk-approval-capture.flow.json'));

  // 7a. Unpinned capture_payment verifies warrant governedArgs AND approval presentation bind EUR 550.00 presentment money (never USD 610.00)
  let capturedApprovalInput: Record<string, unknown> | undefined;
  const approveCaptureNode = (highRiskCap.nodes as Array<Record<string, unknown>>).find(n => n.id === 'approve_capture')!;
  assert.deepEqual(approveCaptureNode.currency, { $expr: 'steps.get_order.output.capturable_currency' });
  assert.equal(approveCaptureNode.amountCents, undefined);
  assert.equal(typeof (approveCaptureNode.subject as { $expr?: string })?.$expr, 'string');
  assert.match((approveCaptureNode.subject as { $expr: string }).$expr, /capturable_amount.*capturable_currency/);

  const capMultiCurrencyArgsRun = await simulateFlowDryRun(highRiskCap, {
    strictKernelExpr: true,
    triggerPayload: makeShopifyEnvelope('orders/create', {
      id: 5098,
      admin_graphql_api_id: 'gid://shopify/Order/5098',
      risk_level: 'high',
    }),
    onReadOnlyTool: () => makeOrderOutput('5098', {
      total_cents: 61000,
      total_price: '610.00',
      currency: 'USD',
      presentment_total_price: '550.00',
      presentment_currency: 'EUR',
      capturable_amount: '550.00',
      capturable_currency: 'EUR',
      authorization_transaction_id: 'auth_eur_5098',
      financial_status: 'authorized',
      tags: ['high-risk'],
    }),
    onApprovalDryRun: (_node, input) => {
      capturedApprovalInput = input as Record<string, unknown>;
      return {
        decision: 'approved',
        warrant: { actionId: 'dry_run_action_approve_capture', warrantId: 'dry_run_warrant_approve_capture' },
        dryRun: true,
      };
    },
  });
  assert.equal(capMultiCurrencyArgsRun.ok, true, JSON.stringify(capMultiCurrencyArgsRun));
  assert.equal(capturedApprovalInput?.amount, '550.00');
  assert.equal(capturedApprovalInput?.currency, 'EUR');
  assert.equal(capturedApprovalInput?.capturable_amount, '550.00');
  assert.equal(capturedApprovalInput?.capturable_currency, 'EUR');
  assert.equal(capturedApprovalInput?.shop_total_price, '610.00');
  assert.equal(capturedApprovalInput?.shop_currency, 'USD');
  const captureStepArgs = (
    capMultiCurrencyArgsRun.steps.find(s => s.nodeId === 'capture_payment')!.output as { args: Record<string, unknown> }
  ).args;
  assert.deepEqual(captureStepArgs, {
    order_id: '5098',
    parent_transaction_id: 'auth_eur_5098',
    amount: '550.00',
    currency: 'EUR',
  });

  // 7b. Confirmed capture (captured: true) routes to tag_captured (payment-captured-approved)
  const capConfirmedFlow = structuredClone(highRiskCap);
  capConfirmedFlow.pinData = {
    capture_payment: {
      order_id: '5098',
      transaction_id: 'cap_eur_5098',
      status: 'success',
      captured: true,
      pending: false,
      amount: '550.00',
      currency: 'EUR',
    },
  };
  const capApproved = await simulateFlowDryRun(capConfirmedFlow, {
    strictKernelExpr: true,
    triggerPayload: makeShopifyEnvelope('orders/create', {
      id: 5098,
      admin_graphql_api_id: 'gid://shopify/Order/5098',
      risk_level: 'high',
    }),
    onReadOnlyTool: () => makeOrderOutput('5098', {
      total_cents: 61000,
      total_price: '610.00',
      currency: 'USD',
      presentment_total_price: '550.00',
      presentment_currency: 'EUR',
      capturable_amount: '550.00',
      capturable_currency: 'EUR',
      authorization_transaction_id: 'auth_eur_5098',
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
    'has_unambiguous_authorization',
    'approve_capture',
    'capture_payment',
    'capture_confirmed',
    'tag_captured',
  ]);
  assert.deepEqual(
    (capApproved.steps.find(s => s.nodeId === 'tag_captured')!.output as { args: Record<string, unknown> }).args,
    { order_id: '5098', tag: 'payment-captured-approved' },
  );

  // 7c. Pending / AWAITING_RESPONSE capture (captured: false, pending: true) routes to tag_capture_pending and NEVER tag_captured
  const capPendingFlow = structuredClone(highRiskCap);
  capPendingFlow.pinData = {
    capture_payment: {
      order_id: '5097',
      transaction_id: 'cap_pend_5097',
      status: 'pending',
      captured: false,
      pending: true,
      amount: '550.00',
      currency: 'EUR',
    },
  };
  const capPending = await simulateFlowDryRun(capPendingFlow, {
    strictKernelExpr: true,
    triggerPayload: makeShopifyEnvelope('orders/create', {
      id: 5097,
      admin_graphql_api_id: 'gid://shopify/Order/5097',
      risk_level: 'high',
    }),
    onReadOnlyTool: () => makeOrderOutput('5097', {
      total_cents: 61000,
      total_price: '610.00',
      currency: 'USD',
      presentment_total_price: '550.00',
      presentment_currency: 'EUR',
      capturable_amount: '550.00',
      capturable_currency: 'EUR',
      authorization_transaction_id: 'auth_eur_5097',
      financial_status: 'authorized',
      tags: ['high-risk'],
    }),
  });
  assert.equal(capPending.ok, true, JSON.stringify(capPending));
  assert.equal(capPending.steps.some(s => s.nodeId === 'tag_captured'), false);
  assert.deepEqual(capPending.steps.map(s => s.nodeId), [
    'extract_order',
    'has_order_id',
    'get_order',
    'needs_capture_review',
    'has_unambiguous_authorization',
    'approve_capture',
    'capture_payment',
    'capture_confirmed',
    'tag_capture_pending',
  ]);
  assert.deepEqual(
    (capPending.steps.find(s => s.nodeId === 'tag_capture_pending')!.output as { args: Record<string, unknown> }).args,
    { order_id: '5097', tag: 'payment-capture-pending-reconciliation' },
  );

  // 7d. Ambiguous multiple-authorization order (authorization_transaction_id: null) stops before approval without capturing
  const capAmbiguous = await simulateFlowDryRun(highRiskCap, {
    strictKernelExpr: true,
    triggerPayload: makeShopifyEnvelope('orders/create', {
      id: 5096,
      admin_graphql_api_id: 'gid://shopify/Order/5096',
      risk_level: 'high',
    }),
    onReadOnlyTool: () => makeOrderOutput('5096', {
      total_cents: 92000,
      total_price: '920.00',
      currency: 'USD',
      presentment_total_price: '920.00',
      presentment_currency: 'USD',
      capturable_amount: null,
      capturable_currency: null,
      authorization_transaction_id: null,
      financial_status: 'authorized',
      tags: ['high-risk'],
    }),
  });
  assert.equal(capAmbiguous.ok, true, JSON.stringify(capAmbiguous));
  assert.equal(capAmbiguous.steps.some(s => s.nodeId === 'approve_capture'), false);
  assert.equal(capAmbiguous.steps.some(s => s.nodeId === 'capture_payment'), false);
  assert.equal(capAmbiguous.steps.at(-1)!.nodeId, 'skip_manual_capture_review');

  // 7e. Rejected approval tags capture-review-declined with zero capture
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
      currency: 'USD',
      presentment_total_price: '920.00',
      presentment_currency: 'USD',
      capturable_amount: '920.00',
      capturable_currency: 'USD',
      authorization_transaction_id: 'auth_5099',
      financial_status: 'authorized',
      tags: ['high-risk'],
    }),
    onApprovalDryRun: () => ({ decision: 'rejected' }),
  });
  assert.equal(capRejected.ok, true, JSON.stringify(capRejected));
  assert.equal(capRejected.steps.some(s => s.nodeId === 'capture_payment'), false);
  assert.equal(capRejected.steps.at(-1)!.nodeId, 'tag_capture_declined');

  // 8. shopify-loop-return-triage (Astra 6.3 v5 P0-1 & P0-2 official Loop Return payloads, string customer vs object, and strict provider_order_id gate)
  const loopTriage = stripPins(loadStandaloneFlow('shopify-loop-return-triage.flow.json'));
  for (const [label, triggerPayload, expectedReturnId, expectedEmail] of [
    ['official raw Loop payload (customer_detail.email + string customer)', { id: 987654, state: 'open', customer: 'audit@example.test', customer_detail: { email: 'audit@example.test' }, order_id: 3838173, provider_order_id: '9007199254740993' }, '987654', 'audit@example.test'],
    ['official wrapped Loop payload (customer_detail.email)', { deliveryId: 'del_lr_off', payload: { id: 987655, customer_detail: { email: 'wrapped-audit@example.test' }, order_id: 3838173, provider_order_id: '10001' } }, '987655', 'wrapped-audit@example.test'],
    ['official raw string-only customer', { id: 987656, customer: 'string-customer@example.test' }, '987656', 'string-customer@example.test'],
    ['official wrapped string-only customer', { deliveryId: 'del_lr_str', payload: { id: 987657, customer: 'wrapped-string@example.test' } }, '987657', 'wrapped-string@example.test'],
    ['wrapped return_id + customer_email', { deliveryId: 'del_lr_1', payload: { return_id: 'lr_1001', customer_email: 'returner@merchant.test' } }, 'lr_1001', 'returner@merchant.test'],
    ['wrapped numeric id fallback', { deliveryId: 'del_lr_2', payload: { id: 4402, email: 'wrapped-id@merchant.test' } }, '4402', 'wrapped-id@merchant.test'],
    ['raw top-level id', { id: 4401, customer_email: 'raw-loop@merchant.test' }, '4401', 'raw-loop@merchant.test'],
    ['raw return_id + nested customer.email', { return_id: 'lr_raw_9', customer: { email: 'nested-loop@merchant.test' } }, 'lr_raw_9', 'nested-loop@merchant.test'],
  ] as const) {
    const loopPos = await simulateFlowDryRun(loopTriage, {
      strictKernelExpr: true,
      triggerPayload,
      onReadOnlyTool: (node, args) => {
        assert.equal(node.tool, 'loop_returns_get_return', label);
        assert.deepEqual(args, { return_id: expectedReturnId }, label);
        return {
          return_id: expectedReturnId,
          order_id: '9007199254740993',
          provider_order_id: '9007199254740993',
          loop_order_id: '3838173',
          refund_cents: 14900,
          state: 'flagged',
        };
      },
    });
    assert.equal(loopPos.ok, true, `${label}: ${JSON.stringify(loopPos)}`);
    assert.equal(loopPos.steps.some(s => s.nodeId === 'tag_shopify_order'), true, label);
    assert.equal(
      (loopPos.steps.find(s => s.nodeId === 'tag_shopify_order')!.output as { args: Record<string, unknown> }).args.order_id,
      '9007199254740993',
      label,
    );
    assert.equal(
      (loopPos.steps.find(s => s.nodeId === 'open_return_ticket')!.output as { args: Record<string, unknown> }).args.customer_email,
      expectedEmail,
      label,
    );
  }

  for (const missingPayload of [
    { customer_email: 'missing-id@merchant.test' },
    { deliveryId: 'del_lr_missing', payload: { customer_email: 'missing-id@merchant.test' } },
    { id: 4409, customer: { name: 'Object Without Email' } },
    { id: 4410, customer: 'not-an-email-string' },
  ]) {
    const loopMissing = await simulateFlowDryRun(loopTriage, {
      strictKernelExpr: true,
      triggerPayload: missingPayload,
    });
    assert.equal(loopMissing.ok, false, JSON.stringify(missingPayload));
    assert.equal(loopMissing.error, 'STOP_AND_ERROR', JSON.stringify(missingPayload));
    assert.equal(loopMissing.steps.some(s => s.nodeId === 'get_return'), false, JSON.stringify(missingPayload));
  }

  // P0-2: Loop internal loop_order_id: '3838173' with provider_order_id: null MUST stop without tagging Shopify
  const loopNullOrder = await simulateFlowDryRun(loopTriage, {
    strictKernelExpr: true,
    triggerPayload: {
      deliveryId: 'del_lr_null',
      payload: { id: 'lr_no_order', customer: 'returner@merchant.test', order_id: 3838173 },
    },
    onReadOnlyTool: () => ({
      return_id: 'lr_no_order',
      order_id: null,
      provider_order_id: null,
      loop_order_id: '3838173',
      state: 'open',
    }),
  });
  assert.equal(loopNullOrder.ok, false);
  assert.equal(loopNullOrder.error, 'STOP_AND_ERROR');
  assert.equal(loopNullOrder.steps.some(s => s.nodeId === 'tag_shopify_order'), false);

  // 9. shopify-recharge-failed-charge-recovery (Astra 6.3 v5 P0-1 official 2021-11 failed-charge contract, status gating, and multi-subscription safety)
  const rechargeFlow = stripPins(loadStandaloneFlow('shopify-recharge-failed-charge-recovery.flow.json'));
  for (const [label, triggerPayload, expectedSubId, expectedChargeId, expectedEmail] of [
    [
      'official Recharge 2021-11 raw failed charge payload',
      {
        charge: {
          id: 123,
          status: 'error',
          customer: { email: 'audit@example.test' },
          line_items: [{ purchase_item_type: 'subscription', purchase_item_id: 456 }],
        },
      },
      '456',
      '123',
      'audit@example.test',
    ],
    [
      'official Recharge 2021-11 wrapped failed charge with mixed onetime + subscription line_items',
      {
        deliveryId: 'del_rc_2021_11',
        payload: {
          charge: {
            id: 124,
            status: 'ERROR',
            customer: { email: 'wrapped-audit@example.test' },
            line_items: [
              { purchase_item_type: 'onetime', purchase_item_id: 999 },
              { purchase_item_type: 'subscription', purchase_item_id: 457 },
            ],
          },
        },
      },
      '457',
      '124',
      'wrapped-audit@example.test',
    ],
    [
      'official Recharge 2021-11 duplicate line items for same subscription ID deduplicate cleanly',
      {
        charge: {
          id: 125,
          status: 'failed',
          customer: { email: 'dedupe-sub@example.test' },
          line_items: [
            { purchase_item_type: 'subscription', purchase_item_id: 458 },
            { purchase_item_type: 'subscription', subscription_id: 458 },
          ],
        },
      },
      '458',
      '125',
      'dedupe-sub@example.test',
    ],
    [
      'wrapped flat payload with eventType charge/failed',
      { deliveryId: 'del_rc_1', eventType: 'charge/failed', payload: { subscription_id: 'rc_sub_801', charge_id: 'rc_chg_801', customer_email: 'vip-repeat@merchant.test' } },
      'rc_sub_801',
      'rc_chg_801',
      'vip-repeat@merchant.test',
    ],
    [
      'wrapped nested charge payload with status declined',
      { deliveryId: 'del_rc_nested', payload: { charge: { id: 8802, status: 'declined', subscription_id: 7702, email: 'nested-wrapped@merchant.test' } } },
      '7702',
      '8802',
      'nested-wrapped@merchant.test',
    ],
    [
      'raw top-level flat payload with topic charge/max_retries_reached',
      { topic: 'charge/max_retries_reached', subscription_id: 'rc_raw_1', charge_id: 'chg_raw_1', customer: { email: 'raw-rc@merchant.test' } },
      'rc_raw_1',
      'chg_raw_1',
      'raw-rc@merchant.test',
    ],
  ] as const) {
    const rcPos = await simulateFlowDryRun(rechargeFlow, {
      strictKernelExpr: true,
      triggerPayload,
      onReadOnlyTool: (node, args) => {
        assert.equal(node.tool, 'recharge_get_subscription', label);
        assert.deepEqual(args, { subscription_id: expectedSubId }, label);
        return { subscription_id: expectedSubId, status: 'active', next_charge_at: '2026-02-01T00:00:00Z' };
      },
    });
    assert.equal(rcPos.ok, true, `${label}: ${JSON.stringify(rcPos)}`);
    assert.equal(rcPos.steps.some(s => s.nodeId === 'track_dunning_klaviyo'), true, label);
    assert.equal(rcPos.steps.some(s => s.nodeId === 'send_recovery_email'), true, label);
    assert.equal(
      (rcPos.steps.find(s => s.nodeId === 'track_dunning_klaviyo')!.output as { args: Record<string, unknown> }).args.event_id,
      `recharge-failed-charge:${expectedChargeId}`,
      label,
    );
    assert.equal(
      (rcPos.steps.find(s => s.nodeId === 'send_recovery_email')!.output as { args: Record<string, unknown> }).args.to,
      expectedEmail,
      label,
    );
  }

  // Non-failed events (status: "success", "queued", or unrelated events) MUST stop cleanly with ZERO Recharge/Klaviyo/Resend calls
  for (const [label, nonFailedPayload] of [
    ['status: success', { charge: { id: 201, status: 'success', customer: { email: 'ok@example.test' }, line_items: [{ purchase_item_type: 'subscription', purchase_item_id: 456 }] } }],
    ['status: queued', { charge: { id: 202, status: 'queued', customer: { email: 'ok@example.test' }, line_items: [{ purchase_item_type: 'subscription', purchase_item_id: 456 }] } }],
    ['unrelated event without failed status/topic', { topic: 'order/created', charge: { id: 203, customer: { email: 'ok@example.test' }, line_items: [{ purchase_item_type: 'subscription', purchase_item_id: 456 }] } }],
    ['contradictory success status under charge/failed topic', { eventType: 'charge/failed', payload: { charge: { id: 204, status: 'success', customer: { email: 'ok@example.test' }, line_items: [{ purchase_item_type: 'subscription', purchase_item_id: 456 }] } } }],
  ] as const) {
    const rcSkipped = await simulateFlowDryRun(rechargeFlow, {
      strictKernelExpr: true,
      triggerPayload: nonFailedPayload,
      onReadOnlyTool: () => {
        throw new Error(`${label} must not call recharge_get_subscription`);
      },
    });
    assert.equal(rcSkipped.ok, true, `${label}: ${JSON.stringify(rcSkipped)}`);
    assert.equal(rcSkipped.steps.at(-1)!.nodeId, 'skip_non_failed_charge', label);
    assert.equal(rcSkipped.steps.some(s => s.nodeId === 'track_dunning_klaviyo'), false, label);
    assert.equal(rcSkipped.steps.some(s => s.nodeId === 'send_recovery_email'), false, label);
  }

  // Multiple distinct subscription line items MUST flag multiple_subscriptions: true and stop cleanly without guessing
  const rcMultiSub = await simulateFlowDryRun(rechargeFlow, {
    strictKernelExpr: true,
    triggerPayload: {
      charge: {
        id: 301,
        status: 'error',
        customer: { email: 'multi@example.test' },
        line_items: [
          { purchase_item_type: 'subscription', purchase_item_id: 456 },
          { purchase_item_type: 'subscription', purchase_item_id: 789 },
        ],
      },
    },
    onReadOnlyTool: () => {
      throw new Error('multi-subscription charge must not guess and call recharge_get_subscription');
    },
  });
  assert.equal(rcMultiSub.ok, false);
  assert.equal(rcMultiSub.error, 'STOP_AND_ERROR');
  assert.equal(
    (rcMultiSub.steps.find(s => s.nodeId === 'flag_multiple_subscriptions')!.output as { multiple_subscriptions: boolean }).multiple_subscriptions,
    true,
  );
  assert.equal(rcMultiSub.steps.some(s => s.nodeId === 'get_subscription'), false);
  assert.equal(rcMultiSub.steps.some(s => s.nodeId === 'track_dunning_klaviyo'), false);
  assert.equal(rcMultiSub.steps.some(s => s.nodeId === 'send_recovery_email'), false);

  // Missing subscription_id or charge_id (including onetime-only line_items or generic id only) MUST stop without falling back to charge.id or generic id
  for (const missingRcPayload of [
    { status: 'error', charge_id: 'chg_only', customer_email: 'missing-sub@merchant.test' },
    { deliveryId: 'del_rc_missing', eventType: 'charge/failed', payload: { charge_id: 'chg_only', customer_email: 'missing-sub@merchant.test' } },
    { charge: { id: 302, status: 'error', customer: { email: 'onetime@example.test' }, line_items: [{ purchase_item_type: 'onetime', purchase_item_id: 999 }] } },
    { id: 303, status: 'error', subscription_id: '456', customer_email: 'generic-id@example.test' },
  ]) {
    const rcMissing = await simulateFlowDryRun(rechargeFlow, {
      strictKernelExpr: true,
      triggerPayload: missingRcPayload,
    });
    assert.equal(rcMissing.ok, false, JSON.stringify(missingRcPayload));
    assert.equal(rcMissing.error, 'STOP_AND_ERROR', JSON.stringify(missingRcPayload));
    assert.equal(rcMissing.steps.some(s => s.nodeId === 'get_subscription'), false, JSON.stringify(missingRcPayload));
  }

  const rcInactive = await simulateFlowDryRun(rechargeFlow, {
    strictKernelExpr: true,
    triggerPayload: {
      deliveryId: 'del_rc_2',
      eventType: 'charge/failed',
      payload: {
        charge: {
          id: 'rc_chg_802',
          status: 'error',
          customer: { email: 'first-time@merchant.test' },
          line_items: [{ purchase_item_type: 'subscription', purchase_item_id: 'rc_sub_802' }],
        },
      },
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

  // 2. shopify-webhook-high-value-hold-slack delayed Shopify fulfillment routing:
  // (a) Initial [] fulfillment orders waits 60s -> refresh_order_routing finds open FO -> rejoins Slack + approval + hold
  const holdSlack = stripPins(loadStandaloneFlow('shopify-webhook-high-value-hold-slack.flow.json'));
  const delayedHoldRun = await simulateFlowDryRun(holdSlack, {
    strictKernelExpr: true,
    triggerPayload: makeShopifyEnvelope('orders/create', {
      id: 5055,
      admin_graphql_api_id: 'gid://shopify/Order/5055',
      name: '#5055',
    }),
    onReadOnlyTool: (node) => {
      if (node.id === 'get_order') {
        return makeOrderOutput('5055', {
          total_cents: 78500,
          total_price: '785.00',
          fulfillment_orders: [],
          holdable_fulfillment_orders: [],
        });
      }
      assert.equal(node.id, 'refresh_order_routing');
      return makeOrderOutput('5055', {
        total_cents: 78500,
        total_price: '785.00',
        fulfillment_orders: [{ id: '995055', status: 'open' }],
        holdable_fulfillment_orders: [{ id: '995055', status: 'open' }],
      });
    },
  });
  assert.equal(delayedHoldRun.ok, true, JSON.stringify(delayedHoldRun));
  assert.equal(delayedHoldRun.steps.some(s => s.nodeId === 'wait_for_fulfillment_routing'), true);
  assert.equal(delayedHoldRun.steps.some(s => s.nodeId === 'refresh_order_routing'), true);
  assert.equal(delayedHoldRun.steps.some(s => s.nodeId === 'alert_unrouted_high_value_order'), false);
  assert.deepEqual(
    delayedHoldRun.steps
      .filter(s => s.nodeId === 'hold_fulfillment')
      .map(s => (s.output as { args: Record<string, unknown> }).args.fulfillment_order_id),
    ['995055'],
  );

  // (b) Initial [] and refreshed [] still zero holdable FOs -> tags Shopify FIRST (high-value-routing-manual-review) then escalates to #ops-orders via alert_unrouted_high_value_order
  const stillUnroutedRun = await simulateFlowDryRun(holdSlack, {
    strictKernelExpr: true,
    triggerPayload: makeShopifyEnvelope('orders/create', {
      id: 5056,
      admin_graphql_api_id: 'gid://shopify/Order/5056',
      name: '#5056',
    }),
    onReadOnlyTool: () => makeOrderOutput('5056', {
      total_cents: 78500,
      total_price: '785.00',
      fulfillment_orders: [],
      holdable_fulfillment_orders: [],
    }),
  });
  assert.equal(stillUnroutedRun.ok, true, JSON.stringify(stillUnroutedRun));
  assert.equal(stillUnroutedRun.steps.some(s => s.nodeId === 'wait_for_fulfillment_routing'), true);
  assert.equal(stillUnroutedRun.steps.some(s => s.nodeId === 'refresh_order_routing'), true);
  assert.equal(stillUnroutedRun.steps.some(s => s.nodeId === 'hold_fulfillment'), false);
  const tagIdx = stillUnroutedRun.steps.findIndex(s => s.nodeId === 'tag_unrouted_high_value_review');
  const alertIdx = stillUnroutedRun.steps.findIndex(s => s.nodeId === 'alert_unrouted_high_value_order');
  assert.ok(tagIdx >= 0 && alertIdx === tagIdx + 1, 'Shopify tag must run immediately before Slack alert');
  assert.deepEqual(
    (stillUnroutedRun.steps[tagIdx]!.output as { args: Record<string, unknown> }).args,
    { order_id: '5056', tag: 'high-value-routing-manual-review' },
  );
  assert.equal(stillUnroutedRun.steps.at(-1)!.nodeId, 'alert_unrouted_high_value_order');
  const unroutedAlertArgs = (stillUnroutedRun.steps.at(-1)!.output as { args: Record<string, unknown> }).args;
  assert.equal(unroutedAlertArgs.channel, '#ops-orders');
  assert.match(String(unroutedAlertArgs.text), /#5056/);

  // (c) P1-7 / P1-3: Truncated fulfillment orders (>250) tag high-value-routing-manual-review AND still proceed to holds;
  // BOTH tag_truncated_high_value_review and notify_slack declare onError: { strategy: 'route' } so outages never block holds
  const holdNodes = holdSlack.nodes as Array<Record<string, unknown>>;
  const holdEdges = holdSlack.edges as Array<Record<string, unknown>>;
  assert.deepEqual(holdNodes.find(n => n.id === 'tag_truncated_high_value_review')!.onError, { strategy: 'route' });
  assert.ok(holdEdges.some(e => e.from === 'tag_truncated_high_value_review' && e.port === 'error' && e.to === 'notify_slack'));
  assert.deepEqual(holdNodes.find(n => n.id === 'notify_slack')!.onError, { strategy: 'route' });
  assert.ok(holdEdges.some(e => e.from === 'notify_slack' && e.port === 'error' && e.to === 'hold_each_fulfillment_order'));

  const truncatedHoldRun = await simulateFlowDryRun(holdSlack, {
    strictKernelExpr: true,
    triggerPayload: makeShopifyEnvelope('orders/create', {
      id: 5058,
      admin_graphql_api_id: 'gid://shopify/Order/5058',
      name: '#5058',
    }),
    onReadOnlyTool: () => makeOrderOutput('5058', {
      total_cents: 78500,
      total_price: '785.00',
      fulfillment_orders: [{ id: '995058', status: 'open' }],
      holdable_fulfillment_orders: [{ id: '995058', status: 'open' }],
      fulfillment_orders_truncated: true,
    }),
  });
  assert.equal(truncatedHoldRun.ok, true, JSON.stringify(truncatedHoldRun));
  assert.deepEqual(
    (truncatedHoldRun.steps.find(s => s.nodeId === 'tag_truncated_high_value_review')!.output as { args: Record<string, unknown> }).args,
    { order_id: '5058', tag: 'high-value-routing-manual-review' },
  );
  assert.deepEqual(
    truncatedHoldRun.steps.filter(s => s.nodeId === 'hold_fulfillment').map(s => (s.output as { args: Record<string, unknown> }).args.fulfillment_order_id),
    ['995058'],
  );

  // (d) P1-3 reconciliation_required (captured: false, pending: false) routes to tag_capture_pending and NEVER tag_captured
  const capReconcileFlow = structuredClone(highRiskCap);
  capReconcileFlow.pinData = {
    capture_payment: {
      order_id: '5095',
      transaction_id: 'cap_drift_5095',
      status: 'reconciliation_required',
      captured: false,
      pending: false,
      amount: '20.00',
      currency: 'CAD',
    },
  };
  const capReconcile = await simulateFlowDryRun(capReconcileFlow, {
    strictKernelExpr: true,
    triggerPayload: makeShopifyEnvelope('orders/create', {
      id: 5095,
      admin_graphql_api_id: 'gid://shopify/Order/5095',
      risk_level: 'high',
    }),
    onReadOnlyTool: () => makeOrderOutput('5095', {
      total_cents: 10000,
      total_price: '100.00',
      currency: 'USD',
      presentment_total_price: '100.00',
      presentment_currency: 'USD',
      capturable_amount: '100.00',
      capturable_currency: 'USD',
      authorization_transaction_id: 'auth_5095',
      financial_status: 'authorized',
      tags: ['high-risk'],
    }),
  });
  assert.equal(capReconcile.ok, true, JSON.stringify(capReconcile));
  assert.equal(capReconcile.steps.some(s => s.nodeId === 'tag_captured'), false);
  assert.deepEqual(
    (capReconcile.steps.find(s => s.nodeId === 'tag_capture_pending')!.output as { args: Record<string, unknown> }).args,
    { order_id: '5095', tag: 'payment-capture-pending-reconciliation' },
  );

  // (e) P1-8 Astra repro: shopify-webhook-customer-vip-klaviyo never falls back to Shopify customer_id as Klaviyo profile_id
  const vipKlaviyoFlow = stripPins(loadStandaloneFlow('shopify-webhook-customer-vip-klaviyo.flow.json'));

  // Case 1: get_customer.email is null, webhook email present -> uses webhook email
  const vipWebhookEmailRun = await simulateFlowDryRun(vipKlaviyoFlow, {
    strictKernelExpr: true,
    triggerPayload: makeShopifyEnvelope('orders/paid', {
      id: 6111,
      admin_graphql_api_id: 'gid://shopify/Order/6111',
      email: 'webhook-vip@shop.test',
      customer: { id: 111 },
    }),
    onReadOnlyTool: () => ({
      customer_id: '111',
      email: null,
      first_name: 'Repeat',
      last_name: 'Buyer',
      state: 'enabled',
      tags: [],
      orders_count: 3,
      total_spent: '450.00',
      currency: 'USD',
      email_marketing_consent: null,
    }),
  });
  assert.equal(vipWebhookEmailRun.ok, true, JSON.stringify(vipWebhookEmailRun));
  assert.equal(vipWebhookEmailRun.steps.some(s => s.nodeId === 'tag_vip_missing_email_review'), false);
  assert.deepEqual(
    (vipWebhookEmailRun.steps.find(s => s.nodeId === 'track_klaviyo')!.output as { args: Record<string, unknown> }).args,
    {
      profile_id: 'webhook-vip@shop.test',
      metric_name: 'VIP Order Placed',
      event_id: 'vip-order:gid://shopify/Order/6111',
    },
  );

  // Case 2: BOTH get_customer.email and webhook email are null -> skips klaviyo_track_event and tags vip-klaviyo-email-missing-review
  const vipBothNullEmailRun = await simulateFlowDryRun(vipKlaviyoFlow, {
    strictKernelExpr: true,
    triggerPayload: makeShopifyEnvelope('orders/paid', {
      id: 6112,
      admin_graphql_api_id: 'gid://shopify/Order/6112',
      email: null,
      customer: { id: 111, email: null },
    }),
    onReadOnlyTool: () => ({
      customer_id: '111',
      email: null,
      first_name: 'Repeat',
      last_name: 'Buyer',
      state: 'enabled',
      tags: [],
      orders_count: 3,
      total_spent: '450.00',
      currency: 'USD',
      email_marketing_consent: null,
    }),
  });
  assert.equal(vipBothNullEmailRun.ok, true, JSON.stringify(vipBothNullEmailRun));
  assert.equal(vipBothNullEmailRun.steps.some(s => s.nodeId === 'track_klaviyo'), false);
  assert.deepEqual(
    (vipBothNullEmailRun.steps.find(s => s.nodeId === 'tag_vip_customer')!.output as { args: Record<string, unknown> }).args,
    { customer_id: '111', tags: ['vip', 'repeat-buyer'] },
  );
  assert.deepEqual(
    (vipBothNullEmailRun.steps.find(s => s.nodeId === 'tag_vip_missing_email_review')!.output as { args: Record<string, unknown> }).args,
    { order_id: 'gid://shopify/Order/6112', tag: 'vip-klaviyo-email-missing-review' },
  );

  // Case 3 (P2-2): Malformed emails route to tag_vip_missing_email_review while valid buyer@shop.test routes to track_klaviyo
  assert.ok((vipKlaviyoFlow.nodes as Array<Record<string, unknown>>).some(n => n.id === 'has_valid_email_format'));
  assert.equal((vipKlaviyoFlow.nodes as Array<Record<string, unknown>>).some(n => n.id === 'has_verified_email'), false);
  for (const badEmail of ['@', 'a@', '@b.com', 'user@localhost', 'bad email@shop.test', 'a@b@shop.test', 'a@shop..test', 'a@shop.c']) {
    const badRun = await simulateFlowDryRun(vipKlaviyoFlow, {
      strictKernelExpr: true,
      triggerPayload: makeShopifyEnvelope('orders/paid', {
        id: 6113,
        admin_graphql_api_id: 'gid://shopify/Order/6113',
        email: badEmail,
        customer: { id: 111, email: badEmail },
      }),
      onReadOnlyTool: () => ({
        customer_id: '111',
        email: badEmail,
        first_name: 'Malformed',
        last_name: 'Buyer',
        state: 'enabled',
        tags: [],
        orders_count: 4,
        total_spent: '500.00',
        currency: 'USD',
        email_marketing_consent: null,
      }),
    });
    assert.equal(badRun.ok, true, `${badEmail}: ${JSON.stringify(badRun)}`);
    assert.equal(badRun.steps.some(s => s.nodeId === 'track_klaviyo'), false, `${badEmail} must be rejected before track_klaviyo`);
    assert.equal(badRun.steps.some(s => s.nodeId === 'tag_vip_missing_email_review'), true, `${badEmail} must tag vip-klaviyo-email-missing-review`);
  }

  const validBuyerRun = await simulateFlowDryRun(vipKlaviyoFlow, {
    strictKernelExpr: true,
    triggerPayload: makeShopifyEnvelope('orders/paid', {
      id: 6114,
      admin_graphql_api_id: 'gid://shopify/Order/6114',
      email: 'buyer@shop.test',
      customer: { id: 111, email: 'buyer@shop.test' },
    }),
    onReadOnlyTool: () => ({
      customer_id: '111',
      email: 'buyer@shop.test',
      first_name: 'Valid',
      last_name: 'Buyer',
      state: 'enabled',
      tags: [],
      orders_count: 4,
      total_spent: '500.00',
      currency: 'USD',
      email_marketing_consent: 'subscribed',
    }),
  });
  assert.equal(validBuyerRun.ok, true, JSON.stringify(validBuyerRun));
  assert.equal(validBuyerRun.steps.some(s => s.nodeId === 'tag_vip_missing_email_review'), false);
  assert.deepEqual(
    (validBuyerRun.steps.find(s => s.nodeId === 'track_klaviyo')!.output as { args: Record<string, unknown> }).args,
    {
      profile_id: 'buyer@shop.test',
      metric_name: 'VIP Order Placed',
      event_id: 'vip-order:gid://shopify/Order/6114',
    },
  );
});

test('shipped Loop Returns and Recharge standalone recipes declare native webhook providers and verify authenticated webhooks end-to-end', async () => {
  const nowSec = 1_800_000_000;
  const canonicalUrl = 'https://flows.example.test/v1/ingress/webhooks/flw_tok_standalone_native';
  const loopSecret = 'whsec_loop_returns_standalone_secret_0123456789';
  const rechargeSecret = 'recharge_standalone_client_secret_0123456789abcdef';

  const loopDef = loadStandaloneFlow('shopify-loop-return-triage.flow.json');
  const rechargeDef = loadStandaloneFlow('shopify-recharge-failed-charge-recovery.flow.json');

  // 1. Both shipped recipes validate strictly and resolve their native webhook provider + eventTypes
  assert.deepEqual(validateFlowDefinition(loopDef, { strict: true }).findings, []);
  assert.deepEqual(validateFlowDefinition(rechargeDef, { strict: true }).findings, []);

  const loopProvider = resolveTriggerWebhookProvider(loopDef);
  assert.deepEqual(loopProvider, {
    explicit: true,
    provider: 'loop_returns',
    eventTypes: ['return.created', 'return.updated'],
  });

  const rechargeProvider = resolveTriggerWebhookProvider(rechargeDef);
  assert.deepEqual(rechargeProvider, {
    explicit: true,
    provider: 'recharge',
    eventTypes: ['charge/failed'],
  });

  // 2. Loop Returns: canonical base64 HMAC-SHA256 X-Loop-Signature -> verified event -> dry-run execution
  const loopRawCreated = Buffer.from(
    '{"id":9007199254740993,"trigger":"return.created","topic":"return","customer":"returner@merchant.test","customer_detail":{"email":"returner@merchant.test"},"order_id":3838173,"provider_order_id":"9007199254740995"}',
    'utf8',
  );
  const loopSigB64 = createHmac('sha256', loopSecret).update(loopRawCreated).digest('base64');
  const loopVerified = verifyProviderWebhook({
    provider: loopProvider.provider,
    rawBody: loopRawCreated,
    headers: new Headers({
      'X-Loop-Signature': loopSigB64,
      'X-Loop-Delivery-Id': 'del_loop_e2e_1',
    }),
    secret: loopSecret,
    canonicalUrl,
    nowSec,
  });
  assert.equal(loopVerified.ok, true);
  assert.equal(loopVerified.ok && loopVerified.kind, 'event');
  if (!loopVerified.ok || loopVerified.kind !== 'event') throw new Error('expected verified Loop event');
  assert.equal(loopVerified.provider, 'loop_returns');
  assert.equal(loopVerified.eventType, 'return.created');
  assert.equal(loopVerified.verified, true);
  assert.ok(loopProvider.eventTypes!.includes(loopVerified.eventType));
  assert.equal(loopVerified.payload.id, '9007199254740993');

  const loopEnvelope = {
    provider: loopVerified.provider,
    eventType: loopVerified.eventType,
    deliveryId: loopVerified.deliveryId,
    verified: loopVerified.verified,
    receivedAt: new Date(nowSec * 1000).toISOString(),
    payload: loopVerified.payload,
  };
  const loopSim = await simulateFlowDryRun(stripPins(loopDef), {
    strictKernelExpr: true,
    triggerPayload: loopEnvelope,
    onReadOnlyTool: (node, args) => {
      assert.equal(node.tool, 'loop_returns_get_return');
      assert.deepEqual(args, { return_id: '9007199254740993' });
      return {
        return_id: '9007199254740993',
        order_id: '9007199254740995',
        provider_order_id: '9007199254740995',
        loop_order_id: '3838173',
        refund_cents: 14900,
        state: 'open',
      };
    },
  });
  assert.equal(loopSim.ok, true, JSON.stringify(loopSim));
  assert.equal(loopSim.finalStatus, 'succeeded');
  assert.deepEqual(
    (loopSim.steps.find(s => s.nodeId === 'tag_shopify_order')!.output as { args: Record<string, unknown> }).args,
    { order_id: '9007199254740995', tag: 'loop-return-triage' },
  );
  assert.equal(
    (loopSim.steps.find(s => s.nodeId === 'open_return_ticket')!.output as { args: Record<string, unknown> }).args.customer_email,
    'returner@merchant.test',
  );

  // Loop return.updated also matches recipe eventTypes, while hex-encoded / tampered Loop signatures fail closed 401
  const loopRawUpdated = Buffer.from(
    '{"id":9007199254740993,"trigger":"return.updated","topic":"return","customer":"returner@merchant.test","provider_order_id":"9007199254740995"}',
    'utf8',
  );
  const loopUpdatedVerified = verifyProviderWebhook({
    provider: loopProvider.provider,
    rawBody: loopRawUpdated,
    headers: new Headers({
      'X-Loop-Signature': createHmac('sha256', loopSecret).update(loopRawUpdated).digest('base64'),
    }),
    secret: loopSecret,
    canonicalUrl,
    nowSec,
  });
  assert.equal(loopUpdatedVerified.ok && loopUpdatedVerified.kind === 'event', true);
  if (loopUpdatedVerified.ok && loopUpdatedVerified.kind === 'event') {
    assert.equal(loopUpdatedVerified.eventType, 'return.updated');
    assert.ok(loopProvider.eventTypes!.includes(loopUpdatedVerified.eventType));
  }

  const loopWrongEncoding = verifyProviderWebhook({
    provider: loopProvider.provider,
    rawBody: loopRawCreated,
    headers: new Headers({
      'X-Loop-Signature': createHmac('sha256', loopSecret).update(loopRawCreated).digest('hex'),
    }),
    secret: loopSecret,
    canonicalUrl,
    nowSec,
  });
  assert.equal(loopWrongEncoding.ok, false);
  if (!loopWrongEncoding.ok) assert.equal(loopWrongEncoding.status, 401);

  // 3. Recharge V2: X-Recharge-Webhook-Signature + X-Recharge-Webhook-Timestamp (HMAC-SHA256 over "<ts>.<rawBody>")
  const rechargeRaw = Buffer.from(
    '{"topic":"charge/failed","charge":{"id":9007199254740993,"status":"error","customer":{"email":"subscriber@merchant.test"},"line_items":[{"purchase_item_type":"subscription","purchase_item_id":9007199254740995}]}}',
    'utf8',
  );
  const rechargeV2Mac = createHmac('sha256', rechargeSecret)
    .update(Buffer.concat([Buffer.from(`${nowSec}.`, 'utf8'), rechargeRaw]))
    .digest('hex');
  const rechargeV2 = verifyProviderWebhook({
    provider: rechargeProvider.provider,
    rawBody: rechargeRaw,
    headers: new Headers({
      'X-Recharge-Webhook-Signature': `t=${nowSec},v1=${rechargeV2Mac}`,
      'X-Recharge-Webhook-Timestamp': String(nowSec),
      'X-Recharge-Topic': 'charge/failed',
      'X-Recharge-Delivery-Id': 'del_rc_v2_e2e_1',
    }),
    secret: rechargeSecret,
    canonicalUrl,
    nowSec,
  });
  assert.equal(rechargeV2.ok, true);
  assert.equal(rechargeV2.ok && rechargeV2.kind, 'event');
  if (!rechargeV2.ok || rechargeV2.kind !== 'event') throw new Error('expected verified Recharge V2 event');
  assert.equal(rechargeV2.provider, 'recharge');
  assert.equal(rechargeV2.eventType, 'charge/failed');
  assert.equal(rechargeV2.verified, true);
  assert.ok(rechargeProvider.eventTypes!.includes(rechargeV2.eventType));

  const rechargeV2Sim = await simulateFlowDryRun(stripPins(rechargeDef), {
    strictKernelExpr: true,
    triggerPayload: {
      provider: rechargeV2.provider,
      eventType: rechargeV2.eventType,
      deliveryId: rechargeV2.deliveryId,
      verified: rechargeV2.verified,
      receivedAt: new Date(nowSec * 1000).toISOString(),
      payload: rechargeV2.payload,
    },
    onReadOnlyTool: (node, args) => {
      assert.equal(node.tool, 'recharge_get_subscription');
      assert.deepEqual(args, { subscription_id: '9007199254740995' });
      return {
        subscription_id: '9007199254740995',
        status: 'active',
        next_charge_at: '2026-02-01T00:00:00Z',
      };
    },
  });
  assert.equal(rechargeV2Sim.ok, true, JSON.stringify(rechargeV2Sim));
  assert.equal(rechargeV2Sim.finalStatus, 'succeeded');
  assert.deepEqual(
    (rechargeV2Sim.steps.find(s => s.nodeId === 'track_dunning_klaviyo')!.output as { args: Record<string, unknown> }).args,
    {
      profile_id: 'subscriber@merchant.test',
      metric_name: 'Subscription Charge Failed',
      event_id: 'recharge-failed-charge:9007199254740993',
    },
  );
  assert.equal(
    (rechargeV2Sim.steps.find(s => s.nodeId === 'send_recovery_email')!.output as { args: Record<string, unknown> }).args.to,
    'subscriber@merchant.test',
  );

  // 4. Recharge legacy: X-Recharge-Hmac-Sha256 = SHA-256(secret + rawBody) -> verified & dry-runs cleanly
  const rechargeLegacySig = createHash('sha256')
    .update(Buffer.from(rechargeSecret, 'utf8'))
    .update(rechargeRaw)
    .digest('hex');
  const rechargeLegacy = verifyProviderWebhook({
    provider: rechargeProvider.provider,
    rawBody: rechargeRaw,
    headers: new Headers({
      'X-Recharge-Hmac-Sha256': rechargeLegacySig,
      'X-Recharge-Topic': 'charge/failed',
    }),
    secret: rechargeSecret,
    canonicalUrl,
    nowSec,
  });
  assert.equal(rechargeLegacy.ok, true);
  assert.equal(rechargeLegacy.ok && rechargeLegacy.kind, 'event');
  if (!rechargeLegacy.ok || rechargeLegacy.kind !== 'event') throw new Error('expected verified Recharge legacy event');
  assert.equal(rechargeLegacy.provider, 'recharge');
  assert.equal(rechargeLegacy.eventType, 'charge/failed');
  assert.equal(rechargeLegacy.verified, true);
  assert.ok(rechargeProvider.eventTypes!.includes(rechargeLegacy.eventType));

  const rechargeLegacySim = await simulateFlowDryRun(stripPins(rechargeDef), {
    strictKernelExpr: true,
    triggerPayload: {
      provider: rechargeLegacy.provider,
      eventType: rechargeLegacy.eventType,
      verified: rechargeLegacy.verified,
      receivedAt: new Date(nowSec * 1000).toISOString(),
      payload: rechargeLegacy.payload,
    },
    onReadOnlyTool: (node, args) => {
      assert.equal(node.tool, 'recharge_get_subscription');
      assert.deepEqual(args, { subscription_id: '9007199254740995' });
      return {
        subscription_id: '9007199254740995',
        status: 'active',
        next_charge_at: '2026-02-01T00:00:00Z',
      };
    },
  });
  assert.equal(rechargeLegacySim.ok, true, JSON.stringify(rechargeLegacySim));
  assert.equal(rechargeLegacySim.finalStatus, 'succeeded');
  assert.equal(
    (rechargeLegacySim.steps.find(s => s.nodeId === 'send_recovery_email')!.output as { args: Record<string, unknown> }).args.to,
    'subscriber@merchant.test',
  );

  // 5. Recharge legacy MUST reject old wrong plain HMAC-SHA256(secret, rawBody) fail-closed 401
  const wrongPlainHmac = createHmac('sha256', rechargeSecret).update(rechargeRaw).digest('hex');
  const rechargeWrongLegacy = verifyProviderWebhook({
    provider: rechargeProvider.provider,
    rawBody: rechargeRaw,
    headers: new Headers({
      'X-Recharge-Hmac-Sha256': wrongPlainHmac,
      'X-Recharge-Topic': 'charge/failed',
    }),
    secret: rechargeSecret,
    canonicalUrl,
    nowSec,
  });
  assert.equal(rechargeWrongLegacy.ok, false);
  if (!rechargeWrongLegacy.ok) assert.equal(rechargeWrongLegacy.status, 401);
});
