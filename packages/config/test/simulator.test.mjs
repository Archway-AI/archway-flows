import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simulateFlowDryRun } from '../dist/index.js';

const SCHEMA_HASH = `sha256:${'b'.repeat(64)}`;

function makeShopifyOrderFlow(readStepType = 'connect_tool') {
  return {
    schema: 'archway.flows.definition.v1',
    slug: 'shopify-order-pin-shadow',
    title: 'Shopify Order Pin Shadow Test',
    tenant: { connectProfileSlug: 'shopify' },
    trigger: { id: 'start', type: 'webhook', provider: 'shopify', eventTypes: ['orders/paid'] },
    nodes: [
      {
        id: 'get_order',
        type: readStepType,
        tool: 'shopify_get_order',
        schemaHash: SCHEMA_HASH,
        sideEffects: 'none',
        args: {
          order_id: { $expr: 'coalesce(trigger.payload.admin_graphql_api_id, str(trigger.payload.id))' },
        },
      },
      {
        id: 'notify_slack',
        type: 'connect_tool',
        tool: 'slack_post_message',
        schemaHash: SCHEMA_HASH,
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: "concat('slack:', coalesce(trigger.payload.admin_graphql_api_id, str(trigger.payload.id)))" },
        args: {
          channel: '#orders',
          text: { $expr: "concat('Paid order ', coalesce(steps.get_order.output.order_number, steps.get_order.output.args.order_id))" },
        },
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'get_order' },
      { from: 'get_order', port: 'out', to: 'notify_slack' },
    ],
    pinData: {
      start: {
        payload: {
          id: 1001,
          admin_graphql_api_id: 'gid://shopify/Order/1001',
        },
      },
      get_order: {
        order_id: '1001',
        order_number: '#1001',
        total_price: '49.99',
        currency: 'USD',
      },
    },
  };
}

test('Astra 6.3 v4 §5.2: emits pinWarnings with ID mismatch when custom triggerPayload conflicts with static definition.pinData, and skips step pins when ignorePins: true', async () => {
  const flow = makeShopifyOrderFlow('connect_tool');
  const customTrigger = {
    payload: {
      id: 9999,
      admin_graphql_api_id: 'gid://shopify/Order/9999',
    },
  };

  // 1. Default behavior (ignorePins omitted/false): pinData shadows custom triggerPayload AND emits explicit pinWarnings
  const shadowed = await simulateFlowDryRun(flow, { triggerPayload: customTrigger });
  assert.equal(shadowed.ok, true);
  const getOrderShadowed = shadowed.steps.find(s => s.nodeId === 'get_order');
  const slackShadowed = shadowed.steps.find(s => s.nodeId === 'notify_slack');
  assert.equal(getOrderShadowed?.usedPinData, true);
  assert.equal(getOrderShadowed?.output?.order_id, '1001');
  assert.equal(slackShadowed?.output?.args?.text, 'Paid order #1001');

  assert.ok(Array.isArray(shadowed.pinWarnings) && shadowed.pinWarnings.length >= 2, JSON.stringify(shadowed.pinWarnings));
  assert.ok(
    shadowed.pinWarnings.some(w => w.includes('get_order') && w.includes('ignorePins')),
    JSON.stringify(shadowed.pinWarnings),
  );
  assert.ok(
    shadowed.pinWarnings.some(
      w =>
        w.includes('get_order') &&
        w.includes('gid://shopify/Order/9999') &&
        w.includes('1001'),
    ),
    JSON.stringify(shadowed.pinWarnings),
  );

  // 2. With ignorePins: true: skips definition.pinData for non-trigger steps while using custom triggerPayload
  const unpinned = await simulateFlowDryRun(flow, {
    triggerPayload: customTrigger,
    ignorePins: true,
  });
  assert.equal(unpinned.ok, true);
  const getOrderUnpinned = unpinned.steps.find(s => s.nodeId === 'get_order');
  const slackUnpinned = unpinned.steps.find(s => s.nodeId === 'notify_slack');
  assert.equal(getOrderUnpinned?.usedPinData, false);
  assert.equal(getOrderUnpinned?.output?.args?.order_id, 'gid://shopify/Order/9999');
  assert.equal(slackUnpinned?.output?.args?.text, 'Paid order gid://shopify/Order/9999');
  assert.equal(unpinned.pinWarnings, undefined);
});

