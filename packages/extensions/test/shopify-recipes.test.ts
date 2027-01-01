import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { scanRawSecrets, simulateFlowDryRun, validateFlowDefinition } from '@archwayai/flows-config';
import { validateFlow } from '@archwayai/flows-kernel-wasm';
import {
  SHOPIFY_BRIDGE_SIGNATURE_CONTEXT,
  SHOPIFY_RECIPE_CATALOG,
  STANDALONE_SHOPIFY_RECIPE_CATALOG,
  createEstateExtensionRegistry,
  exportTop25ConnectTools,
  getShopifyRecipe,
  getStandaloneShopifyRecipe,
  listShopifyRecipes,
  listStandaloneShopifyRecipes,
  signShopifyFlowsBridgeRequest,
  verifyShopifyFlowsBridgeSignature,
} from '../dist/index.js';

const CATEGORIES = new Set(['retention', 'reviews', 'orders', 'inventory', 'marketing']);
const toolPins = new Map<string, string>([
  ...Object.entries(createEstateExtensionRegistry().exportConnectToolDescriptors()).map(([name, d]) => [name, d.schemaHash] as [string, string]),
  ...exportTop25ConnectTools().map(t => [t.name, t.schemaHash] as [string, string]),
]);

test('the curated Shopify catalog lists six unique, well-formed recipes', () => {
  assert.equal(SHOPIFY_RECIPE_CATALOG.length, 6);
  assert.deepEqual(SHOPIFY_RECIPE_CATALOG.map(r => r.slug), [
    'shopify-vip-churn-rescue',
    'shopify-negative-review-escalation',
    'shopify-high-intent-crm-handoff',
    'shopify-high-value-order-hold',
    'shopify-vip-spend-tier-tagging',
    'shopify-low-inventory-restock-alert',
  ]);
  for (const recipe of SHOPIFY_RECIPE_CATALOG) {
    assert.match(recipe.slug, /^[a-z0-9][a-z0-9-]{0,62}$/);
    assert.ok(recipe.title.length > 0 && recipe.summary.length > 0 && recipe.triggerLabel.length > 0, recipe.slug);
    assert.ok(CATEGORIES.has(recipe.category), recipe.slug);
    assert.ok(Number.isSafeInteger(recipe.estimatedMinutesSaved) && recipe.estimatedMinutesSaved > 0, recipe.slug);
    assert.ok(recipe.requiredModules.every(m => /^[a-z]+$/.test(m)), recipe.slug);
  }
  assert.deepEqual(getShopifyRecipe('shopify-vip-churn-rescue')?.requiredModules, ['subscriptions', 'crm', 'helpdesk', 'campaigns']);
  assert.deepEqual(getShopifyRecipe('shopify-negative-review-escalation')?.requiredModules, ['reviews', 'crm', 'helpdesk', 'campaigns']);
  assert.deepEqual(getShopifyRecipe('shopify-high-intent-crm-handoff')?.requiredModules, ['convert', 'crm', 'campaigns']);
  for (const slug of ['shopify-high-value-order-hold', 'shopify-vip-spend-tier-tagging', 'shopify-low-inventory-restock-alert']) {
    assert.deepEqual(getShopifyRecipe(slug)?.requiredModules, []);
  }
  assert.equal(getShopifyRecipe('unknown-recipe'), undefined);
  assert.equal(getShopifyRecipe('../shopify-vip-churn-rescue'), undefined);
  assert.equal(getShopifyRecipe('Shopify-VIP'), undefined);
});

test('core Shopify recipes require no Slack workspace, contain no vault refs, and approval still gates a hold', () => {
  for (const recipe of SHOPIFY_RECIPE_CATALOG.filter(item => item.requiredModules.length === 0)) {
    assert.doesNotMatch(JSON.stringify(recipe.buildDefinition()), /slack_postMessage|slack_post_message|notify_hold|vault:/);
  }
  const hold = getShopifyRecipe('shopify-high-value-order-hold')!.buildDefinition();
  assert.deepEqual(hold.edges.filter(edge => edge.to === 'hold_fulfillment'), [
    { from: 'approve_hold', port: 'approved', to: 'hold_fulfillment' },
  ]);
});