test('Astra 6.3 v4 §5.2: ignorePins: true lets onReadOnlyTool execute against custom triggerPayload on query steps, while default emits pinWarnings', async () => {
  const queryFlow = makeShopifyOrderFlow('query');
  const customTrigger = { payload: { id: 8888 } };
  const observedArgs = [];

  // Default: static pin shadows query step and onReadOnlyTool is not invoked
  const shadowed = await simulateFlowDryRun(queryFlow, {
    triggerPayload: customTrigger,
    onReadOnlyTool: (_node, args) => {
      observedArgs.push(args);
      return { order_id: String(args.order_id), order_number: `#${args.order_id}` };
    },
  });
  assert.equal(shadowed.ok, true);
  assert.equal(shadowed.executedReadOnlyHooks, 0);
  assert.equal(observedArgs.length, 0);
  assert.ok(Array.isArray(shadowed.pinWarnings) && shadowed.pinWarnings.length >= 2);
  assert.ok(shadowed.pinWarnings.some(w => w.includes('8888') && w.includes('1001')));

  // ignorePins: true: skips static pinData so onReadOnlyTool executes with custom order_id "8888"
  const liveRead = await simulateFlowDryRun(queryFlow, {
    triggerPayload: customTrigger,
    ignorePins: true,
    onReadOnlyTool: (_node, args) => {
      observedArgs.push(args);
      return { order_id: String(args.order_id), order_number: `#${args.order_id}` };
    },
  });
  assert.equal(liveRead.ok, true);
  assert.equal(liveRead.executedReadOnlyHooks, 1);
  assert.deepEqual(observedArgs, [{ order_id: '8888' }]);
  assert.equal(liveRead.steps.find(s => s.nodeId === 'get_order')?.usedPinData, false);
  assert.equal(liveRead.steps.find(s => s.nodeId === 'get_order')?.output?.order_number, '#8888');
  assert.equal(liveRead.steps.find(s => s.nodeId === 'notify_slack')?.output?.args?.text, 'Paid order #8888');
  assert.equal(liveRead.pinWarnings, undefined);
});

test('Astra 6.3 v4 §5.2: no false-positive pinWarnings for fixture runs, matching triggerPayload, explicit pin overrides, or matching GID vs numeric ID; secret scanning stays enforced under ignorePins', async () => {
  const flow = makeShopifyOrderFlow('connect_tool');

  // 1. No explicit triggerPayload -> uses saved fixture without pinWarnings
  const fixtureRun = await simulateFlowDryRun(flow);
  assert.equal(fixtureRun.ok, true);
  assert.equal(fixtureRun.pinWarnings, undefined);

  // 2. Explicit triggerPayload matching definition.pinData[trigger.id] (different key order) -> no pinWarnings
  const sameTriggerRun = await simulateFlowDryRun(flow, {
    triggerPayload: {
      payload: {
        admin_graphql_api_id: 'gid://shopify/Order/1001',
        id: 1001,
      },
    },
  });
  assert.equal(sameTriggerRun.ok, true);
  assert.equal(sameTriggerRun.pinWarnings, undefined);

  // 3. Custom triggerPayload with explicit options.pinData override for get_order -> no pinWarnings
  const overriddenPinRun = await simulateFlowDryRun(flow, {
    triggerPayload: { payload: { id: 7777 } },
    pinData: {
      get_order: { order_id: '7777', order_number: '#7777' },
    },
  });
  assert.equal(overriddenPinRun.ok, true);
  assert.equal(overriddenPinRun.steps.find(s => s.nodeId === 'notify_slack')?.output?.args?.text, 'Paid order #7777');
  assert.equal(overriddenPinRun.pinWarnings, undefined);

  // 4. Custom triggerPayload differing on a non-ID field while referring to the same Shopify order GID vs numeric ID
  const sameIdDifferentField = await simulateFlowDryRun(flow, {
    triggerPayload: {
      payload: {
        id: 1001,
        admin_graphql_api_id: 'gid://shopify/Order/1001',
        note: 'updated customer note',
      },
    },
  });
  assert.equal(sameIdDifferentField.ok, true);
  assert.equal(sameIdDifferentField.pinWarnings?.length, 1);
  assert.ok(sameIdDifferentField.pinWarnings[0].includes('get_order'));
  assert.equal(sameIdDifferentField.pinWarnings.some(w => w.includes('ID mismatch')), false);

  // 5. ignorePins: true without explicit triggerPayload still uses trigger pin while skipping non-trigger step pins
  const ignorePinsDefaultTrigger = await simulateFlowDryRun(flow, { ignorePins: true });
  assert.equal(ignorePinsDefaultTrigger.ok, true);
  assert.equal(ignorePinsDefaultTrigger.steps.find(s => s.nodeId === 'get_order')?.usedPinData, false);
  assert.equal(
    ignorePinsDefaultTrigger.steps.find(s => s.nodeId === 'get_order')?.output?.args?.order_id,
    'gid://shopify/Order/1001',
  );
  assert.equal(ignorePinsDefaultTrigger.pinWarnings, undefined);

  // 6. Raw secrets in definition.pinData or options.pinData are still rejected even when ignorePins: true
  const syntheticSecret = ['sk', 'live', '1234567890abcdef'].join('_');
  const secretDefPinFlow = {
    ...flow,
    pinData: {
      ...flow.pinData,
      get_order: { token: syntheticSecret },
    },
  };
  const secretDefResult = await simulateFlowDryRun(secretDefPinFlow, { ignorePins: true });
  assert.equal(secretDefResult.ok, false);
  const secretOptResult = await simulateFlowDryRun(flow, {
    ignorePins: true,
    pinData: { get_order: { token: syntheticSecret } },
  });
  assert.equal(secretOptResult.ok, false);
  assert.match(String(secretOptResult.error), /Raw secrets forbidden/);
});