test('standalone Shopify webhook recipes expose all 10 workflows with native provider triggers and eventTypes, and pass unpinned API envelope simulations', async () => {
  assert.equal(STANDALONE_SHOPIFY_RECIPE_CATALOG.length, 10);
  assert.equal(listStandaloneShopifyRecipes().length, 10);
  assert.equal(getStandaloneShopifyRecipe('unknown'), undefined);

  const expectedWebhookTriggers: Record<string, { readonly provider: string; readonly eventTypes: string[] }> = {
    'shopify-webhook-vip-order-tag': { provider: 'shopify', eventTypes: ['orders/paid'] },
    'shopify-webhook-high-value-hold-slack': { provider: 'shopify', eventTypes: ['orders/create'] },
    'shopify-webhook-customer-vip-klaviyo': { provider: 'shopify', eventTypes: ['orders/paid'] },
    'shopify-webhook-order-cancel-triage': { provider: 'shopify', eventTypes: ['orders/cancelled'] },
    'shopify-webhook-48h-unfulfilled-alert': { provider: 'shopify', eventTypes: ['orders/create'] },
    'shopify-webhook-low-inventory-restock': { provider: 'shopify', eventTypes: ['inventory_levels/update'] },
    'shopify-webhook-high-risk-approval-capture': { provider: 'shopify', eventTypes: ['orders/create'] },
    'shopify-loop-return-triage': { provider: 'loop_returns', eventTypes: ['return.created', 'return.updated'] },
    'shopify-recharge-failed-charge-recovery': { provider: 'recharge', eventTypes: ['charge/failed'] },
    'shopify-vip-order-thank-you-email': { provider: 'shopify', eventTypes: ['orders/paid'] },
  };

  for (const recipe of STANDALONE_SHOPIFY_RECIPE_CATALOG) {
    const def = recipe.buildDefinition({ connectProfileSlug: 'acme-shop' });
    assert.equal(def.tenant.connectProfileSlug, 'acme-shop');
    const serialized = JSON.stringify(def);
    assert.doesNotMatch(serialized, /slack_postMessage|vault:|support@example\.com|"unknown"/, recipe.slug);
    assert.doesNotMatch(serialized, /coalesce\([^)]*\bstr\(/, `${recipe.slug} must apply str() outside coalesce(), never inside`);
    const trig = def.trigger as Record<string, unknown>;
    assert.equal(trig.type, 'webhook', recipe.slug);
    assert.equal('event' in trig, false, `${recipe.slug} must use eventTypes, not legacy event`);
    const expectedTrigger = expectedWebhookTriggers[recipe.slug];
    assert.ok(expectedTrigger, `missing expected webhook trigger metadata for ${recipe.slug}`);
    assert.equal(trig.provider, expectedTrigger.provider, recipe.slug);
    assert.deepEqual(trig.eventTypes, expectedTrigger.eventTypes, recipe.slug);
    if (expectedTrigger.provider === 'shopify') {
      assert.doesNotMatch(serialized, /trigger\.(?:total_price|properties\b|customer\b|email\b|order_id\b|cancel_reason\b)/, `${recipe.slug} must read from trigger.payload.*`);
    }

    assert.deepEqual(scanRawSecrets(def), [], recipe.slug);
    const validation = validateFlowDefinition(def, { strict: true });
    assert.deepEqual(validation.findings, [], recipe.slug);
    assert.equal(validation.ok, true);
    if (process.env.FLOWS_REQUIRE_WASM === '1') {
      assert.deepEqual(await validateFlow(def), { valid: true, errors: [], warnings: [] }, recipe.slug);
    }
    for (const node of def.nodes) {
      if (node.type === 'connect_tool' || node.type === 'query' || node.type === 'refresh_entity') {
        assert.equal(node.schemaHash, toolPins.get(String(node.tool)), `${recipe.slug}.${node.id}`);
      }
      if (node.type === 'approval' && typeof (node as Record<string, unknown>).governedTool === 'string') {
        const approval = node as Record<string, unknown>;
        assert.equal(approval.governedSchemaHash, toolPins.get(String(approval.governedTool)), `${recipe.slug}.${node.id}`);
      }
    }
    const sim = await simulateFlowDryRun(def, { strictKernelExpr: true });
    assert.equal(sim.ok, true, `${recipe.slug}: ${JSON.stringify(sim)}`);
    assert.equal(sim.executedExternalWrites, 0);
    assert.equal(sim.finalStatus, 'succeeded');
  }

  const stripPins = (def: ReturnType<NonNullable<ReturnType<typeof getStandaloneShopifyRecipe>>['buildDefinition']>) => {
    const clone = structuredClone(def);
    delete clone.pinData;
    return clone;
  };

  const makeEnvelope = (eventType: string, payload: Record<string, unknown>) => ({
    provider: 'shopify',
    eventType,
    deliveryId: 'del_1',
    verified: true,
    receivedAt: '2026-01-01T00:00:00.000Z',
    payload,
  });

  const holdableStatuses = new Set(['open', 'in_progress', 'scheduled']);
  const makeOrderOutput = (
    orderId: string,
    totalPrice: string,
    totalCents: number,
    fulfillmentOrders: Array<{ id: string; status: string }> = [{ id: `9900${orderId}`, status: 'open' }],
  ) => ({
    order_id: orderId,
    order_number: `#${orderId}`,
    name: `#${orderId}`,
    total_cents: totalCents,
    total_price: totalPrice,
    currency: 'USD',
    fulfillment_status: 'unfulfilled',
    display_fulfillment_status: 'UNFULFILLED',
    financial_status: 'paid',
    tags: [],
    note: null,
    email: 'vip@shop.test',
    customer_email: 'vip@shop.test',
    customer_id: '501',
    fulfillment_orders: fulfillmentOrders,
    holdable_fulfillment_orders: fulfillmentOrders.filter(fo => holdableStatuses.has(fo.status.toLowerCase())),
  });

  // 1. shopify-webhook-vip-order-tag (unpinned, exact API envelope)
  const vipTag = stripPins(getStandaloneShopifyRecipe('shopify-webhook-vip-order-tag')!.buildDefinition());
  const vipTagQueries: Array<{ tool: string; args: unknown }> = [];
  const platRun = await simulateFlowDryRun(vipTag, {
    strictKernelExpr: true,
    triggerPayload: makeEnvelope('orders/paid', {
      id: 101,
      name: '#101',
      total_price: '785.00',
      currency: 'USD',
      email: 'vip@shop.test',
      customer: { id: 501, email: 'vip@shop.test', orders_count: 5, total_spent: '2400.00' },
    }),
    onReadOnlyTool: (node, args) => {
      vipTagQueries.push({ tool: String(node.tool), args });
      return makeOrderOutput(String((args as { order_id: string }).order_id), '785.00', 78500);
    },
  });
  assert.equal(platRun.ok, true, JSON.stringify(platRun));
  assert.deepEqual(vipTagQueries, [{ tool: 'shopify_get_order', args: { order_id: '101' } }]);
  assert.deepEqual(platRun.steps.map(s => s.nodeId), ['extract_order', 'has_order_id', 'get_order', 'spend_tier', 'tag_platinum']);
  assert.deepEqual((platRun.steps.at(-1)!.output as { args: unknown }).args, { order_id: '101', tag: 'spend-platinum' });

  const goldRun = await simulateFlowDryRun(vipTag, {
    strictKernelExpr: true,
    triggerPayload: makeEnvelope('orders/paid', { id: 102, name: '#102', total_price: '249.95', currency: 'USD' }),
    onReadOnlyTool: (_node, args) => makeOrderOutput(String((args as { order_id: string }).order_id), '249.95', 24995),
  });
  assert.equal(goldRun.ok, true, JSON.stringify(goldRun));
  assert.deepEqual(goldRun.steps.map(s => s.nodeId), ['extract_order', 'has_order_id', 'get_order', 'spend_tier', 'tag_gold']);
  assert.deepEqual((goldRun.steps.at(-1)!.output as { args: unknown }).args, { order_id: '102', tag: 'spend-gold' });

  const stdRun = await simulateFlowDryRun(vipTag, {
    strictKernelExpr: true,
    triggerPayload: makeEnvelope('orders/paid', { id: 103, name: '#103', total_price: '45.00', currency: 'USD' }),
    onReadOnlyTool: (_node, args) => makeOrderOutput(String((args as { order_id: string }).order_id), '45.00', 4500),
  });
  assert.equal(stdRun.ok, true, JSON.stringify(stdRun));
  assert.deepEqual(stdRun.steps.map(s => s.nodeId), ['extract_order', 'has_order_id', 'get_order', 'spend_tier', 'tag_standard']);

  const missingOrderIdRun = await simulateFlowDryRun(vipTag, {
    strictKernelExpr: true,
    triggerPayload: makeEnvelope('orders/paid', { total_price: '785.00' }),
  });
  assert.equal(missingOrderIdRun.ok, false);
  assert.equal(missingOrderIdRun.error, 'STOP_AND_ERROR');

  // 2. shopify-webhook-high-value-hold-slack (unpinned, multi-location holdable FOs, skips closed/empty FOs)
  const holdSlack = stripPins(getStandaloneShopifyRecipe('shopify-webhook-high-value-hold-slack')!.buildDefinition());

  // 2a. Closed FO 111 + Open FO 222 -> ONLY Open FO 222 is held (NEVER Closed 111)
  const closedAndOpenRun = await simulateFlowDryRun(holdSlack, {
    strictKernelExpr: true,
    triggerPayload: makeEnvelope('orders/create', {
      id: 101,
      name: '#101',
      total_price: '785.00',
      currency: 'USD',
      email: 'vip@shop.test',
      customer: { id: 501, email: 'vip@shop.test', orders_count: 5, total_spent: '2400.00' },
    }),
    onReadOnlyTool: (_node, args) =>
      makeOrderOutput(String((args as { order_id: string }).order_id), '785.00', 78500, [
        { id: '111', status: 'closed' },
        { id: '222', status: 'open' },
      ]),
  });
  assert.equal(closedAndOpenRun.ok, true, JSON.stringify(closedAndOpenRun));
  const heldFromClosedAndOpen = closedAndOpenRun.steps
    .filter(s => s.nodeId === 'hold_fulfillment')
    .map(s => (s.output as { args: Record<string, unknown> }).args.fulfillment_order_id);
  assert.deepEqual(heldFromClosedAndOpen, ['222']);

  // 2b. Open FO 111 + Open FO 222 -> BOTH Open FOs are held across locations
  const multiOpenRun = await simulateFlowDryRun(holdSlack, {
    strictKernelExpr: true,
    triggerPayload: makeEnvelope('orders/create', {
      id: 101,
      name: '#101',
      total_price: '785.00',
      currency: 'USD',
      email: 'vip@shop.test',
    }),
    onReadOnlyTool: (_node, args) =>
      makeOrderOutput(String((args as { order_id: string }).order_id), '785.00', 78500, [
        { id: '111', status: 'open' },
        { id: '222', status: 'open' },
      ]),
  });
  assert.equal(multiOpenRun.ok, true, JSON.stringify(multiOpenRun));
  const heldFromMultiOpen = multiOpenRun.steps
    .filter(s => s.nodeId === 'hold_fulfillment')
    .map(s => (s.output as { args: Record<string, unknown> }).args.fulfillment_order_id);
  assert.deepEqual(heldFromMultiOpen, ['111', '222']);

  // 2c. Delayed Shopify fulfillment routing: initial empty/non-holdable FOs wait 60s, refresh, and rejoin hold approval when FOs appear
  let delayedReadCount = 0;
  const delayedRecoveredRun = await simulateFlowDryRun(holdSlack, {
    strictKernelExpr: true,
    triggerPayload: makeEnvelope('orders/create', { id: 101, name: '#101', total_price: '785.00', currency: 'USD' }),
    onReadOnlyTool: (node, args) => {
      delayedReadCount += 1;
      const orderId = String((args as { order_id: string }).order_id);
      if (node.id === 'get_order') {
        return makeOrderOutput(orderId, '785.00', 78500, []);
      }
      assert.equal(node.id, 'refresh_order_routing');
      return makeOrderOutput(orderId, '785.00', 78500, [{ id: '222', status: 'open' }]);
    },
  });
  assert.equal(delayedRecoveredRun.ok, true, JSON.stringify(delayedRecoveredRun));
  assert.equal(delayedReadCount, 2);
  assert.equal(delayedRecoveredRun.steps.some(s => s.nodeId === 'wait_for_fulfillment_routing'), true);
  assert.equal(delayedRecoveredRun.steps.some(s => s.nodeId === 'refresh_order_routing'), true);
  assert.equal(delayedRecoveredRun.steps.some(s => s.nodeId === 'alert_unrouted_high_value_order'), false);
  const heldFromDelayed = delayedRecoveredRun.steps
    .filter(s => s.nodeId === 'hold_fulfillment')
    .map(s => (s.output as { args: Record<string, unknown> }).args.fulfillment_order_id);
  assert.deepEqual(heldFromDelayed, ['222']);

    // 2d. Still unrouted / non-holdable after 60s recheck must tag Shopify FIRST (high-value-routing-manual-review) then escalate to Slack (#ops-orders)
  for (const nonHoldableFos of [[], [{ id: '111', status: 'closed' }, { id: '333', status: 'on_hold' }]]) {
    const unroutedRun = await simulateFlowDryRun(holdSlack, {
      strictKernelExpr: true,
      triggerPayload: makeEnvelope('orders/create', { id: 101, name: '#101', total_price: '785.00', currency: 'USD' }),
      onReadOnlyTool: (_node, args) => makeOrderOutput(String((args as { order_id: string }).order_id), '785.00', 78500, nonHoldableFos),
    });
    assert.equal(unroutedRun.ok, true, JSON.stringify(unroutedRun));
    assert.deepEqual(unroutedRun.steps.map(s => s.nodeId), [
      'extract_order',
      'has_order_id',
      'get_order',
      'is_high_value',
      'count_holdable_fulfillment_orders',
      'has_fulfillment_order',
      'wait_for_fulfillment_routing',
      'refresh_order_routing',
      'count_refreshed_holdable_fulfillment_orders',
      'has_refreshed_fulfillment_order',
      'tag_unrouted_high_value_review',
      'alert_unrouted_high_value_order',
    ]);
    const tagArgs = (unroutedRun.steps.at(-2)!.output as { args: Record<string, unknown> }).args;
    assert.deepEqual(tagArgs, { order_id: '101', tag: 'high-value-routing-manual-review' });
    const alertArgs = (unroutedRun.steps.at(-1)!.output as { args: Record<string, unknown> }).args;
    assert.equal(alertArgs.channel, '#ops-orders');
    assert.match(String(alertArgs.text), /#101/);
  }

  // 2e. P1-7 / P1-3: tag_truncated_high_value_review and notify_slack both route errors into protective holds, maxItems is 250, and truncated fulfillment orders tag manual review before holds
  const truncTagNode = holdSlack.nodes.find(n => n.id === 'tag_truncated_high_value_review') as Record<string, unknown>;
  assert.deepEqual(truncTagNode.onError, { strategy: 'route' });
  assert.ok(
    holdSlack.edges.some(e => e.from === 'tag_truncated_high_value_review' && e.port === 'error' && e.to === 'notify_slack'),
    'tag_truncated_high_value_review error port must route to notify_slack',
  );
  const notifySlackNode = holdSlack.nodes.find(n => n.id === 'notify_slack') as Record<string, unknown>;
  assert.deepEqual(notifySlackNode.onError, { strategy: 'route' });
  assert.ok(
    holdSlack.edges.some(e => e.from === 'notify_slack' && e.port === 'error' && e.to === 'hold_each_fulfillment_order'),
    'notify_slack error port must route to hold_each_fulfillment_order',
  );
  const holdLoopNode = holdSlack.nodes.find(n => n.id === 'hold_each_fulfillment_order') as Record<string, unknown>;
  assert.equal(holdLoopNode.maxItems, 250);

  const truncatedRun = await simulateFlowDryRun(holdSlack, {
    strictKernelExpr: true,
    triggerPayload: makeEnvelope('orders/create', { id: 109, name: '#109', total_price: '785.00', currency: 'USD' }),
    onReadOnlyTool: (_node, args) => ({
      ...makeOrderOutput(String((args as { order_id: string }).order_id), '785.00', 78500, [{ id: '901', status: 'open' }]),
      fulfillment_orders_truncated: true,
    }),
  });
  assert.equal(truncatedRun.ok, true, JSON.stringify(truncatedRun));
  const truncTagStep = truncatedRun.steps.find(s => s.nodeId === 'tag_truncated_high_value_review');
  assert.ok(truncTagStep, 'truncated fulfillment orders must execute tag_truncated_high_value_review');
  assert.deepEqual((truncTagStep.output as { args: Record<string, unknown> }).args, {
    order_id: '109',
    tag: 'high-value-routing-manual-review',
  });
  assert.deepEqual(
    truncatedRun.steps.filter(s => s.nodeId === 'hold_fulfillment').map(s => (s.output as { args: Record<string, unknown> }).args.fulfillment_order_id),
    ['901'],
  );

  // 2d. 64-bit admin_graphql_api_id is preserved losslessly ahead of precision-truncated numeric id across all 4 standalone starters
  const bigOrderGid = 'gid://shopify/Order/820982911946154501';
  const bigCustomerGid = 'gid://shopify/Customer/820982911946154509';
  const bigTagQueries: Array<{ tool: string; args: unknown }> = [];
  const bigVipTagRun = await simulateFlowDryRun(vipTag, {
    strictKernelExpr: true,
    triggerPayload: makeEnvelope('orders/paid', {
      id: 820982911946154500,
      admin_graphql_api_id: bigOrderGid,
      name: '#9001',
      total_price: '785.00',
      currency: 'USD',
    }),
    onReadOnlyTool: (node, args) => {
      bigTagQueries.push({ tool: String(node.tool), args });
      return makeOrderOutput('820982911946154501', '785.00', 78500);
    },
  });
  assert.equal(bigVipTagRun.ok, true, JSON.stringify(bigVipTagRun));
  assert.deepEqual(bigTagQueries, [{ tool: 'shopify_get_order', args: { order_id: bigOrderGid } }]);

  const bigHoldQueries: Array<{ tool: string; args: unknown }> = [];
  const bigHoldRun = await simulateFlowDryRun(holdSlack, {
    strictKernelExpr: true,
    triggerPayload: makeEnvelope('orders/create', {
      id: 820982911946154500,
      admin_graphql_api_id: bigOrderGid,
      name: '#9001',
      total_price: '785.00',
      currency: 'USD',
    }),
    onReadOnlyTool: (node, args) => {
      bigHoldQueries.push({ tool: String(node.tool), args });
      return makeOrderOutput('820982911946154501', '785.00', 78500, [{ id: '222', status: 'open' }]);
    },
  });
  assert.equal(bigHoldRun.ok, true, JSON.stringify(bigHoldRun));
  assert.deepEqual(bigHoldQueries, [{ tool: 'shopify_get_order', args: { order_id: bigOrderGid } }]);

  const bigVipCustQueries: Array<{ tool: string; args: unknown }> = [];
  const bigVipCustRun = await simulateFlowDryRun(
    stripPins(getStandaloneShopifyRecipe('shopify-webhook-customer-vip-klaviyo')!.buildDefinition()),
    {
      strictKernelExpr: true,
      triggerPayload: makeEnvelope('orders/paid', {
        id: 820982911946154500,
        admin_graphql_api_id: bigOrderGid,
        name: '#9001',
        total_price: '785.00',
        currency: 'USD',
        email: 'vip@shop.test',
        customer: {
          id: 820982911946154500,
          admin_graphql_api_id: bigCustomerGid,
          email: 'vip@shop.test',
        },
      }),
      onReadOnlyTool: (node, args) => {
        bigVipCustQueries.push({ tool: String(node.tool), args });
        return {
          customer_id: '820982911946154509',
          email: 'vip@shop.test',
          first_name: 'Maya',
          last_name: 'Chen',
          state: 'enabled',
          tags: ['repeat'],
          orders_count: 5,
          total_spent: '2400.00',
          currency: 'USD',
          email_marketing_consent: 'subscribed',
        };
      },
    },
  );
  assert.equal(bigVipCustRun.ok, true, JSON.stringify(bigVipCustRun));
  assert.deepEqual(bigVipCustQueries, [{ tool: 'shopify_get_customer', args: { customer_id: bigCustomerGid } }]);
  assert.equal(
    (bigVipCustRun.steps.find(s => s.nodeId === 'track_klaviyo')!.output as { args: Record<string, unknown> }).args.event_id,
    `vip-order:${bigOrderGid}`,
  );

  const bigCancelRun = await simulateFlowDryRun(
    stripPins(getStandaloneShopifyRecipe('shopify-webhook-order-cancel-triage')!.buildDefinition()),
    {
      strictKernelExpr: true,
      triggerPayload: makeEnvelope('orders/cancelled', {
        id: 820982911946154500,
        admin_graphql_api_id: bigOrderGid,
        name: '#9001',
        total_price: '785.00',
        currency: 'USD',
        email: 'vip@shop.test',
        cancel_reason: 'inventory',
      }),
    },
  );
  assert.equal(bigCancelRun.ok, true, JSON.stringify(bigCancelRun));
  assert.match(
    String((bigCancelRun.steps.find(s => s.nodeId === 'open_gorgias_ticket')!.output as { args: Record<string, unknown> }).args.body),
    new RegExp(bigOrderGid.replace(/\//g, '\\/')),
  );

  // 3. shopify-webhook-customer-vip-klaviyo (unpinned, exact API envelope)
  const vipKlaviyo = stripPins(getStandaloneShopifyRecipe('shopify-webhook-customer-vip-klaviyo')!.buildDefinition());
  const customerQueries: Array<{ tool: string; args: unknown }> = [];
  const vipCustRun = await simulateFlowDryRun(vipKlaviyo, {
    strictKernelExpr: true,
    triggerPayload: makeEnvelope('orders/paid', {
      id: 101,
      name: '#101',
      total_price: '785.00',
      currency: 'USD',
      email: 'vip@shop.test',
      customer: { id: 501, email: 'vip@shop.test', orders_count: 5, total_spent: '2400.00' },
    }),
    onReadOnlyTool: (node, args) => {
      customerQueries.push({ tool: String(node.tool), args });
      return {
        customer_id: String((args as { customer_id: string }).customer_id),
        email: 'vip@shop.test',
        first_name: 'Maya',
        last_name: 'Chen',
        state: 'enabled',
        tags: ['repeat'],
        orders_count: 5,
        total_spent: '2400.00',
        currency: 'USD',
        email_marketing_consent: 'subscribed',
      };
    },
  });
  assert.equal(vipCustRun.ok, true, JSON.stringify(vipCustRun));
  assert.deepEqual(customerQueries, [{ tool: 'shopify_get_customer', args: { customer_id: '501' } }]);
  assert.deepEqual(vipCustRun.steps.map(s => s.nodeId), [
    'extract_customer',
    'has_required_ids',
    'get_customer',
    'is_repeat_vip',
    'tag_vip_customer',
    'resolve_vip_email',
    'has_valid_email_format',
    'track_klaviyo',
    'notify_vip_slack',
  ]);
  assert.deepEqual((vipCustRun.steps.find(s => s.nodeId === 'tag_vip_customer')!.output as { args: unknown }).args, {
    customer_id: '501',
    tags: ['vip', 'repeat-buyer'],
  });
  assert.deepEqual((vipCustRun.steps.find(s => s.nodeId === 'track_klaviyo')!.output as { args: unknown }).args, {
    profile_id: 'vip@shop.test',
    metric_name: 'VIP Order Placed',
    event_id: 'vip-order:101',
  });

  // 3b. P1-8 Astra case: get_customer.email is null, webhook email present -> uses webhook email (NEVER Shopify customer_id)
  const vipWebhookEmailFallback = await simulateFlowDryRun(vipKlaviyo, {
    strictKernelExpr: true,
    triggerPayload: makeEnvelope('orders/paid', {
      id: 102,
      email: 'webhook-buyer@shop.test',
      customer: { id: 111 },
    }),
    onReadOnlyTool: () => ({
      customer_id: '111',
      email: null,
      first_name: 'No',
      last_name: 'Email',
      state: 'enabled',
      tags: [],
      orders_count: 3,
      total_spent: '450.00',
      currency: 'USD',
      email_marketing_consent: null,
    }),
  });
  assert.equal(vipWebhookEmailFallback.ok, true, JSON.stringify(vipWebhookEmailFallback));
  assert.deepEqual((vipWebhookEmailFallback.steps.find(s => s.nodeId === 'track_klaviyo')!.output as { args: unknown }).args, {
    profile_id: 'webhook-buyer@shop.test',
    metric_name: 'VIP Order Placed',
    event_id: 'vip-order:102',
  });

  // 3c. P1-8 Astra case: BOTH get_customer.email and webhook email are null -> skips klaviyo_track_event and tags vip-klaviyo-email-missing-review
  const vipMissingBothEmails = await simulateFlowDryRun(vipKlaviyo, {
    strictKernelExpr: true,
    triggerPayload: makeEnvelope('orders/paid', {
      id: 103,
      customer: { id: 111 },
    }),
    onReadOnlyTool: () => ({
      customer_id: '111',
      email: null,
      first_name: 'No',
      last_name: 'Email',
      state: 'enabled',
      tags: [],
      orders_count: 3,
      total_spent: '450.00',
      currency: 'USD',
      email_marketing_consent: null,
    }),
  });
  assert.equal(vipMissingBothEmails.ok, true, JSON.stringify(vipMissingBothEmails));
  assert.equal(vipMissingBothEmails.steps.some(s => s.nodeId === 'track_klaviyo'), false);
  assert.deepEqual(
    (vipMissingBothEmails.steps.find(s => s.nodeId === 'tag_vip_missing_email_review')!.output as { args: unknown }).args,
    { order_id: '103', tag: 'vip-klaviyo-email-missing-review' },
  );

  // 3d. P2-2: Malformed email strings route to tag_vip_missing_email_review; trimmed valid email routes to track_klaviyo
  for (const badEmail of ['@', 'a@', '@b.com', 'user@localhost', 'user.name@localhost', 'bad email@shop.test', 'a@b@shop.test', 'a@shop..test', 'a@.shop.test', 'a@shop.test.', 'a@shop.c']) {
    const badRun = await simulateFlowDryRun(vipKlaviyo, {
      strictKernelExpr: true,
      triggerPayload: makeEnvelope('orders/paid', {
        id: 104,
        email: badEmail,
        customer: { id: 111 },
      }),
      onReadOnlyTool: () => ({
        customer_id: '111',
        email: badEmail,
        first_name: 'Bad',
        last_name: 'Email',
        state: 'enabled',
        tags: [],
        orders_count: 4,
        total_spent: '600.00',
        currency: 'USD',
        email_marketing_consent: null,
      }),
    });
    assert.equal(badRun.ok, true, `${badEmail}: ${JSON.stringify(badRun)}`);
    assert.equal(badRun.steps.some(s => s.nodeId === 'track_klaviyo'), false, `${badEmail} must not route to track_klaviyo`);
    assert.equal(badRun.steps.some(s => s.nodeId === 'tag_vip_missing_email_review'), true, `${badEmail} must route to tag_vip_missing_email_review`);
  }

  const validTrimmedRun = await simulateFlowDryRun(vipKlaviyo, {
    strictKernelExpr: true,
    triggerPayload: makeEnvelope('orders/paid', {
      id: 105,
      email: '  buyer@shop.test  ',
      customer: { id: 111 },
    }),
    onReadOnlyTool: () => ({
      customer_id: '111',
      email: '  buyer@shop.test  ',
      first_name: 'Good',
      last_name: 'Buyer',
      state: 'enabled',
      tags: [],
      orders_count: 4,
      total_spent: '600.00',
      currency: 'USD',
      email_marketing_consent: 'subscribed',
    }),
  });
  assert.equal(validTrimmedRun.ok, true, JSON.stringify(validTrimmedRun));
  assert.equal(validTrimmedRun.steps.some(s => s.nodeId === 'tag_vip_missing_email_review'), false);
  assert.deepEqual(
    (validTrimmedRun.steps.find(s => s.nodeId === 'track_klaviyo')!.output as { args: unknown }).args,
    {
      profile_id: 'buyer@shop.test',
      metric_name: 'VIP Order Placed',
      event_id: 'vip-order:105',
    },
  );

  // 4. shopify-webhook-order-cancel-triage (unpinned, exact API envelope & no fake fallback email)
  const cancelTriage = stripPins(getStandaloneShopifyRecipe('shopify-webhook-order-cancel-triage')!.buildDefinition());
  const cancelRun = await simulateFlowDryRun(cancelTriage, {
    strictKernelExpr: true,
    triggerPayload: makeEnvelope('orders/cancelled', {
      id: 101,
      name: '#101',
      total_price: '785.00',
      currency: 'USD',
      email: 'vip@shop.test',
      cancel_reason: 'inventory',
      customer: { id: 501, email: 'vip@shop.test', orders_count: 5, total_spent: '2400.00' },
    }),
  });
  assert.equal(cancelRun.ok, true, JSON.stringify(cancelRun));
  assert.deepEqual(cancelRun.steps.map(s => s.nodeId), [
    'normalize_cancellation',
    'has_required_fields',
    'open_gorgias_ticket',
    'notify_support_slack',
  ]);
  const ticketArgs = (cancelRun.steps.find(s => s.nodeId === 'open_gorgias_ticket')!.output as { args: Record<string, unknown> }).args;
  assert.equal(ticketArgs.customer_email, 'vip@shop.test');
  assert.equal(ticketArgs.subject, 'Cancelled Shopify order #101');
  assert.match(String(ticketArgs.body), /Order 101 \(\$785\.00\)/);

  // Missing customer email must fail cleanly instead of substituting support@example.com
  const cancelMissingEmail = await simulateFlowDryRun(cancelTriage, {
    strictKernelExpr: true,
    triggerPayload: makeEnvelope('orders/cancelled', {
      id: 101,
      name: '#101',
      total_price: '785.00',
      currency: 'USD',
      cancel_reason: 'inventory',
    }),
  });
  assert.equal(cancelMissingEmail.ok, false);
  assert.equal(cancelMissingEmail.error, 'STOP_AND_ERROR');

  // 5. Official Loop Returns & Recharge 2021-11 catalog recipes handle official payloads and fail closed on non-failed/ambiguous/unlinked events
  const loopRecipe = stripPins(getStandaloneShopifyRecipe('shopify-loop-return-triage')!.buildDefinition());
  const loopOfficial = await simulateFlowDryRun(loopRecipe, {
    strictKernelExpr: true,
    triggerPayload: {
      id: 987654,
      customer: 'audit@example.test',
      customer_detail: { email: 'audit@example.test' },
      order_id: 3838173,
      provider_order_id: '9007199254740993',
    },
    onReadOnlyTool: () => ({
      return_id: '987654',
      order_id: '9007199254740993',
      provider_order_id: '9007199254740993',
      loop_order_id: '3838173',
      state: 'open',
    }),
  });
  assert.equal(loopOfficial.ok, true, JSON.stringify(loopOfficial));
  assert.equal(
    (loopOfficial.steps.find(s => s.nodeId === 'tag_shopify_order')!.output as { args: Record<string, unknown> }).args.order_id,
    '9007199254740993',
  );

  const loopNativeEnvelope = await simulateFlowDryRun(loopRecipe, {
    strictKernelExpr: true,
    triggerPayload: {
      provider: 'loop_returns',
      eventType: 'return.created',
      deliveryId: 'del_loop_native_1',
      verified: true,
      receivedAt: '2026-01-01T00:00:00.000Z',
      payload: {
        id: '9007199254740993',
        trigger: 'return.created',
        topic: 'return',
        customer: 'native-loop@example.test',
        customer_detail: { email: 'native-loop@example.test' },
        order_id: 3838173,
        provider_order_id: '9007199254740995',
      },
    },
    onReadOnlyTool: (_node, args) => {
      assert.deepEqual(args, { return_id: '9007199254740993' });
      return {
        return_id: '9007199254740993',
        order_id: '9007199254740995',
        provider_order_id: '9007199254740995',
        loop_order_id: '3838173',
        state: 'open',
      };
    },
  });
  assert.equal(loopNativeEnvelope.ok, true, JSON.stringify(loopNativeEnvelope));
  assert.equal(
    (loopNativeEnvelope.steps.find(s => s.nodeId === 'open_return_ticket')!.output as { args: Record<string, unknown> }).args.customer_email,
    'native-loop@example.test',
  );

  const rechargeRecipe = stripPins(getStandaloneShopifyRecipe('shopify-recharge-failed-charge-recovery')!.buildDefinition());
  const rechargeOfficial = await simulateFlowDryRun(rechargeRecipe, {
    strictKernelExpr: true,
    triggerPayload: {
      charge: {
        id: 123,
        status: 'error',
        customer: { email: 'audit@example.test' },
        line_items: [{ purchase_item_type: 'subscription', purchase_item_id: 456 }],
      },
    },
    onReadOnlyTool: (_node, args) => {
      assert.deepEqual(args, { subscription_id: '456' });
      return { subscription_id: '456', status: 'active' };
    },
  });
  assert.equal(rechargeOfficial.ok, true, JSON.stringify(rechargeOfficial));
  assert.equal(
    (rechargeOfficial.steps.find(s => s.nodeId === 'send_recovery_email')!.output as { args: Record<string, unknown> }).args.to,
    'audit@example.test',
  );

  const rechargeNativeEnvelope = await simulateFlowDryRun(rechargeRecipe, {
    strictKernelExpr: true,
    triggerPayload: {
      provider: 'recharge',
      eventType: 'charge/failed',
      deliveryId: 'del_rc_native_1',
      verified: true,
      receivedAt: '2026-01-01T00:00:00.000Z',
      payload: {
        topic: 'charge/failed',
        charge: {
          id: '9007199254740993',
          status: 'error',
          customer: { email: 'native-rc@example.test' },
          line_items: [{ purchase_item_type: 'subscription', purchase_item_id: '9007199254740995' }],
        },
      },
    },
    onReadOnlyTool: (_node, args) => {
      assert.deepEqual(args, { subscription_id: '9007199254740995' });
      return { subscription_id: '9007199254740995', status: 'active' };
    },
  });
  assert.equal(rechargeNativeEnvelope.ok, true, JSON.stringify(rechargeNativeEnvelope));
  assert.equal(
    (rechargeNativeEnvelope.steps.find(s => s.nodeId === 'send_recovery_email')!.output as { args: Record<string, unknown> }).args.to,
    'native-rc@example.test',
  );

  const rechargeSuccess = await simulateFlowDryRun(rechargeRecipe, {
    strictKernelExpr: true,
    triggerPayload: {
      charge: {
        id: 123,
        status: 'success',
        customer: { email: 'audit@example.test' },
        line_items: [{ purchase_item_type: 'subscription', purchase_item_id: 456 }],
      },
    },
  });
  assert.equal(rechargeSuccess.ok, true);
  assert.equal(rechargeSuccess.steps.some(s => s.nodeId === 'track_dunning_klaviyo'), false);
  assert.equal(rechargeSuccess.steps.some(s => s.nodeId === 'send_recovery_email'), false);
});

test('every recipe builds a strictly valid, secret-free definition that dry-runs cleanly', async () => {
  for (const recipe of SHOPIFY_RECIPE_CATALOG) {
    for (const options of [undefined, { connectProfileSlug: 'acme-store' }]) {
      const definition = recipe.buildDefinition(options);
      assert.equal(definition.schema, 'archway.flows.definition.v1');
      assert.equal(definition.slug, recipe.slug);
      assert.equal(definition.tenant.connectProfileSlug, options?.connectProfileSlug ?? 'store-primary');
      assert.deepEqual(scanRawSecrets(definition), [], recipe.slug);
      const validation = validateFlowDefinition(definition, { strict: true });
      assert.deepEqual(validation.findings, [], recipe.slug);
      assert.equal(validation.ok, true);
      if (process.env.FLOWS_REQUIRE_WASM === '1') {
        assert.deepEqual(await validateFlow(definition), { valid: true, errors: [], warnings: [] }, recipe.slug);
      }
      for (const node of definition.nodes) {
        if (node.type === 'connect_tool' || node.type === 'query' || node.type === 'refresh_entity') {
          assert.equal(node.schemaHash, toolPins.get(String(node.tool)), `${recipe.slug}.${node.id}`);
        }
      }
      const sim = await simulateFlowDryRun(definition, { strictKernelExpr: true });
      assert.equal(sim.ok, true, `${recipe.slug}: ${JSON.stringify(sim)}`);
      assert.equal(sim.dryRun, true);
      assert.equal(sim.executedExternalWrites, 0);
      assert.equal(sim.finalStatus, 'succeeded');
    }
  }
  const tierTagDefinition = getShopifyRecipe('shopify-vip-spend-tier-tagging')!.buildDefinition();
  const tierTagRun = await simulateFlowDryRun(tierTagDefinition, { strictKernelExpr: true });
  assert.deepEqual(tierTagRun.steps.map(s => s.nodeId), ['spend_tier', 'tag_platinum']);
  const standardRun = await simulateFlowDryRun(tierTagDefinition, {
    strictKernelExpr: true,
    triggerPayload: {
      event_id: 'evt_order_paid_small',
      properties: { order_id: 'ord_small', order_number: '1002', total_cents: 4500, currency: 'USD', financial_status: 'paid' },
    },
  });
  assert.equal(standardRun.ok, true);
  assert.deepEqual(standardRun.steps.map(s => s.nodeId), ['spend_tier', 'tag_standard']);
  assert.throws(() => SHOPIFY_RECIPE_CATALOG[0]!.buildDefinition({ connectProfileSlug: 'Bad Profile' }), /connectProfileSlug/);
});

test('recipe definitions and listings are isolated deep clones of a frozen catalog', () => {
  assert.ok(Object.isFrozen(SHOPIFY_RECIPE_CATALOG));
  for (const recipe of SHOPIFY_RECIPE_CATALOG) {
    assert.ok(Object.isFrozen(recipe));
    assert.ok(Object.isFrozen(recipe.requiredModules));
    const first = recipe.buildDefinition();
    const second = recipe.buildDefinition();
    assert.deepEqual(first, second);
    assert.notEqual(first, second);
    first.nodes[0]!.id = 'edited';
    first.tenant.connectProfileSlug = 'edited';
    assert.notEqual(recipe.buildDefinition().nodes[0]!.id, 'edited');
    assert.equal(recipe.buildDefinition().tenant.connectProfileSlug, 'store-primary');
  }
  const listed = listShopifyRecipes();
  assert.equal(listed.length, 6);
  assert.equal('buildDefinition' in listed[0]!, false);
  (listed[0]!.requiredModules as string[]).push('edited');
  (listed[0] as { title: string }).title = 'edited';
  assert.deepEqual(listShopifyRecipes()[0]!.requiredModules, ['subscriptions', 'crm', 'helpdesk', 'campaigns']);
  assert.notEqual(listShopifyRecipes()[0]!.title, 'edited');
});

const secret = 'shopify-flows-bridge-secret-material-0001';
const nowSec = 1_766_000_000;

function reference(method: string, pathname: string, shopDomain: string, shopId: string, timestamp: string, nonce: string, rawBody: string): string {
  return `v2=${createHmac('sha256', secret).update([SHOPIFY_BRIDGE_SIGNATURE_CONTEXT, method, pathname, shopDomain, shopId, timestamp, nonce, rawBody].join('\n')).digest('hex')}`;
}

test('verifyShopifyFlowsBridgeSignature accepts exact shopify-flows-bridge-v1 GET and POST signatures', () => {
  assert.equal(SHOPIFY_BRIDGE_SIGNATURE_CONTEXT, 'shopify-flows-bridge-v1');
  const get = {
    method: 'GET', pathname: '/v1/recipes/shopify', shopDomain: 'acme.myshopify.com', shopId: '548380009',
    timestamp: String(nowSec), nonce: 'a1b2c3d4e5f60718293a4b5c6d7e8f90', rawBody: '',
  };
  const getSignature = reference(get.method, get.pathname, get.shopDomain, get.shopId, get.timestamp, get.nonce, '');
  assert.equal(signShopifyFlowsBridgeRequest({ ...get, secret }), getSignature);
  assert.deepEqual(verifyShopifyFlowsBridgeSignature({ ...get, secret, signature: getSignature, nowSec }), {
    ok: true, shopDomain: 'acme.myshopify.com', shopId: '548380009', timestampSec: nowSec,
  });

  const rawBody = JSON.stringify({ shopDomain: 'acme.myshopify.com', shopId: 'gid://shopify/Shop/548380009', enabledModules: ['reviews'] });
  const post = { ...get, method: 'POST', pathname: '/v1/recipes/shopify/shopify-high-value-order-hold/install', shopId: 'gid://shopify/Shop/548380009', rawBody };
  const postSignature = reference(post.method, post.pathname, post.shopDomain, post.shopId, post.timestamp, post.nonce, rawBody);
  const verified = verifyShopifyFlowsBridgeSignature({ ...post, secret, signature: postSignature, nowSec });
  assert.deepEqual(verified, { ok: true, shopDomain: 'acme.myshopify.com', shopId: '548380009', timestampSec: nowSec });
  assert.equal(verifyShopifyFlowsBridgeSignature({ ...post, rawBody: Buffer.from(rawBody, 'utf8'), secret, signature: postSignature, nowSec }).ok, true);
  assert.equal(verifyShopifyFlowsBridgeSignature({ ...post, secret, signature: postSignature, nowSec: nowSec + 300 }).ok, true);
  assert.equal(verifyShopifyFlowsBridgeSignature({ ...post, secret, signature: postSignature, nowSec: nowSec - 300 }).ok, true);
});

test('verifyShopifyFlowsBridgeSignature rejects tampering, stale timestamps and malformed inputs', () => {
  const base = {
    method: 'POST', pathname: '/v1/recipes/shopify/shopify-high-value-order-hold/install', shopDomain: 'acme.myshopify.com',
    shopId: '548380009', timestamp: String(nowSec), nonce: 'nonce_0123456789abcdef', rawBody: '{"shopId":"548380009"}',
  };
  const signature = signShopifyFlowsBridgeRequest({ ...base, secret });
  const verify = (overrides: Record<string, unknown>) =>
    verifyShopifyFlowsBridgeSignature({ ...base, secret, signature, nowSec, ...overrides } as Parameters<typeof verifyShopifyFlowsBridgeSignature>[0]);
  assert.equal(verify({}).ok, true);
  assert.deepEqual(verify({ shopDomain: 'other.myshopify.com' }), { ok: false, reason: 'signature_mismatch' });
  assert.deepEqual(verify({ shopId: '548380010' }), { ok: false, reason: 'signature_mismatch' });
  assert.deepEqual(verify({ rawBody: '{"shopId":"548380010"}' }), { ok: false, reason: 'signature_mismatch' });
  assert.deepEqual(verify({ method: 'GET' }), { ok: false, reason: 'signature_mismatch' });
  assert.deepEqual(verify({ pathname: '/v1/recipes/shopify/shopify-low-inventory-restock-alert/install' }), { ok: false, reason: 'signature_mismatch' });
  assert.deepEqual(verify({ nonce: 'nonce_0123456789abcdeX' }), { ok: false, reason: 'signature_mismatch' });
  assert.deepEqual(verify({ secret: 'another-bridge-secret-material-000000001' }), { ok: false, reason: 'signature_mismatch' });
  assert.deepEqual(verify({ nowSec: nowSec + 301 }), { ok: false, reason: 'timestamp_out_of_window' });
  assert.deepEqual(verify({ nowSec: nowSec - 301 }), { ok: false, reason: 'timestamp_out_of_window' });
  assert.deepEqual(verify({ signature: signature.replace('v2=', 'v1=') }), { ok: false, reason: 'invalid_signature_format' });
  assert.deepEqual(verify({ signature: signature.slice(3) }), { ok: false, reason: 'invalid_signature_format' });
  assert.deepEqual(verify({ signature: signature.toUpperCase() }), { ok: false, reason: 'invalid_signature_format' });
  assert.deepEqual(verify({ signature: `${signature}0` }), { ok: false, reason: 'invalid_signature_format' });
  assert.deepEqual(verify({ shopDomain: 'acme.example.com' }), { ok: false, reason: 'invalid_shop_domain' });
  assert.deepEqual(verify({ shopDomain: 'ACME.myshopify.com' }), { ok: false, reason: 'invalid_shop_domain' });
  assert.deepEqual(verify({ shopDomain: '-acme.myshopify.com' }), { ok: false, reason: 'invalid_shop_domain' });
  assert.deepEqual(verify({ shopId: '0123' }), { ok: false, reason: 'invalid_shop_id' });
  assert.deepEqual(verify({ shopId: 'gid://shopify/Customer/5' }), { ok: false, reason: 'invalid_shop_id' });
  assert.deepEqual(verify({ shopId: ' 548380009' }), { ok: false, reason: 'invalid_shop_id' });
  assert.deepEqual(verify({ timestamp: '17660000.5' }), { ok: false, reason: 'invalid_timestamp' });
  assert.deepEqual(verify({ timestamp: '' }), { ok: false, reason: 'invalid_timestamp' });
  assert.deepEqual(verify({ nonce: 'short' }), { ok: false, reason: 'invalid_nonce' });
  assert.deepEqual(verify({ nonce: 'has space 0123456789' }), { ok: false, reason: 'invalid_nonce' });
  assert.deepEqual(verify({ method: 'post' }), { ok: false, reason: 'invalid_method' });
  assert.deepEqual(verify({ pathname: 'v1/recipes/shopify' }), { ok: false, reason: 'invalid_pathname' });
  assert.deepEqual(verify({ pathname: '/v1/recipes/shopify?x=1' }), { ok: false, reason: 'invalid_pathname' });
  assert.deepEqual(verify({ secret: 'too-short' }), { ok: false, reason: 'invalid_secret' });
});
