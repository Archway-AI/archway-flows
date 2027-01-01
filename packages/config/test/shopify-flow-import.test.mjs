import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { canonicalDigest, canonicalizeJson, evaluateFilter, evaluateKernelExpr, importShopifyFlow as importWithoutDescriptors, scanRawSecrets, sha256Hex, simulateFlowDryRun, validateFlowDefinition } from '../dist/index.js';
import { evaluateFilter as wasmEvaluateFilter, validateFlow } from '../../kernel-wasm/dist/index.js';

const TOOL_NAMES = [
  'shopify_add_order_tag',
  'shopify_remove_order_tags',
  'shopify_add_customer_tags',
  'shopify_remove_customer_tags',
  'shopify_add_product_tags',
  'shopify_remove_product_tags',
  'shopify_update_order_note',
  'shopify_hold_fulfillment_order',
  'shopify_release_fulfillment_order_hold',
  'shopify_cancel_order',
  'shopify_create_draft_order',
  'shopify_send_order_invoice',
  'shopify_set_metafield',
  'slack_post_message',
  'resend_send_email',
  'google_sheets_append_row',
];
const IDEMPOTENT_TOOLS = new Set([
  'shopify_add_order_tag',
  'shopify_remove_order_tags',
  'shopify_add_customer_tags',
  'shopify_remove_customer_tags',
  'shopify_add_product_tags',
  'shopify_remove_product_tags',
  'shopify_update_order_note',
  'shopify_release_fulfillment_order_hold',
  'shopify_set_metafield',
  'slack_post_message',
]);
const liveHash = name => `sha256:${createHash('sha256').update(`live:${name}`).digest('hex')}`;
const str = maxLength => ({ type: 'string', minLength: 1, maxLength });
const strict = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
const REAL_INPUT_SCHEMAS = {
  shopify_add_order_tag: strict({ order_id: str(64), tag: str(64) }, ['order_id', 'tag']),
  shopify_create_draft_order: strict(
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
            quantity: { type: 'integer', minimum: 1 },
            original_unit_price: { type: ['string', 'number'] },
            sku: str(128),
            taxable: { type: 'boolean' },
            requires_shipping: { type: 'boolean' },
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
        items: strict({ key: str(128), value: { type: 'string', maxLength: 2000 } }, ['key', 'value']),
        maxItems: 100,
      },
    },
    [],
  ),
  shopify_set_metafield: strict(
    { owner_id: str(128), namespace: str(64), key: str(64), type: str(64), value: str(8000) },
    ['owner_id', 'namespace', 'key', 'type', 'value'],
  ),
  slack_post_message: strict({ channel: str(64), text: str(4000), thread_ts: str(64) }, ['channel', 'text']),
  resend_send_email: strict({ to: str(254), from: str(254), subject: str(200), text: str(8000) }, ['to', 'from', 'subject', 'text']),
  google_sheets_append_row: strict({ spreadsheet_id: str(128), range: str(128), values: { type: 'array', items: str(512), maxItems: 50 } }, ['spreadsheet_id', 'range', 'values']),
};
const DESCRIPTORS = TOOL_NAMES.map(name => ({
  name,
  schemaHash: liveHash(name),
  inputSchema: REAL_INPUT_SCHEMAS[name] ?? { type: 'object', additionalProperties: true },
  ...(IDEMPOTENT_TOOLS.has(name) ? { idempotent: true } : { nonIdempotent: true }),
}));
const descriptorMap = descriptors => new Map(descriptors.map(desc => [desc.name, desc]));
const importShopifyFlow = (doc, options = {}) => importWithoutDescriptors(doc, { toolDescriptors: DESCRIPTORS, ...options });

async function assertValidatorParity(result) {
  const ts = validateFlowDefinition(result.definition, { strict: true });
  assert.deepEqual(
    ts.findings.filter(f => f.severity === 'error'),
    [],
  );
  const wasm = await validateFlow(result.definition);
  assert.deepEqual(wasm.errors, []);
  assert.equal(wasm.valid, true);
}

async function assertSuccessParity(result) {
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  await assertValidatorParity(result);
}

async function assertErrorParity(result) {
  assert.equal(result.ok, false);
  await assertValidatorParity(result);
}

const ALWAYS_TRUE = { op: 'or', children: [{ op: 'exists', path: 'id', value: true }, { op: 'exists', path: 'id', value: false }] };
const codes = result => result.report.warnings.map(w => w.code);
const node = (result, id) => result.definition.nodes.find(n => n.id === id);
const trigger = (topic = 'shopify/orders/create') => ({ id: 'start', type: 'TRIGGER', trigger: topic });
const action = (id, actionName, properties = {}) => ({ id, type: 'ACTION', action: actionName, properties });
const chain = (...steps) => ({ name: 'Imported Flow', steps });

test('triggers map to shopify webhook topics and schedules', async () => {
  const topics = [
    ['shopify/orders/create', 'orders/create'],
    ['orders/paid', 'orders/paid'],
    ['orders/fulfilled', 'orders/fulfilled'],
    ['orders/cancelled', 'orders/cancelled'],
    ['customers/create', 'customers/create'],
    ['inventory_levels/update', 'inventory_levels/update'],
    ['products/create', 'products/create'],
    ['draft_orders/create', 'draft_orders/create'],
    ['fulfillments/create', 'fulfillments/create'],
    ['refunds/create', 'refunds/create'],
    ['Order created', 'orders/create'],
    ['shopify::order_paid', 'orders/paid'],
  ];
  for (const [label, topic] of topics) {
    const result = importShopifyFlow(chain(trigger(label), action('tagit', 'add_order_tags', { orderId: '{{order.id}}', tags: 'a' })));
    assert.equal(result.definition.trigger.type, 'webhook', label);
    assert.equal(result.definition.trigger.provider, 'shopify');
    assert.equal(result.definition.trigger.topic, topic);
    assert.deepEqual(result.definition.trigger.eventTypes, [topic]);
    await assertSuccessParity(result);
  }
  const scheduled = importShopifyFlow({
    name: 'Nightly',
    trigger: { type: 'scheduled', cron: '0 3 * * *', timezone: 'America/New_York' },
    steps: [action('note', 'send_slack_message', { channel: 'ops', message: 'tick' })],
  });
  assert.deepEqual(scheduled.definition.trigger, { id: 'trigger', type: 'schedule', cron: '0 3 * * *', timezone: 'America/New_York' });
  await assertSuccessParity(scheduled);
  const daily = importShopifyFlow({
    name: 'Daily',
    trigger: { type: 'scheduled', schedule: { frequency: 'daily', hour: 6, minute: 30 } },
    steps: [action('note', 'send_slack_message', { channel: 'ops', message: 'tick' })],
  });
  assert.equal(daily.definition.trigger.cron, '30 6 * * *');
  const badSchedule = importShopifyFlow({ name: 'Bad', trigger: { type: 'scheduled' }, steps: [action('note', 'send_slack_message', { channel: 'ops', message: 'x' })] });
  assert.equal(badSchedule.ok, false);
  assert.ok(codes(badSchedule).includes('SHOPIFY_SCHEDULE_UNSUPPORTED'));
  const unknownTrigger = importShopifyFlow(chain({ id: 'start', type: 'TRIGGER', trigger: 'mystery' }, action('n', 'send_slack_message', { channel: 'a', message: 'x' })));
  assert.equal(unknownTrigger.ok, false);
  assert.ok(codes(unknownTrigger).includes('SHOPIFY_TRIGGER_UNSUPPORTED'));
});

test('envelopes, key aliases, and linear step order are accepted', async () => {
  const base = chain(trigger(), action('tagit', 'add_order_tags', { tags: ['vip'] }));
  const wrapped = [{ workflow: base }, { flow: base }, base, { title: 'Titled', nodes: base.steps }];
  for (const doc of wrapped) {
    const result = importShopifyFlow(doc);
    assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
    assert.deepEqual(
      result.definition.edges.map(e => [e.from, e.port, e.to]),
      [['start', 'out', 'tagit']],
    );
    await assertSuccessParity(result);
  }
  assert.equal(importShopifyFlow({ title: 'Titled', nodes: base.steps }).definition.title, 'Titled');
  const transitions = importShopifyFlow({
    name: 'Edges',
    steps: [trigger(), action('a1', 'add_order_tags', { tags: 'x' }), action('a2', 'add_order_tags', { tags: 'y' })],
    transitions: [
      { source: 'start', target: 'a1' },
      { source: 'start', target: 'a2' },
    ],
  });
  assert.deepEqual(
    transitions.definition.edges.map(e => e.to),
    ['a1', 'a2'],
  );
  const nextLinks = importShopifyFlow({
    name: 'Next',
    steps: [{ ...trigger(), next: 'a2' }, action('a1', 'add_order_tags', { tags: 'x' }), { ...action('a2', 'add_order_tags', { tags: 'y' }), next: ['a1'] }],
  });
  assert.deepEqual(
    nextLinks.definition.edges.map(e => [e.from, e.to]),
    [['start', 'a2'], ['a2', 'a1']],
  );
  await assertSuccessParity(nextLinks);
});

test('conditions map every supported operator to exact filters with true and false edges', async () => {
  const cases = [
    ['equal_to', 'order.email', 'a@b.com', { op: 'eq', path: 'trigger.payload.email', value: 'a@b.com' }],
    ['not_equal_to', 'order.email', 'a@b.com', { op: 'neq', path: 'trigger.payload.email', value: 'a@b.com' }],
    ['greater_than', 'order.subtotal', '10.5', { op: 'gt', path: 'trigger.payload.subtotal', value: 10.5 }],
    ['less_than', 'order.subtotal', 3, { op: 'lt', path: 'trigger.payload.subtotal', value: 3 }],
    ['greater_than_or_equal', 'order.subtotal', 3, { op: 'gte', path: 'trigger.payload.subtotal', value: 3 }],
    ['less_than_or_equal', 'order.subtotal', 3, { op: 'lte', path: 'trigger.payload.subtotal', value: 3 }],
    ['includes', 'order.note', 'gift', { op: 'contains', path: 'trigger.payload.note', value: 'gift' }],
    ['contains', 'order.note', 'gift', { op: 'contains', path: 'trigger.payload.note', value: 'gift' }],
    ['starts_with', 'order.name', 'ORD-10', { op: 'starts_with', path: 'trigger.payload.name', value: 'ORD-10' }],
    ['ends_with', 'order.email', '.org', { op: 'ends_with', path: 'trigger.payload.email', value: '.org' }],
    ['does_not_include', 'order.note', 'gift', { op: 'not', child: { op: 'contains', path: 'trigger.payload.note', value: 'gift' } }],
    ['is_one_of', 'order.currency', ['USD', 'CAD'], { op: 'in', path: 'trigger.payload.currency', values: ['USD', 'CAD'] }],
    [
      'is_empty',
      'order.note',
      undefined,
      {
        op: 'or',
        children: [
          { op: 'exists', path: 'trigger.payload.note', value: false },
          { op: 'eq', path: 'trigger.payload.note', value: '' },
          { op: 'none', path: 'trigger.payload.note', where: ALWAYS_TRUE },
        ],
      },
    ],
    [
      'is_not_empty',
      'order.note',
      undefined,
      {
        op: 'not',
        child: {
          op: 'or',
          children: [
            { op: 'exists', path: 'trigger.payload.note', value: false },
            { op: 'eq', path: 'trigger.payload.note', value: '' },
            { op: 'none', path: 'trigger.payload.note', where: ALWAYS_TRUE },
          ],
        },
      },
    ],
  ];
  for (const [operator, field, value, expected] of cases) {
    const result = importShopifyFlow({
      name: 'Cond',
      steps: [
        trigger(),
        { id: 'check', type: 'CONDITION', conditions: [{ field, operator, ...(value === undefined ? {} : { value }) }] },
        action('yes', 'add_order_tags', { tags: 'y' }),
        action('no', 'add_order_tags', { tags: 'n' }),
      ],
      edges: [
        { from: 'start', to: 'check' },
        { from: 'check', to: 'yes', label: 'true' },
        { from: 'check', to: 'no', label: 'false' },
      ],
    });
    assert.equal(result.ok, true, `${operator}: ${JSON.stringify(result.report.validation.findings)}`);
    assert.deepEqual(node(result, 'check').condition, expected, operator);
    assert.deepEqual(
      result.definition.edges.filter(e => e.from === 'check').map(e => [e.port, e.to]),
      [['true', 'yes'], ['false', 'no']],
    );
    await assertSuccessParity(result);
  }
});

test('condition groups, liquid variable paths, and unlabeled branch edges are translated', async () => {
  const result = importShopifyFlow({
    name: 'Groups',
    steps: [
      trigger(),
      {
        id: 'check',
        type: 'CONDITION',
        conditions: {
          operator: 'OR',
          conditions: [
            { operator: 'AND', conditions: [{ field: '{{order.email}}', operator: 'contains', value: '@' }, { field: 'order.totalPriceSet.shopMoney.amount', operator: 'greater_than', value: 100 }] },
            { field: 'customer.tags', operator: 'includes', value: 'vip' },
          ],
        },
      },
      action('yes', 'add_order_tags', { tags: 'y' }),
      action('no', 'add_order_tags', { tags: 'n' }),
    ],
    edges: [
      { from: 'start', to: 'check' },
      { from: 'check', to: 'yes' },
      { from: 'check', to: 'no' },
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  assert.deepEqual(node(result, 'check').condition, {
    op: 'or',
    children: [
      {
        op: 'and',
        children: [
          { op: 'contains', path: 'trigger.payload.email', value: '@' },
          { op: 'and', children: [{ op: 'eq', path: 'steps.check_parse.output.values.ok_m0', value: true }, { op: 'gt', path: 'steps.check_parse.output.values.m0', value: 100 }] },
        ],
      },
      { op: 'contains', path: 'steps.check_parse.output.lists.t0', value: 'vip' },
    ],
  });
  assert.deepEqual(
    result.definition.edges.filter(e => e.from === 'check').map(e => e.port),
    ['true', 'false'],
  );
  assert.ok(codes(result).includes('SHOPIFY_MONEY_STRING_PARSED'));
  assert.deepEqual(node(result, 'check_parse').input, { m0: { $expr: 'trigger.payload.total_price' }, t0: { $expr: 'trigger.payload.customer.tags' } });
  await assertSuccessParity(result);
});

test('unsupported conditions fail closed with structured warnings', async () => {
  const bad = [
    { field: 'order.email', operator: 'matches_regex', value: '^a' },
    { field: 'order.email', operator: 'equal_to', value: '{{customer.email}}' },
    { field: 'order.email | downcase', operator: 'equal_to', value: 'a' },
    { field: 'order.total', operator: 'greater_than', value: 'lots' },
    { field: 'order.email', operator: 'equal_to' },
  ];
  for (const leaf of bad) {
    const result = importShopifyFlow({
      name: 'Closed',
      steps: [trigger(), { id: 'check', type: 'CONDITION', conditions: [leaf] }, action('yes', 'add_order_tags', { tags: 'y' })],
      edges: [
        { from: 'start', to: 'check' },
        { from: 'check', to: 'yes', label: 'true' },
      ],
    });
    assert.equal(result.ok, false, JSON.stringify(leaf));
    assert.equal(node(result, 'check').type, 'noop');
    assert.equal(result.definition.nodes.some(n => n.id === 'yes'), false);
    assert.equal(result.definition.edges.some(e => e.from === 'check'), false);
    assert.ok(codes(result).includes(leaf.value === '{{customer.email}}' ? 'SHOPIFY_CONDITION_DYNAMIC_VALUE_UNSUPPORTED' : 'SHOPIFY_CONDITION_UNSUPPORTED'), JSON.stringify(leaf));
  }
});

test('for_each maps list paths and nested bodies with loop.item scoping', async () => {
  const result = importShopifyFlow({
    name: 'Loop',
    steps: [
      trigger(),
      {
        id: 'each',
        type: 'FOR_EACH',
        list: 'order.lineItems',
        variable: 'lineItem',
        steps: [
          { id: 'check', type: 'CONDITION', conditions: [{ field: 'lineItem.sku', operator: 'starts_with', value: 'GIFT' }] },
          action('flag', 'send_slack_message', { channel: 'gifts', message: 'Gift {{lineItem.title}} on {{order.name}}' }),
        ],
        edges: [
          { from: 'check', to: 'flag', label: 'true' },
        ],
      },
      action('finish', 'add_order_tags', { tags: 'done' }),
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const loop = node(result, 'each');
  assert.equal(loop.type, 'for_each');
  assert.deepEqual(loop.items, { $expr: 'trigger.payload.line_items' });
  assert.equal(loop.maxItems, 1000);
  assert.equal(loop.maxConcurrency, 1);
  assert.equal(loop.body.entry, 'check');
  assert.deepEqual(loop.body.edges, [{ from: 'check', port: 'true', to: 'flag' }]);
  assert.deepEqual(loop.body.nodes[0].condition, { op: 'starts_with', path: 'loop.item.sku', value: 'GIFT' });
  assert.deepEqual(loop.body.nodes[1].args.text, { $expr: "concat('Gift ', loop.item.title, ' on ', trigger.payload.name)" });
  assert.equal(loop.body.nodes[1].sideEffects, 'idempotent');
  assert.equal(loop.body.nodes[1].idempotencyKey, undefined);

  const nonIdempotentLoop = importShopifyFlow({
    name: 'Non-idempotent Loop',
    steps: [
      trigger(),
      {
        id: 'each',
        type: 'FOR_EACH',
        list: 'order.lineItems',
        variable: 'lineItem',
        steps: [action('notify', 'send_internal_email', { from: 'noreply@example.com', recipient: 'ops@example.com', subject: 'Gift', body: '{{lineItem.title}}' })],
      },
    ],
  });
  assert.equal(nonIdempotentLoop.ok, true, JSON.stringify(nonIdempotentLoop.report.validation.findings));
  assert.match(node(nonIdempotentLoop, 'each').body.nodes[0].idempotencyKey.$expr, /loop\.index\)$/);
  await assertSuccessParity(nonIdempotentLoop);
  assert.deepEqual(
    result.definition.edges.filter(e => e.from === 'each').map(e => [e.port, e.to]),
    [['after_loop', 'finish']],
  );
  assert.equal(result.definition.nodes.some(n => n.id === 'flag'), false);
  await assertSuccessParity(result);

  const implicit = importShopifyFlow({
    name: 'Implicit',
    steps: [trigger(), { id: 'each', type: 'FOR_EACH', list: '{{order.lineItems}}', steps: [action('a', 'send_slack_message', { channel: 'x', message: 'a' }), action('b', 'send_slack_message', { channel: 'x', message: '{{lineItem.title}}' })] }],
  });
  assert.equal(implicit.ok, true, JSON.stringify(implicit.report.validation.findings));
  assert.deepEqual(implicit.definition.nodes.find(n => n.id === 'each').body.edges, [{ from: 'a', port: 'out', to: 'b' }]);
  await assertSuccessParity(implicit);

  const noList = importShopifyFlow({ name: 'NoList', steps: [trigger(), { id: 'each', type: 'FOR_EACH', steps: [action('a', 'send_slack_message', { channel: 'x', message: 'a' })] }] });
  assert.equal(noList.ok, false);
  assert.ok(codes(noList).includes('SHOPIFY_LOOP_UNSUPPORTED'));
});

test('wait steps map durations, units, ISO durations, and absolute times', async () => {
  const durations = [
    [{ duration: 48, unit: 'hours' }, 172800],
    [{ amount: 30, unit: 'minutes' }, 1800],
    [{ duration: '2 days' }, 172800],
    [{ duration: 'PT36H' }, 129600],
    [{ duration: { amount: 1, unit: 'week' } }, 604800],
    [{ duration: 90 }, 90],
  ];
  for (const [props, seconds] of durations) {
    const result = importShopifyFlow(chain(trigger(), { id: 'pause', type: 'WAIT', ...props }, action('tagit', 'add_order_tags', { tags: 'x' })));
    assert.equal(node(result, 'pause').durationSec, seconds, JSON.stringify(props));
    assert.equal(result.ok, true);
    await assertSuccessParity(result);
  }
  const until = importShopifyFlow(chain(trigger(), { id: 'pause', type: 'WAIT', until: '2032-05-06T07:08:09Z' }, action('tagit', 'add_order_tags', { tags: 'x' })), { now: '2026-01-01T00:00:00Z' });
  assert.equal(node(until, 'pause').waitUntil, '2032-05-06T07:08:09.000Z');
  await assertSuccessParity(until);
  const bad = importShopifyFlow(chain(trigger(), { id: 'pause', type: 'WAIT', duration: 'soon' }, action('tagit', 'add_order_tags', { tags: 'x' })));
  assert.equal(bad.ok, false);
  assert.ok(codes(bad).includes('SHOPIFY_WAIT_UNSUPPORTED'));
});

test('shopify actions become typed connect_tool nodes with accurate side effects', async () => {
  const table = [
    ['add_order_tags', 'shopify_add_order_tag', 'idempotent', { tags: ['vip', 'new'] }],
    ['add_customer_tags', 'shopify_add_customer_tags', 'idempotent', { tags: 'vip' }],
    ['add_product_tags', 'shopify_add_product_tags', 'idempotent', { tags: 'sale', productId: '{{product.id}}' }],
    ['hold_fulfillment_order', 'shopify_hold_fulfillment_order', 'non_idempotent', { fulfillmentOrderId: 'fo_1', reason: 'INVENTORY_OUT_OF_STOCK' }],
    ['create_draft_order', 'shopify_create_draft_order', 'non_idempotent', { email: '{{order.email}}' }],
    ['send_order_invoice', 'shopify_send_order_invoice', 'non_idempotent', { subject: 'Invoice {{order.name}}' }],
    ['update_order_note', 'shopify_update_order_note', 'idempotent', { note: 'Checked' }],
    ['send_slack_message', 'slack_post_message', 'idempotent', { channel: 'ops', message: 'hi' }],
    ['send_internal_email', 'resend_send_email', 'non_idempotent', { from: 'noreply@example.com', recipient: 'ops@example.com', subject: 's', body: 'b' }],
    ['send_email', 'resend_send_email', 'non_idempotent', { from: 'noreply@example.com', recipient: '{{order.email}}', subject: 's', body: 'b' }],
    ['add_row_to_spreadsheet', 'google_sheets_append_row', 'non_idempotent', { spreadsheet: 'sheet-1', sheet: 'Orders', values: ['{{order.name}}', 'x'] }],
  ];
  for (const [name, tool, sideEffects, props] of table) {
    const resourceFamily = name.includes('customer') ? 'customers/create' : name.includes('product') ? 'products/create' : name === 'hold_fulfillment_order' ? 'fulfillments/create' : 'orders/create';
    const result = importShopifyFlow(chain(trigger(resourceFamily), action('act', name, props)));
    assert.equal(result.ok, true, `${name}: ${JSON.stringify(result.report.validation.findings)}`);
    const act = node(result, 'act');
    assert.equal(act.type, 'connect_tool');
    assert.equal(act.tool, tool);
    assert.equal(act.sideEffects, sideEffects);
    assert.match(act.schemaHash, /^sha256:[0-9a-f]{64}$/);
    assert.equal(act.idempotencyKey !== undefined, sideEffects === 'non_idempotent', name);
    assert.equal(act.governance, undefined);
    await assertSuccessParity(result);
  }
  const first = importShopifyFlow(chain(trigger(), action('act', 'add_order_tags', { tags: 'vip' })));
  const second = importShopifyFlow(chain(trigger(), action('act', 'add_order_tags', { tags: 'vip' })));
  assert.deepEqual(first.definition, second.definition);
  assert.equal(codes(first).includes('SHOPIFY_CONNECT_TOOL_PIN_REQUIRED'), false);
});

test('cancel_order is governed behind an Action Ledger approval', async () => {
  const result = importShopifyFlow(chain(trigger('orders/paid'), action('cancel', 'cancel_order', { reason: 'FRAUD', restock: true })));
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const approval = node(result, 'cancel_approval');
  const tool = node(result, 'cancel');
  assert.equal(approval.type, 'approval');
  assert.equal(approval.risk, 'high');
  assert.equal(approval.governedTool, 'shopify_cancel_order');
  assert.equal(approval.governedSchemaHash, tool.schemaHash);
  assert.equal(tool.sideEffects, 'non_idempotent');
  assert.deepEqual(tool.governance, { required: true, risk: 'high', ledgerAction: 'shopify.order.cancel' });
  assert.deepEqual(tool.warrantRef, { $expr: 'steps.cancel_approval.output.warrant' });
  assert.deepEqual(tool.idempotencyKey, { $expr: 'steps.cancel_approval.output.warrant.actionId' });
  assert.equal(tool.args.reason, 'FRAUD');
  assert.equal(tool.args.restock, true);
  assert.deepEqual(
    result.definition.edges.map(e => [e.from, e.port, e.to]).sort(),
    [
      ['cancel_approval', 'approved', 'cancel'],
      ['cancel_approval', 'expired', 'cancel_declined'],
      ['cancel_approval', 'rejected', 'cancel_declined'],
      ['start', 'out', 'cancel_approval'],
    ],
  );
  assert.ok(codes(result).includes('SHOPIFY_GOVERNANCE_APPROVAL_ADDED'));
  await assertSuccessParity(result);

  const chained = importShopifyFlow(chain(trigger('orders/paid'), action('cancel', 'cancel_order'), action('after', 'add_order_tags', { tags: 'cancelled' })));
  assert.deepEqual(
    chained.definition.edges.filter(e => e.to === 'after').map(e => [e.from, e.port]),
    [['cancel', 'out']],
  );
  await assertSuccessParity(chained);

  const unresolved = importShopifyFlow(chain(trigger('customers/create'), action('cancel', 'cancel_order')));
  assert.equal(unresolved.ok, false);
  assert.ok(codes(unresolved).includes('SHOPIFY_ACTION_ARGS_UNRESOLVED'));
});

test('send_http_request maps to http_request with secret-free headers', async () => {
  const bearer = ['Bearer', ['tok', 'en', 'value', '123456789012345678'].join('_')].join(' ');
  const result = importShopifyFlow(
    chain(
      trigger(),
      action('call', 'send_http_request', {
        url: 'https://hooks.example.com/orders?api_key=abc&page=2',
        method: 'POST',
        headers: [
          { key: 'Authorization', value: bearer },
          { key: 'X-Source', value: 'shopify-flow' },
          { key: 'X-Order', value: '{{order.name}}' },
        ],
        body: '{"id":"{{order.id}}","static":true}',
      }),
    ),
  );
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const call = node(result, 'call');
  assert.equal(call.type, 'http_request');
  assert.equal(call.method, 'POST');
  assert.equal(call.sideEffects, 'non_idempotent');
  assert.ok(call.idempotencyKey.$expr.includes("'shopify-flow'") === false);
  assert.equal(call.url, 'https://hooks.example.com/orders?page=2');
  assert.match(call.headers.Authorization.$secretRef, /^connect:default\/shopify_flow_imported_flow_[0-9a-f]{8}_call_authorization_[0-9a-f]{8}$/);
  assert.equal(call.headers.Authorization.prefix, 'Bearer ');
  assert.equal(call.headers['X-Source'], 'shopify-flow');
  assert.deepEqual(call.headers['X-Order'], { $expr: 'str(trigger.payload.name)' });
  assert.deepEqual(call.body, { id: { $expr: 'trigger.payload.id' }, static: true });
  assert.equal(result.report.strippedCredentials, 2);
  assert.equal(JSON.stringify(result.definition).includes('123456789012345678'), false);
  assert.equal(scanRawSecrets(result.definition).length, 0);
  await assertSuccessParity(result);

  const read = importShopifyFlow(chain(trigger(), action('call', 'send_http_request', { url: 'https://api.example.com/status', method: 'GET' })));
  assert.equal(node(read, 'call').sideEffects, 'none');
  assert.equal(node(read, 'call').idempotencyKey, undefined);
  await assertSuccessParity(read);

  const badUrl = importShopifyFlow(chain(trigger(), action('call', 'send_http_request', { url: 'ftp://example.com/x' })));
  assert.equal(badUrl.ok, false);
  assert.ok(codes(badUrl).includes('SHOPIFY_HTTP_URL_HTTPS_REQUIRED'));
});

test('raw secrets in action properties are dropped and counted', () => {
  const secret = ['sk', 'live', '123456789012345678901234'].join('_');
  const result = importShopifyFlow(chain(trigger(), action('notify', 'send_slack_message', { channel: 'ops', message: `Key ${secret}` })));
  assert.equal(JSON.stringify(result.definition).includes(secret), false);
  assert.equal(result.report.strippedCredentials, 1);
  assert.ok(codes(result).includes('SHOPIFY_SECRET_STRIPPED'));
  assert.equal(scanRawSecrets(result.definition).length, 0);
});

test('unknown custom app actions become noop placeholders with suggested connect tools', async () => {
  const result = importShopifyFlow(
    chain(
      trigger(),
      action('sms', 'send_sms'),
      action('custom', 'acme_app::sync_loyalty_points', { app: 'acme' }),
      { id: 'mystery', type: 'MYSTERY' },
    ),
  );
  assert.equal(node(result, 'sms').type, 'noop');
  assert.equal(node(result, 'custom').type, 'noop');
  assert.equal(node(result, 'mystery').type, 'noop');
  const unsupported = result.report.warnings.filter(w => w.code === 'SHOPIFY_ACTION_UNSUPPORTED');
  assert.deepEqual(
    unsupported.map(w => w.suggestedConnectTool),
    ['twilio_send_sms', 'acme_sync_loyalty_points'],
  );
  assert.ok(codes(result).includes('SHOPIFY_STEP_UNSUPPORTED'));
  assert.equal(result.report.fallbackNodes, 3);
  await assertSuccessParity(result);
});

test('cyclic edges are dropped and unreachable steps skipped', async () => {
  const result = importShopifyFlow({
    name: 'Cycle',
    steps: [trigger(), action('a', 'add_order_tags', { tags: 'a' }), action('b', 'add_order_tags', { tags: 'b' }), action('lonely', 'add_order_tags', { tags: 'c' })],
    edges: [
      { from: 'start', to: 'a' },
      { from: 'a', to: 'b' },
      { from: 'b', to: 'a' },
    ],
  });
  assert.equal(result.ok, true);
  assert.equal(result.report.droppedCycles, 1);
  assert.ok(codes(result).includes('SHOPIFY_CYCLE_DROPPED'));
  assert.ok(codes(result).includes('SHOPIFY_ORPHAN_SKIPPED'));
  assert.equal(node(result, 'lonely'), undefined);
  await assertSuccessParity(result);
});

test('leading checksum prefixes on exported .flow text are stripped before parsing', () => {
  const body = JSON.stringify(chain(trigger(), action('a', 'add_order_tags', { tags: 'x' })));
  const digest = createHash('sha256').update(body).digest('hex');
  const baseline = importShopifyFlow(body);
  const prefixes = [
    `${digest}\n`,
    `${digest}\r\n`,
    `sha256:${digest}\n`,
    `checksum=${digest}\n`,
    `${createHash('sha256').update(body).digest('base64')}\n`,
    createHash('sha256').update(body).digest('base64url'),
    `﻿${digest}\n\n`,
    digest.slice(0, 40),
  ];
  for (const prefix of prefixes) {
    const result = importShopifyFlow(`${prefix}${body}`);
    assert.equal(result.ok, baseline.ok, JSON.stringify(prefix));
    assert.deepEqual(result.definition, baseline.definition, JSON.stringify(prefix));
  }
});

test('corrupt, oversized and secret-bearing leading prefixes are rejected', () => {
  const body = JSON.stringify(chain(trigger(), action('a', 'add_order_tags', { tags: 'x' })));
  assert.throws(() => importShopifyFlow(`garbage with spaces here\n${body}`), /not valid JSON/);
  assert.throws(() => importShopifyFlow(`<html>${body}`), /not valid JSON/);
  assert.throws(() => importShopifyFlow(`${'a'.repeat(1025)}\n${body}`), /not valid JSON/);
  assert.throws(() => importShopifyFlow(`${'ab12'.repeat(300)}\n${body}`), /not valid JSON/);
  assert.throws(() => importShopifyFlow(`${['a1b2c3d4', 'e5f6a7b8', 'c9d0e1f2', 'a3b4c5d6', 'e7f8a9b0'].join('\n')}\n${body}`), /not valid JSON/);
  assert.throws(() => importShopifyFlow(`deadbeefcafe\n${body.slice(0, -5)}`), /not valid JSON/);
  assert.throws(() => importShopifyFlow('deadbeefcafe\n{not json'), /not valid JSON/);
  assert.throws(() => importShopifyFlow('deadbeefcafe\n'), /not valid JSON/);
  const secretPrefixes = [
    `${['sk', 'live', 'Zx9Qw3Er7Ty1Ui5Op2As4Df6Gh8Jk0Lm'].join('_')}\n`,
    `${['gh', 'p'].join('')}_${'Qw3Er7Ty1Ui5Op2As4Df6Gh8Jk0Lm9Nb7Vc5'}\n`,
    `${['shp', 'at'].join('')}_${'0123456789abcdef0123456789abcdef'}\n`,
    `${['AK', 'IA'].join('')}${'Q7W3E9R2T5Y8U1I4'}\n`,
  ];
  for (const prefix of secretPrefixes) {
    assert.ok(scanRawSecrets(prefix).length > 0, `scanner flags ${prefix.slice(0, 4)}`);
    assert.throws(() => importShopifyFlow(`${prefix}${body}`), /not valid JSON/, prefix.slice(0, 4));
  }
});

test('real export checksum format, raw binary digests and strict prefix grammar', () => {
  const body = JSON.stringify({ __metadata: { source: 'export' }, ...chain(trigger(), action('a', 'add_order_tags', { tags: 'x' })) });
  const baseline = importShopifyFlow(body);
  assert.equal(baseline.ok, true);
  const hex = createHash('sha256').update(body).digest('hex');
  const b64 = createHash('sha256').update(body).digest('base64');
  for (const prefix of [`${hex}:`, `${hex}:\n`, `sha256:${hex}:`, `checksum=${hex} :`, `${b64}:`]) {
    const result = importShopifyFlow(`${prefix}${body}`);
    assert.equal(result.ok, true, JSON.stringify(prefix));
    assert.deepEqual(result.definition, baseline.definition, JSON.stringify(prefix));
  }
  const digest32 = Buffer.from(Array.from({ length: 32 }, (_, i) => (i % 2 === 0 ? 0x41 + (i % 20) : 0x80 + i * 3)));
  assert.throws(() => new TextDecoder('utf-8', { fatal: true }).decode(digest32));
  assert.ok(digest32.some((byte) => byte >= 0x20 && byte <= 0x7e));
  for (const length of [16, 20, 32, 48, 64]) {
    const digest = Buffer.alloc(length, 0x41);
    for (let i = 1; i < length; i += 2) digest[i] = 0x80 + ((i * 7) % 100);
    const result = importShopifyFlow(Buffer.concat([digest, Buffer.from(body)]));
    assert.equal(result.ok, true, `binary ${length}`);
    assert.deepEqual(result.definition, baseline.definition, `binary ${length}`);
  }
  const fromBytes = importShopifyFlow(Buffer.concat([digest32, Buffer.from(body)]));
  assert.deepEqual(fromBytes.definition, baseline.definition);
  const asLatin1 = importShopifyFlow(Buffer.concat([digest32, Buffer.from(body)]).toString('latin1'));
  assert.deepEqual(asLatin1.definition, baseline.definition);
  assert.deepEqual(importShopifyFlow(Buffer.from(body)).definition, baseline.definition);
  const wrongLength = Buffer.concat([digest32.subarray(0, 31), Buffer.from(body)]);
  assert.throws(() => importShopifyFlow(wrongLength), /not valid JSON/);
  assert.throws(() => importShopifyFlow(wrongLength.toString('latin1')), /not valid JSON/);
  assert.throws(() => importShopifyFlow(Buffer.concat([Buffer.alloc(33, 0x90), Buffer.from(body)])), /not valid JSON/);
  for (const garbage of ['hello world ', 'hello world:', 'please import this flow:\n', 'sha256:not-a-digest ', 'abcdefghij']) {
    assert.throws(() => importShopifyFlow(`${garbage}${body}`), /not valid JSON/, garbage);
  }
  assert.throws(() => importShopifyFlow(`${'a'.repeat(2000)}:${body}`), /not valid JSON/);
  assert.throws(() => importShopifyFlow(Buffer.concat([Buffer.alloc(1100, 0x90), Buffer.from(body)])), /not valid JSON/);
  const secret = `${['sk', 'live', 'Zx9Qw3Er7Ty1Ui5Op2As4Df6Gh8Jk0Lm'].join('_')}`;
  assert.ok(scanRawSecrets(secret).length > 0);
  assert.throws(() => importShopifyFlow(`${secret}:${body}`), /raw secret/);
  const secretBytes = Buffer.concat([Buffer.from(`${secret}\u0001`, 'latin1').subarray(0, 32), Buffer.from(body)]);
  assert.ok(scanRawSecrets(secretBytes.subarray(0, 32).toString('latin1')).length > 0);
  assert.throws(() => importShopifyFlow(secretBytes), /not valid JSON/);
});

test('inputs are parsed safely: JSON strings, size cap, node cap, and prototype pollution guards', () => {
  const good = JSON.stringify(chain(trigger(), action('a', 'add_order_tags', { tags: 'x' })));
  assert.equal(importShopifyFlow(good).ok, true);
  assert.throws(() => importShopifyFlow('{not json'), /not valid JSON/);
  assert.throws(() => importShopifyFlow(' '.repeat(2 * 1024 * 1024 + 1)), /2 MiB/);
  assert.throws(() => importShopifyFlow(JSON.stringify({ name: 'x', pad: 'a'.repeat(2 * 1024 * 1024) })), /2 MiB/);
  assert.throws(() => importShopifyFlow(42), /Shopify Flow JSON object/);
  assert.throws(() => importShopifyFlow({ name: 'Empty' }), /no trigger or steps/);
  for (const key of ['__proto__', 'prototype', 'constructor']) {
    const poisoned = `{"name":"p","steps":[{"id":"start","type":"TRIGGER","trigger":"orders/create","properties":{"${key}":{"x":1}}}]}`;
    assert.throws(() => importShopifyFlow(poisoned), /forbidden key/, key);
  }
  const tooMany = { name: 'Many', steps: [trigger(), ...Array.from({ length: 200 }, (_, i) => action(`s${i}`, 'add_order_tags', { tags: 'x' }))] };
  assert.throws(() => importShopifyFlow(tooMany), /maximum supported node count/);
  const atLimit = { name: 'Limit', steps: [trigger(), ...Array.from({ length: 199 }, (_, i) => action(`s${i}`, 'add_order_tags', { tags: 'x' }))] };
  assert.doesNotThrow(() => importShopifyFlow(atLimit));
  let deep = { leaf: true };
  for (let i = 0; i < 80; i++) deep = { nested: deep };
  assert.throws(() => importShopifyFlow({ name: 'Deep', steps: [trigger()], extra: deep }), /nesting depth/);
});

test('report counts and options are populated', () => {
  const result = importShopifyFlow(chain(trigger(), action('a', 'add_order_tags', { tags: 'x' })), { slug: 'My Custom Slug', title: 'Custom Title', connectProfileSlug: 'store-primary' });
  assert.equal(result.definition.slug, 'my-custom-slug');
  assert.equal(result.definition.title, 'Custom Title');
  assert.deepEqual(result.definition.tenant, { connectProfileSlug: 'store-primary' });
  assert.equal(result.report.sourceName, 'Imported Flow');
  assert.equal(result.report.totalSourceNodes, 2);
  assert.equal(result.report.mappedNodes, 2);
  assert.equal(result.report.validation.ok, true);
});

test('nested resources on a trigger keep their root while the trigger own root is stripped', async () => {
  const result = importShopifyFlow(
    chain(
      trigger('orders/create'),
      action('tagit', 'add_customer_tags', { tags: ['{{customer.id}}', '{{order.name}}'], customerId: '{{customer.id}}' }),
    ),
  );
  const tool = node(result, 'tagit');
  assert.deepEqual(tool.args.customer_id, {
    $expr: 'coalesce(trigger.payload.customer.admin_graphql_api_id, str(trigger.payload.customer.id))',
  });
  assert.deepEqual(tool.args.tags, [{ $expr: 'str(trigger.payload.customer.id)' }, { $expr: 'str(trigger.payload.name)' }]);
  assert.equal(JSON.stringify(result.definition).includes('"trigger.payload.id"'), false);
  await assertSuccessParity(result);
});

test('a flat step id is never read as the resource id', async () => {
  const result = importShopifyFlow({
    name: 'Flat',
    steps: [trigger('orders/create'), { id: 'tag', kind: 'ACTION', action: 'add_order_tags', tags: ['vip'] }],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  assert.deepEqual(node(result, 'tag').args.order_id, {
    $expr: 'coalesce(trigger.payload.admin_graphql_api_id, str(trigger.payload.id))',
  });
  const nested = importShopifyFlow(chain(trigger('orders/create'), action('tag', 'add_order_tags', { id: 'gid-1', tags: ['vip'] })));
  assert.equal(node(nested, 'tag').args.order_id, 'gid-1');
});

test('for_each honors loop-level edges when the body is a steps array', async () => {
  const result = importShopifyFlow({
    name: 'Loop Edges',
    steps: [
      trigger('orders/create'),
      {
        id: 'each',
        type: 'FOR_EACH',
        list: '{{order.lineItems}}',
        variable: 'lineItem',
        steps: [
          { id: 'check', type: 'CONDITION', conditions: [{ field: 'lineItem.sku', operator: 'equal_to', value: 'A' }] },
          action('yes', 'add_order_tags', { tags: 'a' }),
          action('no', 'add_order_tags', { tags: 'b' }),
        ],
        edges: [
          { from: 'check', to: 'yes', port: 'true' },
          { from: 'check', to: 'no', port: 'false' },
        ],
      },
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const loop = node(result, 'each');
  assert.deepEqual(
    loop.body.edges.map(e => [e.from, e.port, e.to]).sort(),
    [
      ['check', 'false', 'no'],
      ['check', 'true', 'yes'],
    ],
  );
  await assertSuccessParity(result);
});

test('a trigger followed by explicit then/else branches is wired to the entry step', async () => {
  const result = importShopifyFlow({
    name: 'Branches',
    steps: [
      trigger('orders/create'),
      { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.email', operator: 'contains', value: '@' }], then: 'yes', else: 'no' },
      action('yes', 'add_order_tags', { tags: 'y' }),
      action('no', 'add_order_tags', { tags: 'n' }),
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  assert.equal(node(result, 'done'), undefined);
  const edges = result.definition.edges.map(e => [e.from, e.port, e.to]).sort();
  assert.deepEqual(edges, [
    ['check', 'false', 'no'],
    ['check', 'true', 'yes'],
    ['start', 'out', 'check'],
  ]);
  await assertSuccessParity(result);
});

test('step-level combinator is preserved', async () => {
  const build = combinator =>
    importShopifyFlow({
      name: 'Combinator',
      steps: [
        trigger('orders/create'),
        {
          id: 'check',
          type: 'CONDITION',
          combinator,
          conditions: [
            { field: 'order.email', operator: 'contains', value: '@' },
            { field: 'order.name', operator: 'starts_with', value: '#1' },
          ],
        },
        action('yes', 'add_order_tags', { tags: 'y' }),
      ],
    });
  const any = build('OR');
  assert.equal(node(any, 'check').condition.op, 'or');
  assert.equal(node(build('AND'), 'check').condition.op, 'and');
  assert.equal(node(build('ANY'), 'check').condition.op, 'or');
  assert.equal(node(importShopifyFlow({ name: 'M', steps: [trigger('orders/create'), { id: 'check', type: 'CONDITION', match: 'any', conditions: [{ field: 'order.email', operator: 'contains', value: '@' }, { field: 'order.name', operator: 'contains', value: 'x' }] }, action('yes', 'add_order_tags', { tags: 'y' })] }), 'check').condition.op, 'or');
  await assertSuccessParity(any);
});

test('shopify webhook topics keep their real names', async () => {
  const cases = [
    ['orders/updated', 'orders/updated'],
    ['shopify/orders/updated', 'orders/updated'],
    ['orders/update', 'orders/updated'],
    ['orders/create', 'orders/create'],
    ['orders/partially_fulfilled', 'orders/partially_fulfilled'],
    ['orders/delete', 'orders/delete'],
    ['customers/update', 'customers/update'],
    ['customers/updated', 'customers/update'],
    ['products/update', 'products/update'],
    ['inventory_levels/update', 'inventory_levels/update'],
    ['draft_orders/create', 'draft_orders/create'],
    ['fulfillments/create', 'fulfillments/create'],
    ['refunds/create', 'refunds/create'],
  ];
  for (const [raw, expected] of cases) {
    const result = importShopifyFlow(chain(trigger(raw), action('tagit', 'add_order_tags', { orderId: 'o1', tags: 'x' })));
    assert.equal(result.definition.trigger.topic, expected, raw);
    assert.deepEqual(result.definition.trigger.eventTypes, [expected], raw);
    assert.equal(codes(result).includes('SHOPIFY_TRIGGER_TOPIC_REVIEW'), false, raw);
  }
});

test('without live descriptors mapped tools become pin-required placeholders that pass descriptor-aware validation', async () => {
  const result = importWithoutDescriptors(
    chain(trigger('orders/paid'), action('tagit', 'add_order_tags', { tags: 'vip' }), action('cancel', 'cancel_order', { reason: 'FRAUD' })),
  );
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const placeholder = node(result, 'tagit');
  assert.equal(placeholder.type, 'noop');
  assert.equal(placeholder.config.migrationPlaceholder, true);
  assert.equal(placeholder.config.suggestedConnectTool, 'shopify_add_order_tag');
  assert.equal(placeholder.config.suggestedSideEffects, 'idempotent');
  assert.equal(node(result, 'cancel').type, 'noop');
  assert.equal(node(result, 'cancel').config.suggestedGovernance.required, true);
  assert.equal(codes(result).filter(c => c === 'SHOPIFY_CONNECT_TOOL_PIN_REQUIRED').length, 2);
  const live = new Map([['default', descriptorMap(DESCRIPTORS)]]);
  const aware = validateFlowDefinition(result.definition, { strict: true, toolSchemasByProfile: live });
  assert.deepEqual(aware.findings.filter(f => f.severity === 'error'), []);
  assert.equal(aware.findings.some(f => f.rule === 'SCHEMA_HASH_MISMATCH'), false);
  await assertSuccessParity(result);
});

test('with live descriptors connect_tool nodes are pinned to the real schema hash', async () => {
  const result = importWithoutDescriptors(
    chain(trigger('orders/paid'), action('tagit', 'add_order_tags', { tags: 'vip' }), action('cancel', 'cancel_order', { reason: 'FRAUD' })),
    { toolDescriptors: descriptorMap(DESCRIPTORS) },
  );
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  assert.equal(node(result, 'tagit').type, 'connect_tool');
  assert.equal(node(result, 'tagit').schemaHash, liveHash('shopify_add_order_tag'));
  assert.equal(node(result, 'cancel').schemaHash, liveHash('shopify_cancel_order'));
  assert.equal(node(result, 'cancel_approval').governedSchemaHash, liveHash('shopify_cancel_order'));
  assert.equal(codes(result).includes('SHOPIFY_CONNECT_TOOL_PIN_REQUIRED'), false);
  const live = new Map([['default', descriptorMap(DESCRIPTORS)]]);
  const aware = validateFlowDefinition(result.definition, { strict: true, toolSchemasByProfile: live });
  assert.deepEqual(aware.findings.filter(f => f.severity === 'error'), []);
  await assertSuccessParity(result);

  const arrayForm = importWithoutDescriptors(chain(trigger('orders/paid'), action('tagit', 'add_order_tags', { tags: 'vip' })), { toolDescriptors: DESCRIPTORS });
  assert.equal(node(arrayForm, 'tagit').schemaHash, liveHash('shopify_add_order_tag'));
});

test('a live descriptor that is not idempotent downgrades the side effect and adds an idempotency key', async () => {
  const descriptors = DESCRIPTORS.map(desc => (desc.name === 'shopify_add_order_tag' ? { ...desc, idempotent: undefined, nonIdempotent: true } : desc));
  const result = importWithoutDescriptors(chain(trigger('orders/paid'), action('tagit', 'add_order_tags', { tags: 'vip' })), { toolDescriptors: descriptors });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  assert.equal(node(result, 'tagit').sideEffects, 'non_idempotent');
  assert.ok(node(result, 'tagit').idempotencyKey);
  await assertSuccessParity(result);
});

test('http secret refs use connect profile paths and never env', async () => {
  const bearer = ['Bearer', ['tok', 'en', 'value', '123456789012345678'].join('_')].join(' ');
  const build = options =>
    importShopifyFlow(
      chain(trigger(), action('call', 'send_http_request', { url: 'https://hooks.example.com/orders', method: 'POST', headers: [{ key: 'Authorization', value: bearer }, { key: 'X-Api-Key', value: 'plain-key-value' }], body: '{"a":1}' })),
      options,
    );
  const result = build({ connectProfileSlug: 'acme' });
  const call = node(result, 'call');
  assert.match(call.headers.Authorization.$secretRef, /^connect:acme\/shopify_flow_imported_flow_[0-9a-f]{8}_call_authorization_[0-9a-f]{8}$/);
  assert.equal(call.headers.Authorization.prefix, 'Bearer ');
  assert.match(call.headers['X-Api-Key'].$secretRef, /^connect:acme\/shopify_flow_imported_flow_[0-9a-f]{8}_call_x_api_key_[0-9a-f]{8}$/);
  assert.equal(JSON.stringify(result.definition).includes('env:'), false);
  assert.ok(codes(result).includes('SHOPIFY_HTTP_AUTH_MAPPED'));
  assert.equal(result.definition.tenant.connectProfileSlug, 'acme');
  await assertSuccessParity(result);
  const long = build({ connectProfileSlug: 'p'.repeat(63) });
  const ref = node(long, 'call').headers.Authorization.$secretRef;
  assert.ok(ref.slice('connect:'.length).length <= 161);
  await assertSuccessParity(long);
});

test('spreadsheet cells inside a loop translate loop variables and fail closed on unsupported liquid', async () => {
  const loopDoc = cell =>
    importShopifyFlow({
      name: 'Sheets',
      steps: [
        trigger('orders/create'),
        {
          id: 'each',
          type: 'FOR_EACH',
          list: '{{order.lineItems}}',
          variable: 'lineItem',
          steps: [action('row', 'add_row_to_spreadsheet', { spreadsheet: 'sheet-1', sheet: 'Items', values: [cell, 'static'] })],
        },
      ],
    });
  const ok = loopDoc('{{lineItem.sku}}');
  assert.equal(ok.ok, true, JSON.stringify(ok.report.validation.findings));
  assert.deepEqual(node({ definition: { nodes: node(ok, 'each').body.nodes } }, 'row').args.values, [{ $expr: 'str(loop.item.sku)' }, 'static']);
  await assertSuccessParity(ok);

  const filtered = loopDoc('{{ lineItem.sku | upcase }}');
  assert.equal(filtered.ok, true, JSON.stringify(filtered.report.validation.findings));
  assert.equal(node(filtered, 'each').body.nodes.some(n => n.type === 'code'), true);
  await assertSuccessParity(filtered);

  const bad = loopDoc('{{ lineItem.sku | unknown_filter }}');
  assert.equal(bad.ok, false);
  assert.ok(codes(bad).includes('SHOPIFY_TEMPLATE_UNSUPPORTED'));
  assert.ok(bad.report.validation.findings.some(f => f.rule === 'SHOPIFY_TEMPLATE_UNSUPPORTED'));
});

test('a top-level trigger id keeps parallel actions parallel', async () => {
  const result = importShopifyFlow({
    name: 'Parallel',
    trigger: { id: 'fire', trigger: 'orders/create' },
    steps: [action('a', 'add_order_tags', { tags: 'a' }), action('b', 'add_order_tags', { tags: 'b' })],
    edges: [
      { from: 'fire', to: 'a' },
      { from: 'fire', to: 'b' },
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const triggerId = result.definition.trigger.id;
  const edges = result.definition.edges.map(e => [e.from, e.port, e.to]).sort();
  assert.deepEqual(edges, [
    [triggerId, 'out', 'a'],
    [triggerId, 'out', 'b'],
  ]);
  assert.equal(codes(result).includes('SHOPIFY_EDGE_UNKNOWN_STEP'), false);
  await assertSuccessParity(result);
});

const httpCall = (url, extra = {}) =>
  importShopifyFlow(chain(trigger(), action('call', 'send_http_request', { url, method: 'POST', ...extra })));

test('templated http urls strip credential query params and userinfo before translation', async () => {
  const result = httpCall('https://example.com/{{order.id}}?api_key=example&page=2');
  const call = node(result, 'call');
  assert.equal(JSON.stringify(call.url).includes('api_key'), false);
  assert.equal(result.report.strippedCredentials, 1);
  assert.deepEqual(call.url, { $expr: "concat('https://example.com/', trigger.payload.id, '?page=2')" });
  const userinfo = httpCall('https://user:pw@example.com/{{order.id}}');
  assert.equal(JSON.stringify(node(userinfo, 'call').url).includes('user:pw'), false);
  assert.equal(userinfo.report.strippedCredentials, 1);
  assert.equal(scanRawSecrets(result.definition).length, 0);
});

test('http string and structured bodies translate templates safely and fail closed', async () => {
  const secret = httpCall('https://example.com/hook', { body: '{ "id": "{{order.id}}", "password": "hunter2_value" }' });
  assert.equal(node(secret, 'call').body, undefined);
  assert.ok(secret.report.strippedCredentials >= 1);
  assert.ok(codes(secret).includes('SHOPIFY_SECRET_STRIPPED'));
  assert.equal(JSON.stringify(secret.definition).includes('hunter2_value'), false);

  const note = httpCall('https://example.com/hook', { body: '{ "note": "{{order.note}}" }' });
  assert.deepEqual(node(note, 'call').body, { note: { $expr: 'trigger.payload.note' } });
  await assertSuccessParity(note);

  const structured = httpCall('https://example.com/hook', { body: { id: '{{order.id}}', items: ['{{order.name}}'], static: 1 } });
  assert.deepEqual(node(structured, 'call').body, { id: { $expr: 'trigger.payload.id' }, items: [{ $expr: 'trigger.payload.name' }], static: 1 });

  const broken = httpCall('https://example.com/hook', { body: '{ "n": {{order.id}} }' });
  assert.equal(broken.ok, false);
  assert.ok(codes(broken).includes('SHOPIFY_TEMPLATE_UNSUPPORTED'));
});

test('explicit then/else on a downstream condition keeps earlier steps sequential', async () => {
  const result = importShopifyFlow({
    name: 'Sequential',
    steps: [
      trigger(),
      { id: 'pause', type: 'WAIT', duration: 5, unit: 'minutes' },
      { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.name', operator: 'contains', value: '#' }], then: 'yes', else: 'no' },
      action('yes', 'add_order_tags', { tags: 'y' }),
      action('no', 'add_order_tags', { tags: 'n' }),
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const edges = result.definition.edges.map(e => `${e.from}:${e.port}>${e.to}`).sort();
  assert.deepEqual(edges, ['check:false>no', 'check:true>yes', 'pause:out>check', 'start:out>pause'].sort());
  await assertSuccessParity(result);
});

test('actions with an unknown namespace never map to executable tools', async () => {
  for (const label of ['acme_app::send_email', 'partner_crm/add_order_tags', 'acme.send_email']) {
    const result = importShopifyFlow(chain(trigger(), action('n', label, { to: 'a@b.co', subject: 's', body: 'b', tags: 'x' })));
    assert.equal(node(result, 'n').type, 'noop', label);
    assert.ok(codes(result).includes('SHOPIFY_ACTION_UNSUPPORTED'), label);
  }
  const known = importShopifyFlow(chain(trigger(), action('n', 'shopify::add_order_tags', { tags: 'x' })));
  assert.equal(node(known, 'n').type, 'connect_tool');
});

test('graphql field names map to REST webhook paths and unmapped camelCase fails closed', async () => {
  const result = importShopifyFlow({
    name: 'Rest',
    steps: [
      trigger(),
      { id: 'each', type: 'FOR_EACH', list: 'order.lineItems', variable: 'lineItem', steps: [action('tag', 'add_order_tags', { tags: '{{lineItem.productId}}' })] },
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  assert.deepEqual(node(result, 'each').items, { $expr: 'trigger.payload.line_items' });
  assert.deepEqual(node(result, 'each').body.nodes[0].args.tag, { $expr: 'str(loop.item.product_id)' });
  const sim = await simulateFlowDryRun(result.definition, {
    strictKernelExpr: true,
    triggerPayload: {
      provider: 'shopify',
      eventType: 'orders/create',
      deliveryId: 'd1',
      verified: true,
      payload: { id: 1001, line_items: [{ sku: 'SKU-1', quantity: 2, product_id: 5 }] },
    },
  });
  assert.equal(sim.steps.find(step => step.nodeId === 'each') !== undefined, true);
  const unmapped = importShopifyFlow(chain(trigger(), action('n', 'send_slack_message', { channel: 'a', message: '{{order.someUnknownField}}' })));
  assert.equal(unmapped.ok, false);
  assert.ok(codes(unmapped).includes('SHOPIFY_TEMPLATE_UNSUPPORTED'));
});

test('fulfillment order actions never reuse a fulfillment id as the fulfillment order id', async () => {
  for (const topic of ['shopify/fulfillments/create', 'shopify/orders/create']) {
    const result = importShopifyFlow(chain(trigger(topic), action('hold', 'hold_fulfillment_order', {})));
    assert.equal(result.ok, false, topic);
    assert.ok(codes(result).includes('SHOPIFY_MISSING_FULFILLMENT_ORDER_ID'), topic);
  }
  const explicit = importShopifyFlow(chain(trigger('shopify/fulfillments/create'), action('hold', 'hold_fulfillment_order', { fulfillmentOrderId: '{{fulfillment.order_id}}' })));
  assert.equal(explicit.ok, true, JSON.stringify(explicit.report.validation.findings));
});

const cond = (field, value = 'A') => [{ field, operator: 'equal_to', value }];
const edgeList = edges => edges.map(e => `${e.from}:${e.port}>${e.to}`).sort();

test('for_each never chains mutually exclusive then/else targets', async () => {
  const result = importShopifyFlow({
    name: 'Loop Branches',
    steps: [
      trigger('orders/create'),
      {
        id: 'each',
        type: 'FOR_EACH',
        list: '{{order.lineItems}}',
        variable: 'lineItem',
        steps: [
          { id: 'check', type: 'CONDITION', conditions: cond('lineItem.sku'), then: 'yes', else: 'no' },
          action('yes', 'add_order_tags', { tags: 'a' }),
          action('no', 'add_order_tags', { tags: 'b' }),
        ],
      },
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const loop = node(result, 'each');
  assert.deepEqual(edgeList(loop.body.edges), ['check:false>no', 'check:true>yes']);
  await assertSuccessParity(result);
  const run = async sku => {
    const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { payload: { line_items: [{ sku }] } } });
    assert.equal(sim.ok, true, sim.error);
    return sim.steps.filter(step => step.nodeId === 'yes' || step.nodeId === 'no').map(step => step.nodeId);
  };
  assert.deepEqual(await run('A'), ['yes']);
  assert.deepEqual(await run('B'), ['no']);
});

test('for_each body lists its entry node first even when declared last', async () => {
  const result = importShopifyFlow({
    name: 'Loop Order',
    steps: [
      trigger('orders/create'),
      {
        id: 'each',
        type: 'FOR_EACH',
        list: '{{order.lineItems}}',
        variable: 'lineItem',
        steps: [action('act', 'add_order_tags', { tags: 'a' }), { id: 'check', type: 'CONDITION', conditions: cond('lineItem.sku') }],
        edges: [{ from: 'check', to: 'act', port: 'true' }],
      },
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const loop = node(result, 'each');
  assert.equal(loop.body.entry, 'check');
  assert.equal(loop.body.nodes[0].id, 'check');
  await assertSuccessParity(result);
});

test('rest string money fields are parsed before numeric comparison', async () => {
  const result = importShopifyFlow({
    name: 'Money',
    steps: [
      trigger('orders/create'),
      { id: 'big', type: 'CONDITION', conditions: [{ field: 'order.totalPrice', operator: 'greater_than', value: 100 }], then: 'yes', else: 'no' },
      action('yes', 'add_order_tags', { tags: 'y' }),
      action('no', 'add_order_tags', { tags: 'n' }),
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const parse = node(result, 'big_parse');
  assert.equal(parse.type, 'code');
  assert.equal(parse.sideEffects, 'none');
  assert.deepEqual(node(result, 'big').condition, {
    op: 'and',
    children: [{ op: 'eq', path: 'steps.big_parse.output.values.ok_m0', value: true }, { op: 'gt', path: 'steps.big_parse.output.values.m0', value: 100 }],
  });
  assert.ok(edgeList(result.definition.edges).includes('big_parse:out>big'));
  assert.ok(edgeList(result.definition.edges).includes('start:out>big_parse'));
  await assertSuccessParity(result);
  const mod = await import(`data:text/javascript,${encodeURIComponent(parse.code)}`);
  const parsed = raw => mod.default({ m0: raw }).values.m0;
  assert.equal(parsed('249.00'), 249);
  assert.equal(parsed('49.99'), 49.99);
  assert.equal(parsed('bad'), null);
  assert.equal(parsed(undefined), null);
  const route = async raw => {
    const sim = await simulateFlowDryRun(result.definition, {
      strictKernelExpr: true,
      triggerPayload: { payload: { total_price: raw } },
      pinData: { big_parse: mod.default({ m0: raw }) },
    });
    assert.equal(sim.ok, true, sim.error);
    return sim.steps.filter(step => step.nodeId === 'yes' || step.nodeId === 'no').map(step => step.nodeId);
  };
  assert.deepEqual(await route('249.00'), ['yes']);
  assert.deepEqual(await route('49.99'), ['no']);
  assert.deepEqual(await route('bad'), ['no']);
});

test('http methods keep their semantics and unsupported verbs fail closed', async () => {
  const build = method => importShopifyFlow(chain(trigger('orders/create'), action('call', 'send_http_request', { method, url: 'https://api.example.com/x' })));
  const options = build('OPTIONS');
  assert.equal(options.ok, true, JSON.stringify(options.report.validation.findings));
  assert.equal(node(options, 'call').method, 'OPTIONS');
  assert.equal(node(options, 'call').sideEffects, 'none');
  assert.equal(node(options, 'call').idempotencyKey, undefined);
  await assertSuccessParity(options);
  for (const method of ['PUT', 'DELETE']) {
    const result = build(method);
    assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
    assert.equal(node(result, 'call').sideEffects, 'idempotent');
    await assertSuccessParity(result);
  }
  for (const method of ['POST', 'PATCH']) {
    const result = build(method);
    assert.equal(node(result, 'call').sideEffects, 'non_idempotent');
    assert.ok(node(result, 'call').idempotencyKey);
    await assertSuccessParity(result);
  }
  for (const method of ['TRACE', 'PURGE', 'CONNECT', 'bogus']) {
    const result = build(method);
    assert.equal(result.ok, false, method);
    assert.ok(codes(result).includes('SHOPIFY_HTTP_METHOD_UNSUPPORTED'), method);
    assert.notEqual(node(result, 'call').method, 'POST');
  }
});

test('explicit condition ports are reserved before unlabeled edges are assigned', async () => {
  const build = explicitPort =>
    importShopifyFlow({
      name: 'Ports',
      steps: [
        trigger('orders/create'),
        { id: 'check', type: 'CONDITION', conditions: cond('order.email', 'a@b.c') },
        action('one', 'add_order_tags', { tags: 'a' }),
        action('two', 'add_order_tags', { tags: 'b' }),
      ],
      edges: [
        { from: 'start', to: 'check' },
        { from: 'check', to: 'one', port: explicitPort },
        { from: 'check', to: 'two' },
      ],
    });
  const trueFirst = build('true');
  assert.equal(trueFirst.ok, true, JSON.stringify(trueFirst.report.validation.findings));
  assert.deepEqual(edgeList(trueFirst.definition.edges.filter(e => e.from === 'check')), ['check:false>two', 'check:true>one']);
  await assertSuccessParity(trueFirst);
  const falseFirst = build('false');
  assert.deepEqual(edgeList(falseFirst.definition.edges.filter(e => e.from === 'check')), ['check:false>one', 'check:true>two']);
  await assertSuccessParity(falseFirst);
  const crowded = importShopifyFlow({
    name: 'Crowded',
    steps: [trigger('orders/create'), { id: 'check', type: 'CONDITION', conditions: cond('order.email', 'a@b.c') }, action('a', 'add_order_tags', { tags: 'a' }), action('b', 'add_order_tags', { tags: 'b' }), action('c', 'add_order_tags', { tags: 'c' })],
    edges: [
      { from: 'start', to: 'check' },
      { from: 'check', to: 'a', port: 'true' },
      { from: 'check', to: 'b', port: 'false' },
      { from: 'check', to: 'c' },
    ],
  });
  assert.equal(crowded.ok, false);
  assert.ok(codes(crowded).includes('SHOPIFY_CONDITION_PORT_AMBIGUOUS'));
});

test('a separate top-level trigger honors its own next step', async () => {
  const result = importShopifyFlow({
    name: 'Trigger Next',
    trigger: { type: 'orders/create', next: 'b' },
    steps: [action('a', 'add_order_tags', { tags: 'a' }), action('b', 'add_order_tags', { tags: 'b' })],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  assert.deepEqual(edgeList(result.definition.edges), ['trigger:out>b']);
  assert.equal(node(result, 'a'), undefined);
  await assertSuccessParity(result);
  for (const key of ['nextStepId', 'target', 'to']) {
    const keyed = importShopifyFlow({ name: 'Trigger Key', trigger: { type: 'orders/create', [key]: 'b' }, steps: [action('a', 'add_order_tags', { tags: 'a' }), action('b', 'add_order_tags', { tags: 'b' })] });
    assert.deepEqual(edgeList(keyed.definition.edges), ['trigger:out>b'], key);
  }
});

test('a step after an inline branched condition fails closed instead of being dropped', async () => {
  const result = importShopifyFlow({
    name: 'Continuation',
    steps: [
      trigger('orders/create'),
      { id: 'check', type: 'CONDITION', conditions: cond('order.email', 'a@b.c'), then: 'yes', else: 'no' },
      action('yes', 'add_order_tags', { tags: 'y' }),
      action('no', 'add_order_tags', { tags: 'n' }),
      action('after', 'add_order_tags', { tags: 'z' }),
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('SHOPIFY_AMBIGUOUS_CONTINUATION'));
  const wired = importShopifyFlow({
    name: 'Continuation Wired',
    steps: [
      trigger('orders/create'),
      { id: 'check', type: 'CONDITION', conditions: cond('order.email', 'a@b.c'), then: 'yes', else: 'no' },
      action('yes', 'add_order_tags', { tags: 'y' }),
      action('no', 'add_order_tags', { tags: 'n' }),
      action('after', 'add_order_tags', { tags: 'z' }),
    ],
    edges: [
      { from: 'start', to: 'check' },
      { from: 'yes', to: 'after' },
    ],
  });
  assert.equal(codes(wired).includes('SHOPIFY_AMBIGUOUS_CONTINUATION'), false);
});

test('unresolved trigger successors fail closed instead of activating every root action', async () => {
  const aliased = importShopifyFlow({
    name: 'Alias',
    trigger: { type: 'orders/create', next: 'missing' },
    steps: [action('a', 'add_order_tags', { tags: 'a' }), action('b', 'add_order_tags', { tags: 'b' })],
  });
  assert.equal(aliased.ok, false);
  assert.ok(codes(aliased).includes('SHOPIFY_UNRESOLVED_TARGET'));
  assert.equal(aliased.definition.edges.some(e => e.to === 'a' || e.to === 'b'), false);
  const partial = importShopifyFlow({
    name: 'Partial',
    trigger: { type: 'orders/create', nextSteps: ['b', 'missing'] },
    steps: [action('a', 'add_order_tags', { tags: 'a' }), action('b', 'add_order_tags', { tags: 'b' })],
  });
  assert.equal(partial.ok, false);
  assert.ok(codes(partial).includes('SHOPIFY_UNRESOLVED_TARGET'));
  assert.equal(partial.definition.edges.some(e => e.to === 'a'), false);
  const embedded = importShopifyFlow({
    name: 'Embedded',
    steps: [{ ...trigger(), next: 'missing' }, action('a', 'add_order_tags', { tags: 'a' })],
  });
  assert.equal(embedded.ok, false);
  assert.ok(codes(embedded).includes('SHOPIFY_UNRESOLVED_TARGET'));
  assert.equal(embedded.definition.edges.some(e => e.to === 'a'), false);
});

test('source supplied $expr and $secretRef keys are rejected in bodies and action arguments', () => {
  for (const key of ['$expr', '$secretRef']) {
    const structured = importShopifyFlow(chain(trigger(), action('call', 'send_http_request', { method: 'POST', url: 'https://api.example.com/x', body: { data: { [key]: 'steps.other.output' } } })));
    assert.equal(structured.ok, false, key);
    assert.ok(codes(structured).includes('SHOPIFY_RESERVED_EXPRESSION_KEY'), key);
    const text = importShopifyFlow(chain(trigger(), action('call', 'send_http_request', { method: 'POST', url: 'https://api.example.com/x', body: JSON.stringify({ [key]: 'x' }) })));
    assert.equal(text.ok, false, key);
    assert.ok(codes(text).includes('SHOPIFY_RESERVED_EXPRESSION_KEY'), key);
    const cell = importShopifyFlow(chain(trigger(), action('row', 'add_row_to_spreadsheet', { spreadsheet: 's', range: 'A1', values: [{ [key]: 'x' }] })));
    assert.equal(cell.ok, false, key);
    assert.ok(codes(cell).includes('SHOPIFY_RESERVED_EXPRESSION_KEY'), key);
  }
  const generated = importShopifyFlow(chain(trigger(), action('call', 'send_http_request', { method: 'POST', url: 'https://api.example.com/x', body: { id: '{{order.id}}' } })));
  assert.equal(generated.ok, true, JSON.stringify(generated.report.validation.findings));
  assert.deepEqual(node(generated, 'call').body, { id: { $expr: 'trigger.payload.id' } });
});

test('NOT combinators negate routing and unknown combinators fail closed', async () => {
  const build = combinator =>
    importShopifyFlow({
      name: 'Combinator',
      steps: [
        trigger('orders/create'),
        { id: 'check', type: 'CONDITION', conditions: { combinator, conditions: [{ field: 'order.email', operator: 'equal_to', value: 'a@b.co' }] }, then: 'yes', else: 'no' },
        action('yes', 'add_order_tags', { tags: 'y' }),
        action('no', 'add_order_tags', { tags: 'n' }),
      ],
    });
  const negated = build('NOT');
  assert.equal(negated.ok, true, JSON.stringify(negated.report.validation.findings));
  assert.deepEqual(node(negated, 'check').condition, { op: 'not', child: { op: 'eq', path: 'trigger.payload.email', value: 'a@b.co' } });
  const route = async email => {
    const sim = await simulateFlowDryRun(negated.definition, { strictKernelExpr: true, triggerPayload: { payload: { email } } });
    assert.equal(sim.ok, true, sim.error);
    return sim.steps.filter(step => step.nodeId === 'yes' || step.nodeId === 'no').map(step => step.nodeId);
  };
  assert.deepEqual(await route('a@b.co'), ['no']);
  assert.deepEqual(await route('other@b.co'), ['yes']);
  await assertSuccessParity(negated);
  const multi = importShopifyFlow({
    name: 'Multi',
    steps: [
      trigger('orders/create'),
      { id: 'check', type: 'CONDITION', conditions: { combinator: 'NOT', conditions: [{ field: 'order.email', operator: 'equal_to', value: 'a' }, { field: 'order.name', operator: 'equal_to', value: 'b' }] }, then: 'yes' },
      action('yes', 'add_order_tags', { tags: 'y' }),
    ],
  });
  assert.equal(node(multi, 'check').condition.op, 'not');
  assert.equal(node(multi, 'check').condition.child.op, 'and');
  for (const combinator of ['XOR', 'NAND', 'NONE_UNKNOWN']) {
    const bad = build(combinator);
    assert.equal(bad.ok, false, combinator);
    assert.ok(codes(bad).includes('SHOPIFY_CONDITION_COMBINATOR_UNSUPPORTED'), combinator);
  }
});

test('credential bearing http urls fail closed and never redirect to a placeholder host', () => {
  const webhook = ['https://hooks.slack.com', 'services', 'T00000000', 'B00000000', 'x'.repeat(24)].join('/');
  const result = importShopifyFlow(chain(trigger(), action('call', 'send_http_request', { method: 'POST', url: webhook, body: { text: 'hi' } })));
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('SHOPIFY_HTTP_URL_CONTAINS_CREDENTIAL'));
  assert.ok(result.report.strippedCredentials >= 1);
  assert.equal(result.definition.nodes.some(n => n.type === 'http_request'), false);
  assert.equal(JSON.stringify(result.definition).includes('api.example.com'), false);
  assert.equal(JSON.stringify(result.definition).includes('hooks.slack.com'), false);
});

test('a flat send_email recipient is not a graph edge', async () => {
  const result = importShopifyFlow({
    name: 'Flat Email',
    steps: [
      trigger('orders/create'),
      { id: 'mail', kind: 'ACTION', action: 'send_email', from: 'noreply@example.com', to: 'ops@example.com', subject: 's', body: 'b' },
      action('tag', 'add_order_tags', { tags: 'x' }),
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  assert.deepEqual(edgeList(result.definition.edges), ['mail:out>tag', 'start:out>mail']);
  assert.equal(node(result, 'mail').args.to, 'ops@example.com');
  await assertSuccessParity(result);
});

test('emitted tools match the curated connector input schemas with zero INVALID_ARGUMENTS', async () => {
  const result = importShopifyFlow({
    name: 'Curated',
    steps: [
      trigger('orders/create'),
      action('tags', 'add_order_tags', { tags: ['vip', 'wholesale'] }),
      action('slack', 'send_slack_message', { channel: 'ops', message: 'hi {{order.name}}' }),
      action('mail', 'send_email', { from: 'noreply@example.com', recipient: '{{order.email}}', subject: 's', body: 'b' }),
      action('row', 'add_row_to_spreadsheet', { spreadsheet: 'sheet-1', range: 'Orders!A:B', values: ['{{order.name}}', 'x'] }),
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  assert.deepEqual(node(result, 'tags').args, {
    order_id: { $expr: 'coalesce(trigger.payload.admin_graphql_api_id, str(trigger.payload.id))' },
    tag: 'vip',
  });
  assert.deepEqual(node(result, 'tags_tag_2').args, {
    order_id: { $expr: 'coalesce(trigger.payload.admin_graphql_api_id, str(trigger.payload.id))' },
    tag: 'wholesale',
  });
  assert.deepEqual(Object.keys(node(result, 'row').args).sort(), ['range', 'spreadsheet_id', 'values']);
  assert.deepEqual(Object.keys(node(result, 'mail').args).sort(), ['from', 'subject', 'text', 'to']);
  const live = new Map([['default', descriptorMap(DESCRIPTORS)]]);
  const aware = validateFlowDefinition(result.definition, { strict: true, toolSchemasByProfile: live });
  assert.deepEqual(aware.findings.filter(f => f.severity === 'error'), []);
  assert.equal(aware.findings.some(f => f.rule === 'INVALID_ARGUMENTS'), false);
  await assertSuccessParity(result);
  const missingFrom = importShopifyFlow(chain(trigger(), action('mail', 'send_email', { recipient: 'a@b.co', subject: 's', body: 'b' })));
  assert.equal(missingFrom.ok, false);
  assert.ok(codes(missingFrom).includes('SHOPIFY_ACTION_ARGS_UNRESOLVED'));
});

test('equal_to and not_equal_to normalize money decimal strings', async () => {
  const build = operator =>
    importShopifyFlow({
      name: 'Money Equal',
      steps: [
        trigger('orders/create'),
        { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.totalPrice', operator, value: 100 }], then: 'yes', else: 'no' },
        action('yes', 'add_order_tags', { tags: 'y' }),
        action('no', 'add_order_tags', { tags: 'n' }),
      ],
    });
  const equal = build('equal_to');
  assert.equal(equal.ok, true, JSON.stringify(equal.report.validation.findings));
  assert.deepEqual(node(equal, 'check').condition, {
    op: 'and',
    children: [{ op: 'eq', path: 'steps.check_parse.output.values.ok_m0', value: true }, { op: 'eq', path: 'steps.check_parse.output.values.m0', value: 100 }],
  });
  const mod = await import(`data:text/javascript,${encodeURIComponent(node(equal, 'check_parse').code)}`);
  assert.equal(mod.default({ m0: '100.00' }).values.m0, 100);
  const sim = await simulateFlowDryRun(equal.definition, {
    strictKernelExpr: true,
    triggerPayload: { payload: { total_price: '100.00' } },
    pinData: { check_parse: { values: { m0: 100, ok_m0: true } } },
  });
  assert.equal(sim.ok, true, sim.error);
  assert.deepEqual(sim.steps.filter(step => step.nodeId === 'yes' || step.nodeId === 'no').map(step => step.nodeId), ['yes']);
  const notEqual = build('not_equal_to');
  assert.deepEqual(node(notEqual, 'check').condition, {
    op: 'and',
    children: [{ op: 'eq', path: 'steps.check_parse.output.values.ok_m0', value: true }, { op: 'neq', path: 'steps.check_parse.output.values.m0', value: 100 }],
  });
});

test('tag conditions match whole comma separated tags instead of substrings', async () => {
  const result = importShopifyFlow({
    name: 'Tags',
    steps: [
      trigger('orders/create'),
      { id: 'vip', type: 'CONDITION', conditions: [{ field: 'order.tags', operator: 'includes', value: 'vip' }], then: 'yes', else: 'no' },
      action('yes', 'add_order_tags', { tags: 'y' }),
      action('no', 'add_order_tags', { tags: 'n' }),
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  assert.deepEqual(node(result, 'vip').condition, { op: 'contains', path: 'steps.vip_parse.output.lists.t0', value: 'vip' });
  assert.deepEqual(node(result, 'vip_parse').input, { t0: { $expr: 'trigger.payload.tags' } });
  const mod = await import(`data:text/javascript,${encodeURIComponent(node(result, 'vip_parse').code)}`);
  const route = async tags => {
    const sim = await simulateFlowDryRun(result.definition, {
      strictKernelExpr: true,
      triggerPayload: { payload: { tags } },
      pinData: { vip_parse: mod.default({ t0: tags }) },
    });
    assert.equal(sim.ok, true, sim.error);
    return sim.steps.filter(step => step.nodeId === 'yes' || step.nodeId === 'no').map(step => step.nodeId);
  };
  assert.deepEqual(await route('non-vip, wholesale'), ['no']);
  assert.deepEqual(await route('vip, wholesale'), ['yes']);
  await assertSuccessParity(result);
});

test('untranslatable http header templates fail closed instead of being dropped', () => {
  const result = importShopifyFlow(chain(trigger(), action('call', 'send_http_request', { method: 'POST', url: 'https://api.example.com/x', headers: { 'X-Order': '{{order.id | upcase}}' } })));
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('SHOPIFY_TEMPLATE_UNSUPPORTED'));
});

test('explicit downstream edges do not disable sequencing of earlier steps', async () => {
  const result = importShopifyFlow({
    name: 'Wait Then Branch',
    steps: [
      trigger('orders/create'),
      { id: 'pause', type: 'WAIT', duration: 5, unit: 'minutes' },
      { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.name', operator: 'contains', value: '#' }] },
      action('yes', 'add_order_tags', { tags: 'y' }),
      action('no', 'add_order_tags', { tags: 'n' }),
    ],
    edges: [
      { from: 'check', to: 'yes', port: 'true' },
      { from: 'check', to: 'no', port: 'false' },
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  assert.deepEqual(
    result.definition.edges.map(e => `${e.from}:${e.port}>${e.to}`).sort(),
    ['check:false>no', 'check:true>yes', 'pause:out>check', 'start:out>pause'],
  );
  await assertSuccessParity(result);
});

test('an unmapped placeholder prerequisite never lets downstream actions run', async () => {
  const descriptors = DESCRIPTORS.filter(desc => desc.name === 'slack_post_message');
  const result = importWithoutDescriptors(
    chain(
      trigger('orders/create'),
      action('cancel', 'cancel_order', {}),
      action('notify', 'send_slack_message', { channel: 'ops', message: 'cancelled' }),
    ),
    { toolDescriptors: descriptors },
  );
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('SHOPIFY_UNMAPPED_PREREQUISITE'));
  assert.equal(
    result.definition.edges.some(e => e.from === 'cancel'),
    false,
  );
  const leaf = importWithoutDescriptors(chain(trigger('orders/create'), action('cancel', 'cancel_order', {})), { toolDescriptors: descriptors });
  assert.equal(codes(leaf).includes('SHOPIFY_UNMAPPED_PREREQUISITE'), false);
});

test('writes inside nested for_each loops fail closed because loop.index resets', () => {
  const result = importShopifyFlow({
    name: 'Nested',
    steps: [
      trigger('orders/create'),
      {
        id: 'outer',
        type: 'FOR_EACH',
        list: '{{order.lineItems}}',
        variable: 'lineItem',
        steps: [
          {
            id: 'inner',
            type: 'FOR_EACH',
            list: '{{lineItem.properties}}',
            variable: 'prop',
            steps: [action('post', 'send_internal_email', { from: 'noreply@example.com', recipient: 'ops@example.com', subject: 's', body: 'x' })],
          },
        ],
      },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('SHOPIFY_NESTED_LOOP_WRITE_UNSUPPORTED'));
});

test('step level NOT wraps a single leaf condition instead of being overridden by its operator', async () => {
  const result = importShopifyFlow({
    name: 'Not Leaf',
    steps: [
      trigger('orders/create'),
      { id: 'check', kind: 'CONDITION', combinator: 'NOT', condition: { field: 'order.financialStatus', operator: 'equal_to', value: 'paid' }, then: 'yes', else: 'no' },
      action('yes', 'add_order_tags', { tags: 'y' }),
      action('no', 'add_order_tags', { tags: 'n' }),
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  assert.deepEqual(node(result, 'check').condition, { op: 'not', child: { op: 'eq', path: 'trigger.payload.financial_status', value: 'paid' } });
  const route = async status => {
    const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { payload: { financial_status: status } } });
    assert.equal(sim.ok, true, sim.error);
    return sim.steps.filter(step => step.nodeId === 'yes' || step.nodeId === 'no').map(step => step.nodeId);
  };
  assert.deepEqual(await route('paid'), ['no']);
  assert.deepEqual(await route('pending'), ['yes']);
});

test('numeric shopify ids are stringified for string typed connect inputs', async () => {
  const result = importShopifyFlow(chain(trigger('orders/create'), action('tags', 'add_order_tags', { tags: ['vip'] })));
  const expectedExpr = 'coalesce(trigger.payload.admin_graphql_api_id, str(trigger.payload.id))';
  assert.deepEqual(node(result, 'tags').args.order_id, { $expr: expectedExpr });
  const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { payload: { id: 1001 } } });
  assert.equal(sim.ok, true, sim.error);
  assert.equal(evaluateKernelExpr(expectedExpr, { trigger: { payload: { id: 1001 } } }), '1001');
  assert.equal(
    evaluateKernelExpr(expectedExpr, {
      trigger: { payload: { id: 1001, admin_graphql_api_id: 'gid://shopify/Order/820982911946154501' } },
    }),
    'gid://shopify/Order/820982911946154501',
  );
});

test('not_equal_to on a missing or unparseable money value fails closed', async () => {
  const result = importShopifyFlow({
    name: 'Money Neq',
    steps: [
      trigger('orders/create'),
      { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.totalPrice', operator: 'not_equal_to', value: 100 }], then: 'yes', else: 'no' },
      action('yes', 'add_order_tags', { tags: 'y' }),
      action('no', 'add_order_tags', { tags: 'n' }),
    ],
  });
  const mod = await import(`data:text/javascript,${encodeURIComponent(node(result, 'check_parse').code)}`);
  const route = async raw => {
    const sim = await simulateFlowDryRun(result.definition, {
      strictKernelExpr: true,
      triggerPayload: { payload: { total_price: raw } },
      pinData: { check_parse: mod.default({ m0: raw }) },
    });
    assert.equal(sim.ok, true, sim.error);
    return sim.steps.filter(step => step.nodeId === 'yes' || step.nodeId === 'no').map(step => step.nodeId);
  };
  assert.deepEqual(await route('250.00'), ['yes']);
  assert.deepEqual(await route('100.00'), ['no']);
  assert.deepEqual(await route('bad'), ['no']);
  assert.deepEqual(await route(undefined), ['no']);
});

test('custom for_each item limits fail closed because the worker does not truncate', () => {
  const build = extra =>
    importShopifyFlow({
      name: 'Limited',
      steps: [
        trigger('orders/create'),
        { id: 'each', type: 'FOR_EACH', list: '{{order.lineItems}}', variable: 'lineItem', ...extra, steps: [action('post', 'add_order_tags', { tags: 'a', orderId: '{{lineItem.id}}' })] },
      ],
    });
  for (const extra of [{ maxItems: 1 }, { limit: 5 }]) {
    const result = build(extra);
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('SHOPIFY_LOOP_LIMIT_UNSUPPORTED'));
  }
  assert.equal(codes(build({})).includes('SHOPIFY_LOOP_LIMIT_UNSUPPORTED'), false);
});

test('graphql uppercase status enums are translated to REST webhook values', async () => {
  const build = (field, value, operator = 'equal_to') =>
    importShopifyFlow({
      name: 'Enum',
      steps: [
        trigger('orders/create'),
        { id: 'check', type: 'CONDITION', conditions: [{ field, operator, value }], then: 'yes', else: 'no' },
        action('yes', 'add_order_tags', { tags: 'y' }),
        action('no', 'add_order_tags', { tags: 'n' }),
      ],
    });
  const route = async (result, payload) => {
    const pinData = {};
    for (const parse of result.definition.nodes.filter(n => n.id === 'check_parse' || n.id.startsWith('check_presence_'))) {
      const mod = await import(`data:text/javascript,${encodeURIComponent(parse.code)}`);
      pinData[parse.id] = mod.default(evaluateParseInput(parse.input, { trigger: { payload } }));
    }
    const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { payload }, pinData });
    assert.equal(sim.ok, true, sim.error);
    return sim.steps.filter(step => step.nodeId === 'yes' || step.nodeId === 'no').map(step => step.nodeId);
  };
  const paid = build('order.displayFinancialStatus', 'PAID');
  assert.equal(paid.ok, true, JSON.stringify(paid.report.validation.findings));
  assert.deepEqual(await route(paid, { financial_status: 'paid' }), ['yes']);
  assert.deepEqual(await route(paid, { financial_status: 'pending' }), ['no']);
  const unfulfilled = build('order.displayFulfillmentStatus', 'UNFULFILLED');
  assert.equal(unfulfilled.ok, true, JSON.stringify(unfulfilled.report.validation.findings));
  assert.deepEqual(await route(unfulfilled, { fulfillment_status: null }), ['yes']);
  assert.deepEqual(await route(unfulfilled, { fulfillment_status: 'fulfilled' }), ['no']);
  assert.deepEqual(await route(unfulfilled, { id: 123 }), ['no']);
  assert.ok(codes(unfulfilled).includes('SHOPIFY_NULL_STATUS_PRESENCE_CHECKED'));
  assert.deepEqual(node(unfulfilled, 'check_presence_0').input, { $expr: 'trigger.payload' });
  await assertSuccessParity(unfulfilled);
  const notUnfulfilled = build('order.displayFulfillmentStatus', 'UNFULFILLED', 'not_equal_to');
  assert.equal(notUnfulfilled.ok, true, JSON.stringify(notUnfulfilled.report.validation.findings));
  assert.deepEqual(await route(notUnfulfilled, { fulfillment_status: 'fulfilled' }), ['yes']);
  assert.deepEqual(await route(notUnfulfilled, { fulfillment_status: null }), ['no']);
  assert.deepEqual(await route(notUnfulfilled, { id: 123 }), ['no']);
  await assertSuccessParity(notUnfulfilled);
  const fulfilled = build('order.displayFulfillmentStatus', 'FULFILLED');
  assert.equal(fulfilled.definition.nodes.some(n => n.id === 'check_parse'), false);
  assert.deepEqual(await route(fulfilled, { fulfillment_status: 'fulfilled' }), ['yes']);
});

function evaluateParseInput(value, context) {
  if (Array.isArray(value)) return value.map(item => evaluateParseInput(item, context));
  if (value === null || typeof value !== 'object') return value;
  if (typeof value.$expr === 'string') return evaluateKernelExpr(value.$expr, context);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, evaluateParseInput(item, context)]));
}

const edgeSet = result => result.definition.edges.map(e => `${e.from}:${e.port}>${e.to}`);

test('add_order_tags without a descriptor propagates its placeholder flag and blocks downstream writes', () => {
  const result = importWithoutDescriptors(
    chain(trigger('orders/create'), action('tagit', 'add_order_tags', { tags: 'vip' }), action('call', 'send_http_request', { method: 'POST', url: 'https://api.example.com/x', body: { a: 1 } })),
    { toolDescriptors: [] },
  );
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('SHOPIFY_UNMAPPED_PREREQUISITE'));
  assert.equal(result.definition.edges.some(e => e.from === 'tagit'), false);
});

test('an unmapped step inside a for_each body blocks executable actions after the loop', () => {
  const result = importShopifyFlow({
    name: 'Loop Prereq',
    steps: [
      trigger('orders/create'),
      { id: 'each', type: 'FOR_EACH', list: '{{order.lineItems}}', variable: 'lineItem', steps: [action('mystery', 'custom_unknown_action', {})] },
      action('notify', 'send_http_request', { method: 'POST', url: 'https://api.example.com/x', body: { a: 1 } }),
    ],
    edges: [
      { from: 'start', to: 'each' },
      { from: 'each', to: 'notify' },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('SHOPIFY_UNMAPPED_PREREQUISITE'));
  assert.equal(result.definition.edges.some(e => e.from === 'each'), false);
});

test('a loop body declared as step ids keeps the declared order', async () => {
  const result = importShopifyFlow({
    name: 'Body Order',
    steps: [
      trigger('orders/create'),
      action('send', 'send_slack_message', { channel: 'ops', message: 'sent' }),
      action('validate', 'send_slack_message', { channel: 'ops', message: 'validated' }),
      { id: 'each', type: 'FOR_EACH', list: '{{order.lineItems}}', variable: 'lineItem', body: ['validate', 'send'] },
    ],
    edges: [{ from: 'start', to: 'each' }],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const body = node(result, 'each').body;
  assert.equal(body.entry, 'validate');
  assert.deepEqual(body.edges.map(e => `${e.from}>${e.to}`), ['validate>send']);
  await assertSuccessParity(result);
});

test('an http body that contains a raw secret fails closed instead of sending an empty body', () => {
  const secret = ['sk', 'live', '123456789012345678901234'].join('_');
  const result = importShopifyFlow(chain(trigger('orders/create'), action('call', 'send_http_request', { method: 'POST', url: 'https://api.example.com/x', body: { token: secret } })));
  assert.equal(result.ok, false);
  assert.ok(result.report.validation.findings.some(f => f.rule === 'SHOPIFY_HTTP_BODY_CONTAINS_SECRET'));
  assert.ok(result.report.strippedCredentials >= 1);
  assert.equal(node(result, 'call').type, 'noop');
  assert.equal(JSON.stringify(result.definition).includes(secret), false);
});

test('NOT over a money comparison keeps the parse-validity guard outside the negation', async () => {
  const result = importShopifyFlow({
    name: 'Not Money',
    steps: [
      trigger('orders/create'),
      { id: 'check', type: 'CONDITION', conditions: { combinator: 'NOT', conditions: [{ field: 'order.totalPrice', operator: 'equal_to', value: 100 }] }, then: 'yes', else: 'no' },
      action('yes', 'add_order_tags', { tags: 'y' }),
      action('no', 'add_order_tags', { tags: 'n' }),
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  assert.deepEqual(node(result, 'check').condition, {
    op: 'and',
    children: [
      { op: 'eq', path: 'steps.check_parse.output.values.ok_m0', value: true },
      { op: 'not', child: { op: 'eq', path: 'steps.check_parse.output.values.m0', value: 100 } },
    ],
  });
  const parse = node(result, 'check_parse');
  const mod = await import(`data:text/javascript,${encodeURIComponent(parse.code)}`);
  const route = async raw => {
    const sim = await simulateFlowDryRun(result.definition, {
      strictKernelExpr: true,
      triggerPayload: { payload: { total_price: raw } },
      pinData: { check_parse: mod.default({ m0: raw }) },
    });
    assert.equal(sim.ok, true, sim.error);
    return sim.steps.filter(step => step.nodeId === 'yes' || step.nodeId === 'no').map(step => step.nodeId);
  };
  assert.deepEqual(await route('not-a-number'), ['no']);
  assert.deepEqual(await route(undefined), ['no']);
  assert.deepEqual(await route('50.00'), ['yes']);
  assert.deepEqual(await route('100.00'), ['no']);
});

test('standalone dynamic spreadsheet cells are stringified', async () => {
  const result = importShopifyFlow(chain(trigger('orders/create'), action('row', 'add_row_to_spreadsheet', { spreadsheet: 'sheet-1', range: 'A1', values: ['{{order.id}}', 'Order {{order.id}}', 7] })));
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const [first, second, third] = node(result, 'row').args.values;
  assert.deepEqual(first, { $expr: 'str(trigger.payload.id)' });
  assert.equal(third, '7');
  const evaluated = evaluateKernelExpr(first.$expr, { trigger: { payload: { id: 1001 } } });
  assert.equal(typeof evaluated, 'string');
  assert.equal(evaluated, '1001');
  assert.equal(typeof second.$expr, 'string');
  await assertSuccessParity(result);
});

test('liquid templates inside list comparison values fail closed', () => {
  for (const operator of ['is_one_of', 'not_in', 'in']) {
    const result = importShopifyFlow({
      name: 'Dynamic List',
      steps: [trigger('orders/create'), { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.email', operator, value: ['a@example.com', '{{order.name}}'] }] }, action('yes', 'add_order_tags', { tags: 'y' })],
      edges: [
        { from: 'start', to: 'check' },
        { from: 'check', to: 'yes', label: 'true' },
      ],
    });
    assert.equal(result.ok, false, operator);
    assert.equal(node(result, 'check').type, 'noop');
    assert.equal(result.definition.edges.some(e => e.from === 'check'), false);
    assert.ok(result.report.validation.findings.some(f => f.rule === 'SHOPIFY_CONDITION_DYNAMIC_VALUE_UNSUPPORTED'), operator);
  }
});

test('cancel_order approval target uses the literal order id', async () => {
  for (const [orderId, expected] of [['1001', "'order:1001'"], [1001, "'order:1001'"]]) {
    const result = importShopifyFlow(chain(trigger('orders/paid'), action('cancel', 'cancel_order', { orderId, reason: 'FRAUD' })));
    assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
    assert.deepEqual(node(result, 'cancel_approval').target, { $expr: expected });
    assert.equal(evaluateKernelExpr(expected, {}), 'order:1001');
  }
  const dynamic = importShopifyFlow(chain(trigger('orders/paid'), action('cancel', 'cancel_order', { reason: 'FRAUD' })));
  assert.deepEqual(node(dynamic, 'cancel_approval').target, {
    $expr: "concat('order:', coalesce(trigger.payload.admin_graphql_api_id, str(trigger.payload.id)))",
  });
});

test('unknown edge endpoints fail closed instead of promoting downstream steps', () => {
  const result = importShopifyFlow({
    name: 'Dangling',
    steps: [trigger(), action('check', 'add_order_tags', { tags: 'a' }), action('send', 'add_order_tags', { tags: 'b' })],
    edges: [
      { from: 'start', to: 'check' },
      { from: 'check', to: 'missing' },
      { from: 'missing', to: 'send' },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('SHOPIFY_UNRESOLVED_EDGE_ENDPOINT'));
  assert.ok(result.report.validation.findings.some(f => f.rule === 'SHOPIFY_UNRESOLVED_EDGE_ENDPOINT'));
  assert.equal(result.definition.edges.some(e => e.to === 'send' && e.from === result.definition.trigger.id), false);
  const triggerless = importShopifyFlow({
    name: 'Dangling No Trigger',
    steps: [action('check', 'add_order_tags', { tags: 'a' }), action('send', 'add_order_tags', { tags: 'b' })],
    edges: [
      { from: 'check', to: 'missing' },
      { from: 'missing', to: 'send' },
    ],
  });
  assert.equal(triggerless.ok, false);
  assert.equal(triggerless.definition.edges.some(e => e.to === 'send'), false);
});

test('step-level NOT wraps an AND or OR group', async () => {
  const result = importShopifyFlow({
    name: 'Not Or',
    steps: [
      trigger('orders/create'),
      {
        id: 'check',
        type: 'CONDITION',
        combinator: 'NOT',
        conditions: { combinator: 'OR', conditions: [{ field: 'order.email', operator: 'equal_to', value: 'a' }, { field: 'order.name', operator: 'equal_to', value: 'b' }] },
        then: 'yes',
        else: 'no',
      },
      action('yes', 'add_order_tags', { tags: 'y' }),
      action('no', 'add_order_tags', { tags: 'n' }),
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  assert.deepEqual(node(result, 'check').condition, {
    op: 'not',
    child: {
      op: 'or',
      children: [
        { op: 'eq', path: 'trigger.payload.email', value: 'a' },
        { op: 'eq', path: 'trigger.payload.name', value: 'b' },
      ],
    },
  });
  const route = async payload => {
    const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { payload } });
    assert.equal(sim.ok, true, sim.error);
    return sim.steps.filter(step => step.nodeId === 'yes' || step.nodeId === 'no').map(step => step.nodeId);
  };
  assert.deepEqual(await route({ email: 'a', name: 'x' }), ['no']);
  assert.deepEqual(await route({ email: 'x', name: 'b' }), ['no']);
  assert.deepEqual(await route({ email: 'x', name: 'y' }), ['yes']);
  await assertSuccessParity(result);
});

test('http secret refs differ across workflows sharing a connect profile', () => {
  const build = name =>
    importShopifyFlow({
      name,
      steps: [trigger(), action('call', 'send_http_request', { url: 'https://hooks.example.com/x', method: 'POST', headers: [{ key: 'Authorization', value: 'Bearer abc' }] })],
      edges: [{ from: 'start', to: 'call' }],
    });
  const first = node(build('Flow One'), 'call').headers.Authorization.$secretRef;
  const second = node(build('Flow Two'), 'call').headers.Authorization.$secretRef;
  assert.notEqual(first, second);
  assert.ok(first.split('/')[1].length <= 128);
  assert.match(first.split('/')[1], /^[A-Za-z][A-Za-z0-9_]*$/);
});

test('standalone dynamic http header values are stringified', async () => {
  const result = importShopifyFlow(
    chain(trigger(), action('call', 'send_http_request', { url: 'https://hooks.example.com/x', method: 'GET', headers: [{ key: 'X-Order', value: '{{order.id}}' }] })),
  );
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const header = node(result, 'call').headers['X-Order'];
  assert.deepEqual(header, { $expr: 'str(trigger.payload.id)' });
  const value = evaluateKernelExpr(header.$expr, { trigger: { payload: { id: 1001 } } });
  assert.equal(typeof value, 'string');
  assert.equal(value, '1001');
});

test('list comparisons on money fields parse decimal strings with a validity guard', async () => {
  const build = operator =>
    importShopifyFlow({
      name: 'Money List',
      steps: [
        trigger('orders/create'),
        { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.totalPrice', operator, value: [100, 200] }], then: 'yes', else: 'no' },
        action('yes', 'add_order_tags', { tags: 'y' }),
        action('no', 'add_order_tags', { tags: 'n' }),
      ],
    });
  const route = async (result, pin) => {
    const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { payload: { total_price: '100.00' } }, pinData: { check_parse: { values: pin } } });
    assert.equal(sim.ok, true, sim.error);
    return sim.steps.filter(step => step.nodeId === 'yes' || step.nodeId === 'no').map(step => step.nodeId);
  };
  const notIn = build('not_in');
  assert.equal(notIn.ok, true, JSON.stringify(notIn.report.validation.findings));
  assert.deepEqual(node(notIn, 'check').condition, {
    op: 'and',
    children: [{ op: 'eq', path: 'steps.check_parse.output.values.ok_m0', value: true }, { op: 'not_in', path: 'steps.check_parse.output.values.m0', values: [100, 200] }],
  });
  const mod = await import(`data:text/javascript,${encodeURIComponent(node(notIn, 'check_parse').code)}`);
  assert.equal(mod.default({ m0: '100.00' }).values.m0, 100);
  assert.deepEqual(await route(notIn, mod.default({ m0: '100.00' }).values), ['no']);
  assert.deepEqual(await route(notIn, mod.default({ m0: '150.00' }).values), ['yes']);
  assert.deepEqual(await route(notIn, mod.default({ m0: 'abc' }).values), ['no']);
  const isIn = build('is_one_of');
  assert.deepEqual(await route(isIn, mod.default({ m0: '100.00' }).values), ['yes']);
  assert.deepEqual(await route(isIn, mod.default({ m0: 'abc' }).values), ['no']);
  await assertSuccessParity(notIn);
});

test('tag lists beyond the 50 tag cap are rejected', () => {
  const tags = Array.from({ length: 51 }, (_, index) => `tag${index}`);
  const over = importShopifyFlow(chain(trigger(), action('tagit', 'add_order_tags', { tags })));
  assert.equal(over.ok, false);
  assert.ok(codes(over).includes('SHOPIFY_TAG_LIST_TOO_LARGE'));
  const exact = importShopifyFlow(chain(trigger(), action('tagit', 'add_order_tags', { tags: tags.slice(0, 50) })));
  assert.equal(exact.ok, true, JSON.stringify(exact.report.validation.findings));
  assert.equal(exact.definition.nodes.filter(n => n.id.startsWith('tagit')).length, 50);
});

test('form encoded and key value http bodies with plaintext credentials fail closed', () => {
  const bodies = ['password=example-only&order={{order.id}}', 'order={{order.id}}&client_secret=abc123&x=1', 'grant=1&access%5Ftoken=plain-value'];
  for (const body of bodies) {
    const result = importShopifyFlow(
      chain(trigger('orders/create'), action('call', 'send_http_request', { method: 'POST', url: 'https://api.example.com/x', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body })),
    );
    assert.equal(result.ok, false, body);
    assert.ok(result.report.validation.findings.some(f => f.rule === 'SHOPIFY_HTTP_BODY_CONTAINS_SECRET'), body);
    assert.ok(result.report.strippedCredentials >= 1, body);
    assert.equal(node(result, 'call').type, 'noop', body);
    const serialized = JSON.stringify(result.definition);
    assert.equal(serialized.includes('example-only'), false);
    assert.equal(serialized.includes('abc123'), false);
    assert.equal(serialized.includes('plain-value'), false);
  }
  const clean = importShopifyFlow(
    chain(trigger('orders/create'), action('call', 'send_http_request', { method: 'POST', url: 'https://api.example.com/x', body: 'token={{order.id}}&order={{order.id}}&note=hello' })),
  );
  assert.equal(clean.ok, true, JSON.stringify(clean.report.validation.findings));
  assert.equal(node(clean, 'call').type, 'http_request');
});

test('a loop body referencing a missing step fails closed and blocks downstream actions', () => {
  const result = importShopifyFlow({
    name: 'Missing Body',
    steps: [
      trigger('orders/create'),
      { id: 'each', type: 'FOR_EACH', list: '{{order.lineItems}}', variable: 'lineItem', body: ['missing'] },
      action('notify', 'send_http_request', { method: 'POST', url: 'https://api.example.com/x', body: { a: 1 } }),
    ],
    edges: [
      { from: 'start', to: 'each' },
      { from: 'each', to: 'notify' },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(result.report.validation.findings.some(f => f.rule === 'SHOPIFY_UNRESOLVED_LOOP_BODY_STEP'));
  assert.equal(result.definition.edges.some(e => e.from === 'each'), false);
});

test('a condition moved into a loop keeps its branch targets and cross scope edges fail closed', async () => {
  const moved = importShopifyFlow({
    name: 'Move Condition',
    steps: [
      trigger('orders/create'),
      { id: 'check', type: 'CONDITION', conditions: [{ field: 'lineItem.sku', operator: 'equal_to', value: 'A' }], then: 'yes', else: 'no' },
      action('yes', 'send_slack_message', { channel: 'ops', message: 'yes' }),
      action('no', 'send_slack_message', { channel: 'ops', message: 'no' }),
      { id: 'each', type: 'FOR_EACH', list: '{{order.lineItems}}', variable: 'lineItem', body: ['check'] },
    ],
    edges: [{ from: 'start', to: 'each' }],
  });
  assert.equal(moved.ok, true, JSON.stringify(moved.report.validation.findings));
  const body = node(moved, 'each').body;
  assert.deepEqual(body.nodes.map(n => n.id).sort(), ['check', 'no', 'yes']);
  assert.deepEqual(body.edges.map(e => [e.from, e.port, e.to]).sort(), [['check', 'false', 'no'], ['check', 'true', 'yes']]);
  assert.equal(moved.definition.nodes.some(n => n.id === 'yes'), false);
  await assertSuccessParity(moved);

  const crossing = importShopifyFlow({
    name: 'Cross Scope',
    steps: [
      trigger('orders/create'),
      { id: 'each', type: 'FOR_EACH', list: '{{order.lineItems}}', variable: 'lineItem', steps: [action('inner', 'send_slack_message', { channel: 'ops', message: 'inner' })] },
      action('outer', 'send_slack_message', { channel: 'ops', message: 'outer' }),
    ],
    edges: [
      { from: 'start', to: 'each' },
      { from: 'outer', to: 'inner' },
    ],
  });
  assert.equal(crossing.ok, false);
  assert.ok(crossing.report.validation.findings.some(f => f.rule === 'SHOPIFY_CROSS_SCOPE_EDGE'));
});

test('a group typed OR under a step level NOT keeps the OR inside the negation', async () => {
  const result = importShopifyFlow({
    name: 'Not Typed Or',
    steps: [
      trigger('orders/create'),
      {
        id: 'check',
        type: 'CONDITION',
        combinator: 'NOT',
        condition: { type: 'OR', conditions: [{ field: 'order.email', operator: 'equal_to', value: 'a' }, { field: 'order.name', operator: 'equal_to', value: 'b' }] },
        then: 'yes',
        else: 'no',
      },
      action('yes', 'add_order_tags', { tags: 'y' }),
      action('no', 'add_order_tags', { tags: 'n' }),
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  assert.deepEqual(node(result, 'check').condition, {
    op: 'not',
    child: {
      op: 'or',
      children: [
        { op: 'eq', path: 'trigger.payload.email', value: 'a' },
        { op: 'eq', path: 'trigger.payload.name', value: 'b' },
      ],
    },
  });
  const route = async payload => {
    const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { payload } });
    assert.equal(sim.ok, true, sim.error);
    return sim.steps.filter(step => step.nodeId === 'yes' || step.nodeId === 'no').map(step => step.nodeId);
  };
  assert.deepEqual(await route({ email: 'a', name: 'x' }), ['no']);
  assert.deepEqual(await route({ email: 'x', name: 'b' }), ['no']);
  assert.deepEqual(await route({ email: 'x', name: 'y' }), ['yes']);
  await assertSuccessParity(result);
});

test('action step ids never shadow shopify resource roots', () => {
  const result = importShopifyFlow({
    name: 'Shadow',
    steps: [
      trigger('orders/create'),
      action('order', 'send_slack_message', { channel: 'ops', message: 'first' }),
      action('notify', 'send_slack_message', { channel: 'ops', message: 'Order {{order.id}}' }),
    ],
  });
  const notify = node(result, 'notify');
  assert.ok(JSON.stringify(notify).includes('trigger.payload.id'), JSON.stringify(notify));
  assert.equal(JSON.stringify(notify).includes('steps.order.output'), false);
});

test('wait until parsing is host timezone independent and fails closed without a timezone', () => {
  const naive = '2026-05-01T09:00:00';
  const wait = props => ({ name: 'Wait', steps: [trigger('orders/create'), { id: 'pause', type: 'WAIT', properties: props }, action('after', 'send_slack_message', { channel: 'ops', message: 'x' })] });
  const original = process.env.TZ;
  const outputs = [];
  try {
    for (const host of ['UTC', 'Asia/Tokyo', 'America/Los_Angeles']) {
      process.env.TZ = host;
      const zoned = importShopifyFlow({ ...wait({ until: naive }), settings: { timezone: 'America/New_York' } });
      assert.equal(zoned.ok, true, JSON.stringify(zoned.report.validation.findings));
      outputs.push(node(zoned, 'pause').waitUntil);
      const missing = importShopifyFlow(wait({ until: naive }));
      assert.equal(missing.ok, false);
      assert.ok(missing.report.validation.findings.some(f => f.rule === 'SHOPIFY_WAIT_TIMEZONE_AMBIGUOUS'));
    }
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
  assert.deepEqual(outputs, ['2026-05-01T13:00:00.000Z', '2026-05-01T13:00:00.000Z', '2026-05-01T13:00:00.000Z']);
  const explicit = importShopifyFlow(wait({ until: '2026-05-01T09:00:00+02:00' }));
  assert.equal(node(explicit, 'pause').waitUntil, '2026-05-01T07:00:00.000Z');
});

test('id comparisons match numeric and string REST ids for equality, inequality and membership', async () => {
  const build = (field, operator, value) =>
    importShopifyFlow({
      name: 'Ids',
      steps: [
        trigger('orders/create'),
        { id: 'check', type: 'CONDITION', conditions: [{ field, operator, value }], then: 'yes', else: 'no' },
        action('yes', 'add_order_tags', { tags: 'y' }),
        action('no', 'add_order_tags', { tags: 'n' }),
      ],
    });
  const route = async (result, payload) => {
    const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { payload } });
    assert.equal(sim.ok, true, sim.error);
    return sim.steps.filter(step => step.nodeId === 'yes' || step.nodeId === 'no').map(step => step.nodeId);
  };
  const equal = build('order.id', 'equal_to', '123');
  assert.equal(equal.ok, true, JSON.stringify(equal.report.validation.findings));
  assert.deepEqual(node(equal, 'check').condition, { op: 'in', path: 'trigger.payload.id', values: [123, '123'] });
  assert.deepEqual(await route(equal, { id: 123 }), ['yes']);
  assert.deepEqual(await route(equal, { id: '123' }), ['yes']);
  assert.deepEqual(await route(equal, { id: 124 }), ['no']);
  await assertSuccessParity(equal);
  const gid = build('order.id', 'equal_to', 'gid://shopify/Order/123');
  assert.deepEqual(await route(gid, { id: 123 }), ['yes']);
  const notEqual = build('order.id', 'not_equal_to', 123);
  assert.deepEqual(node(notEqual, 'check').condition, { op: 'not_in', path: 'trigger.payload.id', values: [123, '123'] });
  assert.deepEqual(await route(notEqual, { id: '123' }), ['no']);
  assert.deepEqual(await route(notEqual, { id: 123 }), ['no']);
  assert.deepEqual(await route(notEqual, { id: 5 }), ['yes']);
  await assertSuccessParity(notEqual);
  const member = build('order.customer.id', 'is_one_of', ['7', 8]);
  assert.deepEqual(node(member, 'check').condition, { op: 'in', path: 'trigger.payload.customer.id', values: [7, '7', 8, '8'] });
  assert.deepEqual(await route(member, { customer: { id: 7 } }), ['yes']);
  assert.deepEqual(await route(member, { customer: { id: '8' } }), ['yes']);
  assert.deepEqual(await route(member, { customer: { id: 9 } }), ['no']);
  const notMember = build('order.customer.id', 'is_not_one_of', ['7']);
  assert.deepEqual(await route(notMember, { customer: { id: 7 } }), ['no']);
  assert.deepEqual(await route(notMember, { customer: { id: 9 } }), ['yes']);
  await assertSuccessParity(notMember);
  const text = build('order.name', 'equal_to', '123');
  assert.deepEqual(node(text, 'check').condition, { op: 'eq', path: 'trigger.payload.name', value: '123' });
});

test('schedule triggers reject out-of-range fields, unsupported intervals and invalid timezones', async () => {
  const build = trigger => importShopifyFlow({ name: 'Sched', trigger, steps: [action('note', 'send_slack_message', { channel: 'ops', message: 'x' })] });
  const bad = build({ type: 'scheduled', timezone: 'America/Chicgo', schedule: { frequency: 'daily', hour: 25, minute: 99 } });
  assert.equal(bad.ok, false);
  const rules = bad.report.validation.findings.map(f => f.rule);
  assert.ok(rules.includes('SHOPIFY_SCHEDULE_FIELD_INVALID'));
  assert.ok(rules.includes('SHOPIFY_SCHEDULE_TIMEZONE_INVALID'));
  assert.notEqual(bad.definition.trigger.timezone, 'America/Chicgo');
  for (const schedule of [{ frequency: 'daily', hour: 25 }, { frequency: 'hourly', minute: 60 }, { frequency: 'weekly', dayOfWeek: 7 }, { frequency: 'daily', hour: 1.5 }, { frequency: 'daily', hour: 'noon' }, { frequency: 'hourly', interval: 2 }, { frequency: 'daily', minute: -1 }]) {
    const result = build({ type: 'scheduled', schedule });
    assert.equal(result.ok, false, JSON.stringify(schedule));
    assert.ok(result.report.validation.findings.some(f => f.rule === 'SHOPIFY_SCHEDULE_FIELD_INVALID'), JSON.stringify(schedule));
  }
  const badZoneCron = build({ type: 'scheduled', cron: '0 3 * * *', timezone: 'Mars/Olympus' });
  assert.equal(badZoneCron.ok, false);
  assert.ok(badZoneCron.report.validation.findings.some(f => f.rule === 'SHOPIFY_SCHEDULE_TIMEZONE_INVALID'));
  const good = build({ type: 'scheduled', timezone: 'America/Chicago', schedule: { frequency: 'weekly', hour: 23, minute: 59, dayOfWeek: 0, interval: 1 } });
  assert.equal(good.ok, true, JSON.stringify(good.report.validation.findings));
  assert.deepEqual(good.definition.trigger, { id: 'trigger', type: 'schedule', cron: '59 23 * * 0', timezone: 'America/Chicago' });
  await assertSuccessParity(good);
});

test('a disconnected action chain is never attached to the trigger as an unconditional entry', async () => {
  const branchSteps = [
    { id: 'check', type: 'CONDITION', conditions: cond('order.email', 'a@b.c'), then: 'yes', else: 'no' },
    action('yes', 'add_order_tags', { tags: 'y' }),
    action('no', 'add_order_tags', { tags: 'n' }),
    action('after', 'add_order_tags', { tags: 'a' }),
    action('next', 'add_order_tags', { tags: 'b' }),
  ];
  const topLevel = importShopifyFlow({ name: 'Top Level', trigger: { type: 'orders/create' }, steps: branchSteps, edges: [{ from: 'after', to: 'next' }] });
  const stepTrigger = importShopifyFlow({ name: 'Step Trigger', steps: [trigger('orders/create'), ...branchSteps], edges: [{ from: 'after', to: 'next' }] });
  const explicitNext = importShopifyFlow({ name: 'Explicit Next', trigger: { type: 'orders/create', next: 'check' }, steps: branchSteps, edges: [{ from: 'after', to: 'next' }] });
  assert.ok(topLevel.report.validation.findings.some(f => f.rule === 'SHOPIFY_AMBIGUOUS_ENTRY'));
  for (const result of [topLevel, stepTrigger, explicitNext]) {
    assert.equal(result.ok, false);
    assert.ok(result.report.validation.findings.some(f => f.rule === 'SHOPIFY_AMBIGUOUS_ENTRY' || f.rule === 'SHOPIFY_DISCONNECTED_CHAIN'));
    const triggerId = result.definition.trigger.id;
    const fromTrigger = result.definition.edges.filter(e => e.from === triggerId).map(e => e.to);
    assert.deepEqual(fromTrigger, ['check']);
    assert.equal(result.definition.edges.some(e => e.to === 'after'), false);
    const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { payload: { email: 'x@y.z' } } });
    const visited = sim.steps.map(step => step.nodeId);
    assert.equal(visited.includes('after'), false);
    assert.equal(visited.includes('next'), false);
  }
  const wired = importShopifyFlow({ name: 'Wired', trigger: { type: 'orders/create', next: 'check' }, steps: branchSteps, edges: [{ from: 'yes', to: 'after' }, { from: 'after', to: 'next' }] });
  assert.equal(wired.ok, true, JSON.stringify(wired.report.validation.findings));
  assert.equal(wired.report.validation.findings.some(f => f.rule === 'SHOPIFY_AMBIGUOUS_ENTRY' || f.rule === 'SHOPIFY_DISCONNECTED_CHAIN'), false);
  await assertSuccessParity(wired);
  assert.deepEqual(wired.definition.edges.filter(e => e.from === wired.definition.trigger.id).map(e => e.to), ['check']);
});

test('a branch target declared by then and by an unlabeled edge binds only to the true port', async () => {
  const result = importShopifyFlow({
    name: 'Duplicate Branch',
    steps: [
      trigger('orders/create'),
      { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.name', operator: 'equal_to', value: 'VIP' }], then: 'a' },
      action('a', 'send_slack_message', { channel: 'ops', message: 'vip' }),
    ],
    edges: [
      { from: 'start', to: 'check' },
      { from: 'check', to: 'a' },
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  assert.deepEqual(result.definition.edges.filter(e => e.from === 'check').map(e => `${e.port}>${e.to}`), ['true>a']);
  await assertSuccessParity(result);
  const payload = name => ({ provider: 'shopify', eventType: 'orders/create', deliveryId: `d-${name}`, verified: true, payload: { id: 1, name } });
  const matched = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: payload('VIP') });
  assert.equal(matched.ok, true, matched.error);
  assert.ok(matched.steps.some(step => step.nodeId === 'a'));
  const unmatched = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: payload('REG') });
  assert.equal(unmatched.ok, true, unmatched.error);
  assert.equal(unmatched.steps.some(step => step.nodeId === 'a'), false);
});

test('a for_each body whose steps form a cycle with no entry fails closed and blocks later writes', () => {
  const result = importShopifyFlow({
    name: 'Cyclic Body',
    steps: [
      trigger('orders/create'),
      {
        id: 'each',
        type: 'FOR_EACH',
        list: '{{order.lineItems}}',
        variable: 'lineItem',
        steps: [action('first', 'send_slack_message', { channel: 'ops', message: 'one' }), action('second', 'send_slack_message', { channel: 'ops', message: 'two' })],
        edges: [
          { from: 'first', to: 'second' },
          { from: 'second', to: 'first' },
        ],
      },
      action('notify', 'send_http_request', { method: 'POST', url: 'https://hooks.partner.test/x', body: { a: 1 } }),
    ],
    edges: [
      { from: 'start', to: 'each' },
      { from: 'each', to: 'notify' },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(result.report.validation.findings.some(f => f.rule === 'SHOPIFY_LOOP_BODY_CYCLE'));
  const each = node(result, 'each');
  assert.equal(each.type, 'noop');
  assert.equal(result.definition.nodes.some(n => n.type === 'for_each'), false);
  assert.equal(result.definition.edges.some(e => e.from === 'each'), false);
  assert.ok(codes(result).includes('SHOPIFY_UNMAPPED_PREREQUISITE'));
});

test('http actions with a missing or invalid url become noop placeholders without a placeholder host', () => {
  for (const props of [
    { method: 'POST', body: { a: 1 }, headers: { 'X-Trace': 'abc' } },
    { method: 'POST', url: 'not a url', body: { a: 1 }, headers: { 'X-Trace': 'abc' } },
    { method: 'POST', url: 'https://{{order.someUnknownField}}.partner.test/x', body: { a: 1 } },
  ]) {
    const result = importShopifyFlow(chain(trigger(), action('call', 'send_http_request', props)));
    const label = JSON.stringify(props);
    assert.equal(result.ok, false, label);
    assert.ok(result.report.validation.findings.some(f => f.rule === 'SHOPIFY_HTTP_URL_UNSUPPORTED'), label);
    const call = node(result, 'call');
    assert.equal(call.type, 'noop', label);
    assert.equal(call.headers, undefined, label);
    assert.equal(call.body, undefined, label);
    assert.equal(result.definition.nodes.some(n => n.type === 'http_request'), false, label);
    assert.equal(JSON.stringify(result.definition).includes('api.example.com'), false, label);
  }
});

test('standalone dynamic tags are stringified so numeric ids satisfy string tool inputs', async () => {
  const result = importShopifyFlow({
    name: 'Numeric Tag',
    steps: [
      trigger(),
      { id: 'each', type: 'FOR_EACH', list: 'order.lineItems', variable: 'lineItem', steps: [action('tag', 'add_order_tags', { tags: '{{lineItem.productId}}' })] },
    ],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const tagArg = node(result, 'each').body.nodes[0].args.tag;
  assert.deepEqual(tagArg, { $expr: 'str(loop.item.product_id)' });
  const evaluated = evaluateKernelExpr(tagArg.$expr, { loop: { item: { product_id: 98765 }, index: 0 } });
  assert.equal(typeof evaluated, 'string');
  assert.equal(evaluated, '98765');
  await assertSuccessParity(result);
  const sim = await simulateFlowDryRun(result.definition, {
    strictKernelExpr: true,
    triggerPayload: { provider: 'shopify', eventType: 'orders/create', deliveryId: 'd1', verified: true, payload: { id: 1001, line_items: [{ product_id: 98765 }] } },
  });
  assert.equal(sim.ok, true, sim.error);
  const tagStep = sim.steps.find(step => step.nodeId === 'tag');
  assert.ok(tagStep, JSON.stringify(sim.steps.map(step => step.nodeId)));
  assert.equal(tagStep.output.args.tag, '98765');
  assert.equal(typeof tagStep.output.args.tag, 'string');
});

const findingRules = result => result.report.validation.findings.map(f => f.rule);
const simulatedIds = sim => sim.steps.map(step => step.nodeId);

test('unrecognized condition edge labels disconnect both branches instead of assigning ports by edge order', async () => {
  const result = importShopifyFlow({
    name: 'Reversed Labels',
    steps: [
      trigger('orders/create'),
      { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.email', operator: 'equal_to', value: 'vip@example.com' }] },
      action('on_false', 'send_slack_message', { channel: 'ops', message: 'not vip' }),
      action('on_true', 'send_slack_message', { channel: 'ops', message: 'vip' }),
    ],
    edges: [
      { from: 'start', to: 'check' },
      { from: 'check', to: 'on_false', label: 'false_branch' },
      { from: 'check', to: 'on_true', label: 'true_branch' },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(findingRules(result).includes('SHOPIFY_BRANCH_LABEL_INVALID'));
  assert.equal(result.definition.edges.some(e => e.from === 'check'), false);
  assert.equal(result.definition.nodes.some(n => n.id === 'on_false' || n.id === 'on_true'), false);
  for (const email of ['vip@example.com', 'other@example.com']) {
    const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { payload: { email } } });
    assert.equal(simulatedIds(sim).some(id => id === 'on_false' || id === 'on_true'), false);
  }
  const labeled = importShopifyFlow({
    name: 'Known Labels',
    steps: [
      trigger('orders/create'),
      { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.email', operator: 'equal_to', value: 'vip@example.com' }] },
      action('on_false', 'send_slack_message', { channel: 'ops', message: 'not vip' }),
      action('on_true', 'send_slack_message', { channel: 'ops', message: 'vip' }),
    ],
    edges: [
      { from: 'start', to: 'check' },
      { from: 'check', to: 'on_false', label: 'else' },
      { from: 'check', to: 'on_true', label: 'then' },
    ],
  });
  assert.equal(labeled.ok, true, JSON.stringify(labeled.report.validation.findings));
  assert.deepEqual(
    labeled.definition.edges.filter(e => e.from === 'check').map(e => [e.port, e.to]).sort(),
    [['false', 'on_false'], ['true', 'on_true']],
  );
});

test('a top-level trigger and an embedded trigger with a different topic are rejected instead of merged', async () => {
  const result = importShopifyFlow({
    name: 'Conflicting Triggers',
    trigger: { topic: 'orders/create' },
    steps: [
      { id: 'start', type: 'TRIGGER', trigger: 'orders/cancelled', next: 'cancel' },
      action('cancel', 'cancel_order', { reason: 'OTHER' }),
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(findingRules(result).includes('SHOPIFY_CONFLICTING_TRIGGERS'));
  assert.equal(result.definition.trigger.type, 'manual');
  assert.equal(result.definition.nodes.some(n => n.id === 'cancel' || n.type === 'connect_tool' || n.type === 'approval'), false);
  const multiple = importShopifyFlow({
    name: 'Two Embedded Triggers',
    steps: [
      { id: 'a', type: 'TRIGGER', trigger: 'orders/create', next: 'note' },
      { id: 'b', type: 'TRIGGER', trigger: 'customers/create', next: 'note' },
      action('note', 'send_slack_message', { channel: 'ops', message: 'x' }),
    ],
  });
  assert.equal(multiple.ok, false);
  assert.ok(findingRules(multiple).includes('SHOPIFY_CONFLICTING_TRIGGERS'));
  assert.equal(multiple.definition.nodes.some(n => n.id === 'note'), false);
  const same = importShopifyFlow({
    name: 'Same Trigger Twice',
    trigger: { topic: 'orders/create' },
    steps: [
      { id: 'start', type: 'TRIGGER', trigger: 'shopify/orders/create', next: 'note' },
      action('note', 'send_slack_message', { channel: 'ops', message: 'x' }),
    ],
  });
  assert.equal(same.ok, true, JSON.stringify(same.report.validation.findings));
  assert.equal(same.definition.trigger.topic, 'orders/create');
  assert.deepEqual(same.definition.edges, [{ from: 'start', port: 'out', to: 'note' }]);
  await assertSuccessParity(same);
});

test('condition groups with an unsupported type fail closed instead of defaulting to AND', async () => {
  for (const type of ['XOR', 'NAND']) {
    const result = importShopifyFlow({
      name: 'Xor Group',
      steps: [
        trigger('orders/create'),
        {
          id: 'check',
          type: 'CONDITION',
          conditions: {
            type,
            conditions: [
              { field: 'order.email', operator: 'equal_to', value: 'a@example.com' },
              { field: 'order.name', operator: 'equal_to', value: '#1001' },
            ],
          },
        },
        action('yes', 'send_slack_message', { channel: 'ops', message: 'x' }),
      ],
      edges: [
        { from: 'start', to: 'check' },
        { from: 'check', to: 'yes', label: 'true' },
      ],
    });
    assert.equal(result.ok, false, type);
    assert.ok(findingRules(result).includes('SHOPIFY_CONDITION_GROUP_UNSUPPORTED'), type);
    assert.equal(node(result, 'check').type, 'noop');
    assert.equal(result.definition.nodes.some(n => n.id === 'yes'), false);
    const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { payload: { email: 'a@example.com', name: '#1001' } } });
    assert.equal(simulatedIds(sim).includes('yes'), false);
  }
  const withCombinator = importShopifyFlow({
    name: 'Xor With Step Combinator',
    steps: [
      trigger('orders/create'),
      { id: 'check', type: 'CONDITION', combinator: 'AND', conditions: { type: 'XOR', conditions: [{ field: 'order.email', operator: 'equal_to', value: 'a' }] } },
    ],
  });
  assert.ok(findingRules(withCombinator).includes('SHOPIFY_CONDITION_GROUP_UNSUPPORTED'));
  const supported = importShopifyFlow({
    name: 'Or Group',
    steps: [
      trigger('orders/create'),
      { id: 'check', type: 'CONDITION', conditions: { type: 'ANY', conditions: [{ field: 'order.email', operator: 'equal_to', value: 'a' }, { field: 'order.name', operator: 'equal_to', value: 'b' }] } },
      action('yes', 'send_slack_message', { channel: 'ops', message: 'x' }),
    ],
    edges: [
      { from: 'start', to: 'check' },
      { from: 'check', to: 'yes', label: 'true' },
    ],
  });
  assert.equal(supported.ok, true, JSON.stringify(supported.report.validation.findings));
  assert.equal(node(supported, 'check').condition.op, 'or');
});

test('an unsupported condition never runs the HTTP action on its else branch', async () => {
  const result = importShopifyFlow({
    name: 'Unsupported Else',
    steps: [
      trigger('orders/create'),
      { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.email', operator: 'matches_regex', value: '^vip' }] },
      action('vip', 'send_slack_message', { channel: 'ops', message: 'vip' }),
      action('alert', 'send_http_request', { url: 'https://hooks.example.com/alert', method: 'POST', body: { order: '{{order.id}}' } }),
      action('after', 'send_http_request', { url: 'https://hooks.example.com/after', method: 'POST' }),
    ],
    edges: [
      { from: 'start', to: 'check' },
      { from: 'check', to: 'vip', label: 'true' },
      { from: 'check', to: 'alert', label: 'false' },
      { from: 'alert', to: 'after' },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(findingRules(result).includes('SHOPIFY_CONDITION_UNSUPPORTED'));
  assert.equal(node(result, 'check').type, 'noop');
  assert.equal(result.definition.edges.some(e => e.from === 'check'), false);
  assert.equal(result.definition.nodes.some(n => n.type === 'http_request' || n.type === 'connect_tool'), false);
  assert.ok(codes(result).includes('SHOPIFY_BRANCH_PRUNED'));
  assert.deepEqual(validateFlowDefinition(result.definition, { strict: true }).findings.filter(f => f.severity === 'error'), []);
  for (const email of ['vip@example.com', 'someone@example.com']) {
    const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { payload: { id: 1, email } } });
    assert.equal(sim.ok, true, sim.error);
    assert.equal(simulatedIds(sim).some(id => ['vip', 'alert', 'after'].includes(id)), false);
  }
});

test('a step declared in the body of two loops replaces both loops with placeholders', async () => {
  const result = importShopifyFlow({
    name: 'Shared Body',
    steps: [
      trigger('orders/create'),
      { id: 'each_a', type: 'FOR_EACH', list: 'order.lineItems', variable: 'lineItem', steps: ['shared'] },
      { id: 'each_b', type: 'FOR_EACH', list: 'order.lineItems', variable: 'lineItem', steps: ['shared'] },
      action('shared', 'send_slack_message', { channel: 'ops', message: '{{lineItem.title}}' }),
    ],
    edges: [
      { from: 'start', to: 'each_a' },
      { from: 'each_a', to: 'each_b' },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(findingRules(result).includes('SHOPIFY_LOOP_SCOPE_CONFLICT'));
  assert.equal(node(result, 'each_a').type, 'noop');
  assert.equal(node(result, 'each_b').type, 'noop');
  assert.equal(JSON.stringify(result.definition).includes('"shared"'), false);
  assert.equal(result.definition.nodes.some(n => n.type === 'for_each' || n.type === 'connect_tool'), false);
  const inlineAndReference = importShopifyFlow({
    name: 'Inline And Reference',
    steps: [
      trigger('orders/create'),
      { id: 'each_a', type: 'FOR_EACH', list: 'order.lineItems', variable: 'lineItem', steps: [action('shared', 'send_slack_message', { channel: 'ops', message: 'x' })] },
      { id: 'each_b', type: 'FOR_EACH', list: 'order.lineItems', variable: 'lineItem', steps: ['shared'] },
    ],
    edges: [
      { from: 'start', to: 'each_a' },
      { from: 'each_a', to: 'each_b' },
    ],
  });
  assert.equal(inlineAndReference.ok, false);
  assert.ok(findingRules(inlineAndReference).includes('SHOPIFY_LOOP_SCOPE_CONFLICT'));
  assert.equal(node(inlineAndReference, 'each_a').type, 'noop');
  assert.equal(node(inlineAndReference, 'each_b').type, 'noop');
});

test('waits longer than 365 days are rejected and disconnected instead of shortened', async () => {
  for (const props of [{ duration: 'P400D' }, { duration: 400, unit: 'days' }, { duration: '53 weeks' }]) {
    const result = importShopifyFlow(chain(trigger(), { id: 'pause', type: 'WAIT', ...props }, action('tagit', 'add_order_tags', { tags: 'x' })));
    assert.equal(result.ok, false, JSON.stringify(props));
    assert.ok(findingRules(result).includes('SHOPIFY_DURATION_EXCEEDS_MAX'), JSON.stringify(props));
    assert.equal(node(result, 'pause').type, 'noop');
    assert.equal(result.definition.nodes.some(n => n.type === 'wait' || n.id === 'tagit'), false);
    assert.equal(result.definition.edges.some(e => e.from === 'pause'), false);
    assert.equal(JSON.stringify(result.definition).includes('31536000'), false);
  }
  const maxWait = importShopifyFlow(chain(trigger(), { id: 'pause', type: 'WAIT', duration: 'P365D' }));
  assert.equal(maxWait.ok, true, JSON.stringify(maxWait.report.validation.findings));
  assert.equal(node(maxWait, 'pause').durationSec, 31_536_000);
  await assertSuccessParity(maxWait);
});

test('form encoded credentials mixed with liquid fail closed and never leave the literal secret in the definition', async () => {
  for (const body of ['password=sample-{{order.id}}', 'order={{order.id}}&client_secret={{order.id}}-tail', 'api_key=pre{{order.id}}post']) {
    const result = importShopifyFlow(
      chain(trigger('orders/create'), action('call', 'send_http_request', { method: 'POST', url: 'https://api.example.com/x', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body })),
    );
    assert.equal(result.ok, false, body);
    assert.ok(result.report.validation.findings.some(f => f.rule === 'SHOPIFY_SECRET_IN_FORM_BODY'), body);
    assert.equal(node(result, 'call').type, 'noop', body);
    const serialized = JSON.stringify(result.definition);
    for (const fragment of ['sample-', '-tail', 'pre{{', 'post']) assert.equal(serialized.includes(fragment), false, `${body} leaked ${fragment}`);
  }
});

test('an explicit order id that cannot be preserved never falls back to the triggering order', async () => {
  const unpreserved = [{ $expr: 'trigger.payload.id' }, '{{ order.id | upcase }}'];
  for (const orderId of unpreserved) {
    const result = importShopifyFlow({
      name: 'Imported Flow',
      steps: [trigger('orders/create'), action('tagit', 'add_order_tags', { orderId, tags: 'vip' }), action('after', 'add_order_tags', { tags: 'next' })],
      edges: [{ from: 'start', to: 'tagit' }, { from: 'tagit', to: 'after' }],
    });
    assert.equal(result.ok, false);
    assert.ok(result.report.validation.findings.some(f => f.rule === 'SHOPIFY_RESOURCE_ID_UNPRESERVED'), JSON.stringify(orderId));
    assert.equal(node(result, 'tagit').type, 'noop');
    assert.equal(node(result, 'after'), undefined);
    assert.equal(JSON.stringify(result.definition).includes('trigger.payload.id'), false);
    await assertErrorParity(result);
  }
  const omitted = importShopifyFlow(chain(trigger('orders/create'), action('tagit', 'add_order_tags', { tags: 'vip' })));
  assert.equal(omitted.ok, true, JSON.stringify(omitted.report.validation.findings));
  assert.equal(node(omitted, 'tagit').type, 'connect_tool');
});

test('explicit order id on refund and fulfillment triggers resolves to the top level order_id', async () => {
  for (const [topic, payload] of [
    ['refunds/create', { id: 99, order_id: 321 }],
    ['fulfillments/create', { id: 99, order_id: 321 }],
  ]) {
    const result = importShopifyFlow(chain(trigger(topic), action('tagit', 'add_order_tags', { orderId: '{{order.id}}', tags: 'vip' })));
    assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
    const orderArg = node(result, 'tagit').args.order_id;
    assert.deepEqual(orderArg, { $expr: 'str(trigger.payload.order_id)' });
    assert.equal(evaluateKernelExpr(orderArg.$expr, { trigger: { payload } }), '321');
    const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { provider: 'shopify', eventType: topic, deliveryId: 'd1', verified: true, payload } });
    assert.equal(sim.ok, true, sim.error);
  }
});

test('list emptiness conditions treat empty arrays as empty in both TS and WASM evaluators', async () => {
  const build = operator =>
    importShopifyFlow({
      name: 'Cond',
      steps: [
        trigger(),
        { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.lineItems', operator }] },
        action('yes', 'add_order_tags', { tags: 'y' }),
        action('no', 'add_order_tags', { tags: 'n' }),
      ],
      edges: [{ from: 'start', to: 'check' }, { from: 'check', to: 'yes', label: 'true' }, { from: 'check', to: 'no', label: 'false' }],
    });
  const cases = [
    [[], true],
    [[{ id: 1 }], false],
    [undefined, true],
  ];
  for (const [items, empty] of cases) {
    const data = { trigger: { payload: items === undefined ? { id: 1 } : { id: 1, line_items: items } } };
    for (const [operator, expected] of [['is_empty', empty], ['is_not_empty', !empty]]) {
      const result = build(operator);
      assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
      await assertSuccessParity(result);
      const { condition } = node(result, 'check');
      assert.equal(evaluateFilter(condition, data), expected, `${operator} ${JSON.stringify(items)}`);
      assert.equal(await wasmEvaluateFilter(condition, data), expected, `wasm ${operator} ${JSON.stringify(items)}`);
    }
  }
  const sim = await simulateFlowDryRun(build('is_empty').definition, {
    strictKernelExpr: true,
    triggerPayload: { provider: 'shopify', eventType: 'orders/create', deliveryId: 'd1', verified: true, payload: { id: 1, line_items: [] } },
  });
  assert.equal(sim.ok, true, sim.error);
  assert.equal(sim.steps.some(step => step.nodeId === 'yes'), true);
  assert.equal(sim.steps.some(step => step.nodeId === 'no'), false);
});

test('id membership lists beyond 64 expanded choices are chunked and still validate and match', async () => {
  const ids = Array.from({ length: 33 }, (_, i) => 1000 + i);
  for (const [operator, expectIn] of [['is_one_of', true], ['is_not_one_of', false]]) {
    const result = importShopifyFlow({
      name: 'Big',
      steps: [
        trigger(),
        { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.id', operator, value: ids }] },
        action('yes', 'add_order_tags', { tags: 'y' }),
        action('no', 'add_order_tags', { tags: 'n' }),
      ],
      edges: [{ from: 'start', to: 'check' }, { from: 'check', to: 'yes', label: 'true' }, { from: 'check', to: 'no', label: 'false' }],
    });
    assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
    await assertSuccessParity(result);
    const { condition } = node(result, 'check');
    assert.equal(condition.op, expectIn ? 'or' : 'and');
    for (const child of condition.children) assert.ok(child.values.length <= 64);
    assert.equal(condition.children.flatMap(child => child.values).length, 66);
    for (const [id, listed] of [[1032, true], ['1032', true], [5, false]]) {
      const data = { trigger: { payload: { id } } };
      assert.equal(evaluateFilter(condition, data), expectIn ? listed : !listed);
      assert.equal(await wasmEvaluateFilter(condition, data), expectIn ? listed : !listed);
    }
  }
});

test('generated secret ref keys stay distinct per header even when the slug and node id are truncated', async () => {
  const nodeId = 'n'.repeat(50);
  const result = importShopifyFlow({
    name: 'A very long workflow name that keeps going well past any reasonable slug length limit',
    steps: [
      trigger('orders/create'),
      action(nodeId, 'send_http_request', {
        method: 'POST',
        url: 'https://api.example.com/x',
        headers: { 'X-Api-Key-One': 'plain-one', 'X-Api-Key-Two': 'plain-two' },
        body: 'ok',
      }),
    ],
  });
  const http = result.definition.nodes.find(n => n.type === 'http_request');
  const one = http.headers['X-Api-Key-One'].$secretRef;
  const two = http.headers['X-Api-Key-Two'].$secretRef;
  assert.notEqual(one, two);
  for (const ref of [one, two]) {
    assert.ok(ref.length <= 161, ref);
    assert.match(ref, /_[0-9a-f]{8}$/);
  }
  const again = importShopifyFlow({
    name: 'A very long workflow name that keeps going well past any reasonable slug length limit',
    steps: [trigger('orders/create'), action(nodeId, 'send_http_request', { method: 'POST', url: 'https://api.example.com/x', headers: { 'X-Api-Key-One': 'plain-one' }, body: 'ok' })],
  });
  assert.equal(again.definition.nodes.find(n => n.type === 'http_request').headers['X-Api-Key-One'].$secretRef, one);
  assert.equal(JSON.stringify(result.definition).includes('plain-one'), false);
  await assertSuccessParity(result);
});

test('mixed explicit and implicit sequencing never drops a condition and its branches with ok true', async () => {
  const result = importShopifyFlow({
    name: 'Mixed',
    steps: [
      trigger('orders/create'),
      { id: 'pause', type: 'WAIT', duration: 5, unit: 'minutes' },
      { id: 'check', type: 'CONDITION', conditions: cond('order.email', 'a@b.c') },
      action('yes', 'add_order_tags', { tags: 'y' }),
      action('no', 'add_order_tags', { tags: 'n' }),
    ],
    edges: [
      { from: 'start', to: 'pause' },
      { from: 'check', to: 'yes', port: 'true' },
      { from: 'check', to: 'no', port: 'false' },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('SHOPIFY_DISCONNECTED_STEP'));
  assert.equal(node(result, 'yes'), undefined);
  assert.equal(node(result, 'no'), undefined);
});

test('a condition followed by a sibling step in a then list fails closed instead of binding it to the false port', async () => {
  const result = importShopifyFlow({
    name: 'Nested Continuation',
    steps: [
      trigger('orders/create'),
      {
        id: 'outer',
        type: 'CONDITION',
        conditions: cond('order.email', 'a@b.c'),
        then: [
          { id: 'inner', type: 'CONDITION', conditions: cond('order.note', 'x'), then: 'deep' },
          action('followup', 'add_order_tags', { tags: 'f' }),
        ],
      },
      action('deep', 'add_order_tags', { tags: 'd' }),
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('SHOPIFY_AMBIGUOUS_CONDITION_CONTINUATION'));
  assert.equal(result.definition.edges.some(e => e.from === 'inner' && e.port === 'false'), false);
  assert.equal(node(result, 'inner').type, 'noop');
  assert.equal(node(result, 'followup'), undefined);
});

test('order cancellation with Liquid or invalid reason, restock and notifyCustomer fails closed', async () => {
  const cases = [
    { reason: '{{order.note}}' },
    { reason: 'BORED' },
    { restock: '{{order.restock}}' },
    { notifyCustomer: '{{order.notify}}' },
    { notifyCustomer: 'yes' },
  ];
  for (const props of cases) {
    const result = importShopifyFlow(chain(trigger('orders/paid'), action('cancel', 'cancel_order', props), action('after', 'add_order_tags', { tags: 'x' })));
    assert.equal(result.ok, false, JSON.stringify(props));
    assert.ok(codes(result).includes('SHOPIFY_CANCEL_ARG_UNSUPPORTED'), JSON.stringify(props));
    assert.equal(node(result, 'cancel').type, 'noop');
    assert.equal(node(result, 'cancel_approval'), undefined);
    assert.equal(node(result, 'after'), undefined);
  }
  const omitted = importShopifyFlow(chain(trigger('orders/paid'), action('cancel', 'cancel_order', {})));
  assert.equal(codes(omitted).includes('SHOPIFY_CANCEL_ARG_UNSUPPORTED'), false);
  assert.equal(node(omitted, 'cancel_approval').governedArgs.reason, 'OTHER');
  const explicit = importShopifyFlow(chain(trigger('orders/paid'), action('cancel', 'cancel_order', { reason: 'fraud', restock: true, notifyCustomer: false })));
  assert.equal(codes(explicit).includes('SHOPIFY_CANCEL_ARG_UNSUPPORTED'), false);
  assert.equal(node(explicit, 'cancel_approval').governedArgs.reason, 'FRAUD');
});

test('self-referential and mutually circular loop ownership fails closed', async () => {
  const http = id => action(id, 'send_http_request', { url: 'https://api.example.com/hook', method: 'POST' });
  const selfLoop = importShopifyFlow({
    name: 'Self Loop',
    steps: [trigger('orders/create'), { id: 'loopa', type: 'FOR_EACH', list: '{{order.lineItems}}', steps: ['loopa'] }, http('notify')],
    edges: [
      { from: 'start', to: 'loopa' },
      { from: 'loopa', to: 'notify' },
    ],
  });
  assert.equal(selfLoop.ok, false);
  assert.ok(codes(selfLoop).includes('SHOPIFY_LOOP_OWNERSHIP_CYCLE'));
  assert.equal(node(selfLoop, 'loopa').type, 'noop');
  assert.equal(selfLoop.definition.edges.some(e => e.from === 'trigger' && e.to === 'notify'), false);
  assert.equal(node(selfLoop, 'notify'), undefined);
  const mutual = importShopifyFlow({
    name: 'Mutual Loop',
    steps: [
      trigger('orders/create'),
      { id: 'loopa', type: 'FOR_EACH', list: '{{order.lineItems}}', steps: ['loopb'] },
      { id: 'loopb', type: 'FOR_EACH', list: '{{order.lineItems}}', steps: ['loopa'] },
      http('notify'),
    ],
    edges: [
      { from: 'start', to: 'loopa' },
      { from: 'loopa', to: 'notify' },
    ],
  });
  assert.equal(mutual.ok, false);
  assert.ok(codes(mutual).includes('SHOPIFY_LOOP_OWNERSHIP_CYCLE'));
  assert.equal(node(mutual, 'loopa')?.type, 'noop');
  assert.equal(node(mutual, 'notify'), undefined);
  assert.equal(mutual.definition.edges.some(e => e.from === 'start' && e.to === 'notify'), false);
});

test('a standalone trigger with a cyclic action graph and no trigger edge fails closed', async () => {
  const result = importShopifyFlow({
    name: 'Orphan Cycle',
    steps: [trigger(), action('a', 'add_order_tags', { tags: 'a' }), action('b', 'add_order_tags', { tags: 'b' })],
    edges: [
      { from: 'a', to: 'b' },
      { from: 'b', to: 'a' },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(result.report.validation.findings.some(f => f.rule === 'SHOPIFY_UNREACHABLE_CYCLE' && f.severity === 'error'));
  assert.equal(node(result, 'a'), undefined);
  assert.equal(node(result, 'b'), undefined);
});

test('draft order creation maps supported top25 fields cleanly and fails closed on unsupported fields', async () => {
  const supplied = [
    [{ email: 'a@example.com', lineItems: [{ variantId: 'v1', quantity: 2 }] }, 'line_items', [{ variant_id: 'v1', quantity: 2 }]],
    [{ email: 'a@example.com', line_items: [{ title: 'x', quantity: 1 }] }, 'line_items', [{ title: 'x', quantity: 1 }]],
    [
      { email: 'a@example.com', customer: { id: '{{ customer.id }}' } },
      'customer_id',
      { $expr: 'coalesce(trigger.payload.customer.admin_graphql_api_id, str(trigger.payload.customer.id))' },
    ],
    [{ email: 'a@example.com', customerId: '12345' }, 'customer_id', '12345'],
    [{ email: 'a@example.com', shippingAddress: { city: 'Austin', countryCode: 'US' } }, 'shipping_address', { city: 'Austin', country_code: 'US' }],
    [{ email: 'a@example.com', appliedDiscount: { value: 10, valueType: 'PERCENTAGE' } }, 'applied_discount', { value: 10, value_type: 'PERCENTAGE' }],
    [{ email: 'a@example.com', customAttributes: [{ key: 'k', value: 'v' }] }, 'custom_attributes', [{ key: 'k', value: 'v' }]],
  ];
  for (const [props, expectedKey, expectedVal] of supplied) {
    const result = importShopifyFlow(chain(trigger(), action('draft', 'create_draft_order', props), action('after', 'add_order_tags', { tags: 'x' })));
    assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
    assert.equal(node(result, 'draft').type, 'connect_tool');
    assert.deepEqual(node(result, 'draft').args[expectedKey], expectedVal, JSON.stringify(props));
    assert.equal(node(result, 'draft').args.customer, undefined);
    await assertSuccessParity(result);
  }
  const unsupported = [
    { email: 'a@example.com', quantities: [2] },
    { email: 'a@example.com', billingAddress: { city: 'Austin' } },
    { email: 'a@example.com', customer: { id: '123', firstName: 'Ada' } },
  ];
  for (const props of unsupported) {
    const result = importShopifyFlow(chain(trigger(), action('draft', 'create_draft_order', props), action('after', 'add_order_tags', { tags: 'x' })));
    assert.equal(result.ok, false, JSON.stringify(props));
    assert.ok(result.report.validation.findings.some(f => f.rule === 'SHOPIFY_DRAFT_ORDER_FIELDS_UNSUPPORTED' && f.severity === 'error'), JSON.stringify(props));
    assert.equal(node(result, 'draft').type, 'noop');
    assert.equal(node(result, 'after'), undefined);
    assert.deepEqual(result.definition.edges.filter(e => e.from === 'draft'), []);
  }
  const plain = importShopifyFlow(chain(trigger(), action('draft', 'create_draft_order', { email: '{{order.email}}', note: 'n', tags: 'a' })));
  assert.equal(plain.ok, true, JSON.stringify(plain.report.validation.findings));
  assert.equal(node(plain, 'draft').type, 'connect_tool');
});

test('money membership lists beyond 64 values are chunked and validate against the TS and WASM validators', async () => {
  const values = Array.from({ length: 65 }, (_, index) => index * 10 + 5);
  for (const [operator, expectIn] of [['is_one_of', true], ['is_not_one_of', false]]) {
    const result = importShopifyFlow({
      name: 'Big Money',
      steps: [
        trigger(),
        { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.totalPrice', operator, value: values }] },
        action('yes', 'add_order_tags', { tags: 'y' }),
        action('no', 'add_order_tags', { tags: 'n' }),
      ],
      edges: [{ from: 'start', to: 'check' }, { from: 'check', to: 'yes', label: 'true' }, { from: 'check', to: 'no', label: 'false' }],
    });
    assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
    await assertSuccessParity(result);
    const core = node(result, 'check').condition.children[1];
    assert.equal(core.op, expectIn ? 'or' : 'and');
    for (const child of core.children) assert.ok(child.values.length <= 64);
    assert.equal(core.children.flatMap(child => child.values).length, 65);
    const parse = node(result, 'check_parse');
    const mod = await import(`data:text/javascript,${encodeURIComponent(parse.code)}`);
    for (const [raw, listed] of [['645.00', true], ['5.00', true], ['6.00', false]]) {
      const parsed = mod.default({ m0: raw });
      const data = { steps: { check_parse: { output: parsed } } };
      const condition = node(result, 'check').condition;
      assert.equal(evaluateFilter(condition, data), expectIn ? listed : !listed);
      assert.equal(await wasmEvaluateFilter(condition, data), expectIn ? listed : !listed);
    }
  }
});

test('a top-level target id survives nested properties on a governed cancellation', async () => {
  const step = { id: 'cancel', type: 'ACTION', action: 'cancel_order', orderId: '777', properties: { reason: 'CUSTOMER' } };
  const result = importShopifyFlow(chain(trigger('orders/paid'), step));
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const serialized = JSON.stringify([node(result, 'cancel_approval'), node(result, 'cancel')]);
  assert.equal(serialized.includes('trigger.payload.id'), false);
  assert.ok(serialized.includes('777'));
  assert.equal(node(result, 'cancel').args.reason, 'CUSTOMER');
  assert.equal(JSON.stringify(node(result, 'cancel_approval')).includes('777'), true);
  const override = importShopifyFlow(chain(trigger('orders/paid'), { ...step, properties: { reason: 'CUSTOMER', orderId: '888'} }));
  assert.equal(override.ok, false);
  assert.ok(codes(override).includes('SHOPIFY_ACTION_PARAMS_AMBIGUOUS'));
  assert.equal(node(override, 'cancel').type, 'noop');
  await assertSuccessParity(result);
});

test('a gid of another resource type never matches a bare numeric id', async () => {
  const result = importShopifyFlow({
    name: 'Gid',
    steps: [
      trigger('orders/create'),
      { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.id', operator: 'equal_to', value: 'gid://shopify/Customer/123' }] },
      action('yes', 'add_order_tags', { tags: 'a' }),
      action('no', 'add_order_tags', { tags: 'b' }),
    ],
    edges: [{ from: 'start', to: 'check' }, { from: 'check', to: 'yes', label: 'true' }, { from: 'check', to: 'no', label: 'false' }],
  });
  const condition = node(result, 'check').condition;
  assert.equal(await wasmEvaluateFilter(condition, { trigger: { payload: { id: 123 } } }), false);
  assert.equal(await wasmEvaluateFilter(condition, { trigger: { payload: { id: 'gid://shopify/Customer/123' } } }), true);
  const sameType = importShopifyFlow({
    name: 'Gid',
    steps: [trigger('orders/create'), { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.id', operator: 'equal_to', value: 'gid://shopify/Order/123' }] }, action('yes', 'add_order_tags', { tags: 'a' })],
    edges: [{ from: 'start', to: 'check' }, { from: 'check', to: 'yes', label: 'true' }],
  });
  assert.equal(await wasmEvaluateFilter(node(sameType, 'check').condition, { trigger: { payload: { id: 123 } } }), true);
});

test('a money membership list with a non-numeric entry fails closed', async () => {
  for (const operator of ['not_in', 'in']) {
    const result = importShopifyFlow({
      name: 'Money',
      steps: [trigger('orders/create'), { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.total_price', operator, value: ['100', 'invalid'] }] }, action('yes', 'add_order_tags', { tags: 'a' })],
      edges: [{ from: 'start', to: 'check' }, { from: 'check', to: 'yes', label: 'true' }],
    });
    assert.equal(result.ok, false, operator);
    assert.ok(codes(result).includes('SHOPIFY_MONEY_VALUE_INVALID'), operator);
    assert.equal(node(result, 'check').type, 'noop', operator);
  }
});

test('the fulfillment status presence parser accepts a full 1 MiB webhook payload', async () => {
  const result = importShopifyFlow({
    name: 'Presence',
    steps: [
      trigger('orders/create'),
      { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.fulfillment_status', operator: 'equal_to', value: 'UNFULFILLED' }] },
      action('yes', 'add_order_tags', { tags: 'y' }),
    ],
    edges: [{ from: 'start', to: 'check' }, { from: 'check', to: 'yes', label: 'true' }],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const parse = node(result, 'check_presence_0');
  assert.equal(parse.type, 'code');
  assert.equal(parse.limits.maxInputBytes, 1048576);
  assert.deepEqual(parse.input, { $expr: 'trigger.payload' });
  const filler = 'x'.repeat(1048575 - JSON.stringify({ fulfillment_status: null, pad: '' }).length);
  const payload = { fulfillment_status: null, pad: filler };
  assert.equal(Buffer.byteLength(JSON.stringify(payload)), 1048575);
  const mod = await import(`data:text/javascript,${encodeURIComponent(parse.code)}`);
  assert.equal(mod.default(payload).present, true);
  assert.ok(Buffer.byteLength(JSON.stringify(evaluateParseInput(parse.input, { trigger: { payload } }))) <= 1048576);
  await assertSuccessParity(result);
});

test('a mutable trigger field read after a wait fails closed while immutable reads and refreshed paths stay clean', async () => {
  const build = (field, value) => importShopifyFlow({
    name: 'Stale',
    steps: [
      trigger('orders/create'),
      { id: 'pause', type: 'WAIT', duration: 48, unit: 'hours' },
      { id: 'check', type: 'CONDITION', conditions: [{ field, operator: 'equal_to', value }] },
      action('alert', 'send_slack_message', { channel: 'ops', message: 'late' }),
    ],
    edges: [{ from: 'start', to: 'pause' }, { from: 'pause', to: 'check' }, { from: 'check', to: 'alert', label: 'true' }],
  });
  const stale = build('order.displayFulfillmentStatus', 'UNFULFILLED');
  assert.equal(stale.ok, false);
  assert.ok(codes(stale).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'));
  assert.equal(node(stale, 'check').type, 'noop');
  assert.equal(stale.definition.nodes.some(n => n.id === 'alert'), false);
  assert.equal(stale.definition.edges.some(e => e.from === 'check'), false);
  const immutable = build('order.id', '123');
  assert.equal(immutable.ok, true, JSON.stringify(immutable.report.validation.findings));
  assert.equal(codes(immutable).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'), false);
  const beforeWait = importShopifyFlow({
    name: 'Fresh',
    steps: [
      trigger('orders/create'),
      { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.displayFulfillmentStatus', operator: 'equal_to', value: 'UNFULFILLED' }] },
      { id: 'pause', type: 'WAIT', duration: 48, unit: 'hours' },
      action('alert', 'send_slack_message', { channel: 'ops', message: 'late' }),
    ],
    edges: [{ from: 'start', to: 'check' }, { from: 'check', to: 'pause', label: 'true' }, { from: 'pause', to: 'alert' }],
  });
  assert.equal(beforeWait.ok, true, JSON.stringify(beforeWait.report.validation.findings));
});

test('top-level action properties merge with nested properties instead of being dropped', async () => {
  const cancel = importShopifyFlow(chain(trigger('orders/paid'), { id: 'cancel', type: 'ACTION', action: 'cancel_order', order: '777', restock: true, properties: { reason: 'CUSTOMER' } }));
  assert.equal(cancel.ok, true, JSON.stringify(cancel.report.validation.findings));
  const approval = node(cancel, 'cancel_approval');
  const tool = node(cancel, 'cancel');
  assert.equal(tool.args.restock, true);
  assert.equal(tool.args.reason, 'CUSTOMER');
  assert.equal(String(tool.args.order_id ?? tool.args.orderId), '777');
  assert.equal(JSON.stringify(approval).includes('777'), true);
  await assertSuccessParity(cancel);
  const draft = importShopifyFlow(chain(trigger(), { id: 'draft', type: 'ACTION', action: 'create_draft_order', lineItems: [{ variantId: 'v1', quantity: 1 }], properties: { email: 'a@b.com' } }));
  assert.equal(draft.ok, true, JSON.stringify(draft.report.validation.findings));
  assert.equal(node(draft, 'draft').args.email, 'a@b.com');
  assert.deepEqual(node(draft, 'draft').args.line_items, [{ variant_id: 'v1', quantity: 1 }]);
  await assertSuccessParity(draft);
});

test('an invalid scalar money operand is rejected instead of falling through to string comparison', async () => {
  for (const operator of ['not_equal_to', 'equal_to', 'greater_than']) {
    const result = importShopifyFlow({
      name: 'Money',
      steps: [trigger('orders/create'), { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.totalPrice', operator, value: 'invalid' }] }, action('yes', 'add_order_tags', { tags: 'a' })],
      edges: [{ from: 'start', to: 'check' }, { from: 'check', to: 'yes', label: 'true' }],
    });
    assert.equal(result.ok, false, operator);
    assert.ok(codes(result).includes('SHOPIFY_MONEY_VALUE_INVALID'), operator);
    assert.equal(node(result, 'check').type, 'noop', operator);
  }
});

test('loop item ids are checked against the iterated resource GID type', async () => {
  const result = importShopifyFlow({
    name: 'Loop Gid',
    steps: [
      trigger('orders/create'),
      {
        id: 'each',
        type: 'FOR_EACH',
        list: '{{order.lineItems}}',
        variable: 'lineItem',
        steps: [{ id: 'check', type: 'CONDITION', conditions: [{ field: 'lineItem.id', operator: 'equal_to', value: 'gid://shopify/Customer/123' }] }, action('yes', 'add_order_tags', { tags: 'a' })],
        edges: [{ from: 'check', to: 'yes', label: 'true' }],
      },
    ],
    edges: [{ from: 'start', to: 'each' }],
  });
  const check = node(result, 'check') ?? result.definition.nodes.flatMap(n => n.body?.nodes ?? []).find(n => n.id === 'check');
  assert.ok(check, JSON.stringify(result.report.validation.findings));
  assert.equal(await wasmEvaluateFilter(check.condition, { loop: { item: { id: 123 } } }), false);
});

test('a wait inside a for_each body marks the loop continuation as post-wait', async () => {
  const result = importShopifyFlow({
    name: 'Loop Wait',
    steps: [
      trigger('orders/create'),
      { id: 'each', type: 'FOR_EACH', list: '{{order.lineItems}}', variable: 'lineItem', steps: [{ id: 'pause', type: 'WAIT', duration: 1, unit: 'hours' }] },
      { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.financialStatus', operator: 'equal_to', value: 'PAID' }] },
      action('alert', 'send_slack_message', { channel: 'ops', message: 'late' }),
    ],
    edges: [{ from: 'start', to: 'each' }, { from: 'each', to: 'check' }, { from: 'check', to: 'alert', label: 'true' }],
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'));
});

test('duplicate same-topic triggers are consolidated before implicit sequencing', async () => {
  const result = importShopifyFlow(chain(
    { id: 't1', type: 'TRIGGER', trigger: 'orders/create' },
    { id: 't2', type: 'TRIGGER', trigger: 'orders/create' },
    action('hook', 'send_http_request', { url: 'https://example.com/hook', method: 'POST', body: '{}' }),
  ));
  const hook = result.definition.nodes.find(n => n.id === 'hook');
  assert.ok(hook, JSON.stringify(result.report.validation.findings));
  assert.ok(result.definition.edges.some(e => e.from === 't1' && e.to === 'hook'), JSON.stringify(result.definition.edges));
});

test('action parameters are read from args and merged across containers while conflicts are rejected', async () => {
  const cancel = importShopifyFlow(chain(trigger('orders/paid'), { id: 'cancel', type: 'ACTION', action: 'cancel_order', args: { orderId: '777', reason: 'FRAUD', restock: true } }));
  assert.equal(cancel.ok, true, JSON.stringify(cancel.report.validation.findings));
  const tool = node(cancel, 'cancel');
  assert.equal(tool.args.reason, 'FRAUD');
  assert.equal(tool.args.restock, true);
  assert.equal(String(tool.args.order_id ?? tool.args.orderId), '777');
  assert.equal(JSON.stringify(node(cancel, 'cancel_approval')).includes('777'), true);
  await assertSuccessParity(cancel);

  const ambiguous = importShopifyFlow(chain(trigger('orders/paid'), { id: 'cancel', type: 'ACTION', action: 'cancel_order', properties: { orderId: '777', reason: 'FRAUD' }, args: { orderId: '888', reason: 'FRAUD' } }));
  assert.equal(ambiguous.ok, false);
  assert.ok(codes(ambiguous).includes('SHOPIFY_ACTION_PARAMS_AMBIGUOUS'));
});

test('an http action keeps its top-level body next to nested properties', async () => {
  const result = importShopifyFlow(chain(trigger('orders/paid'), { id: 'hook', type: 'ACTION', action: 'send_http_request', properties: { url: 'https://hooks.example.com/in', method: 'POST' }, body: { hello: 'world' } }));
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  assert.deepEqual(node(result, 'hook').body, { hello: 'world' });
});

test('a whole-object read after a wait fails closed as a stale snapshot', async () => {
  const result = importShopifyFlow({
    name: 'Whole Object',
    steps: [
      trigger('orders/create'),
      { id: 'pause', type: 'WAIT', duration: 24, unit: 'hours' },
      { id: 'hook', type: 'ACTION', action: 'send_http_request', properties: { url: 'https://hooks.example.com/in', method: 'POST', body: '{{order}}' } },
    ],
    edges: [{ from: 'start', to: 'pause' }, { from: 'pause', to: 'hook' }],
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'));
});

test('nested loops fail closed when an inner step reads an outer loop variable', async () => {
  const build = body => importShopifyFlow({
    name: 'Nested',
    steps: [
      trigger(),
      {
        id: 'outer',
        type: 'FOR_EACH',
        list: 'order.lineItems',
        variable: 'line',
        steps: [{ id: 'inner', type: 'FOR_EACH', list: '{{line.properties}}', variable: 'prop', steps: [body] }],
      },
      action('after', 'add_order_tags', { tags: 'done' }),
    ],
    edges: [{ from: 'start', to: 'outer' }, { from: 'outer', to: 'after' }],
  });
  const bad = build(action('write', 'send_http_request', { url: 'https://hooks.example.com/items', method: 'PUT', body: '{"sku":"{{line.sku}}"}' }));
  assert.equal(bad.ok, false);
  assert.ok(codes(bad).includes('SHOPIFY_OUTER_LOOP_VAR_UNSUPPORTED'));
  assert.ok(bad.report.validation.findings.some(f => f.rule === 'SHOPIFY_OUTER_LOOP_VAR_UNSUPPORTED' && f.severity === 'error'));
  assert.equal(JSON.stringify(bad.definition).includes('trigger.payload.line.sku'), false);
  const inner = node(bad, 'outer').body.nodes.find(n => n.id === 'inner').body.nodes.find(n => n.id === 'write');
  assert.equal(inner.type, 'noop');
  const good = build(action('write', 'send_http_request', { url: 'https://hooks.example.com/items', method: 'PUT', body: '{"name":"{{prop.name}}"}' }));
  assert.equal(good.ok, true, JSON.stringify(good.report.validation.findings));
  assert.equal(codes(good).includes('SHOPIFY_OUTER_LOOP_VAR_UNSUPPORTED'), false);
});

test('a wait on a mutable resource timestamp after an earlier wait fails closed', async () => {
  const result = importShopifyFlow({
    name: 'Wait Stale',
    steps: [
      trigger('shopify/orders/create'),
      { id: 'first', type: 'WAIT', duration: 1, unit: 'hours' },
      { id: 'second', type: 'WAIT', waitUntil: '{{order.updatedAt}}' },
      action('alert', 'send_slack_message', { channel: 'ops', message: 'late' }),
    ],
    edges: [{ from: 'start', to: 'first' }, { from: 'first', to: 'second' }, { from: 'second', to: 'alert' }],
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'));
  assert.equal(node(result, 'second').type, 'noop');
  assert.equal(result.definition.nodes.some(n => n.id === 'alert'), false);
  assert.equal(result.definition.edges.some(e => e.from === 'second'), false);
});

test('step-level operator and mode combinators select or semantics', async () => {
  for (const key of ['operator', 'mode', 'combinator', 'match', 'logic']) {
    const result = importShopifyFlow({
      name: 'Step Or',
      steps: [
        trigger(),
        {
          id: 'check',
          type: 'CONDITION',
          [key]: 'OR',
          conditions: [
            { field: 'order.currency', operator: 'equal_to', value: 'USD' },
            { field: 'order.name', operator: 'equal_to', value: 'VIP' },
          ],
        },
        action('yes', 'add_order_tags', { tags: 'y' }),
      ],
      edges: [{ from: 'start', to: 'check' }, { from: 'check', to: 'yes', label: 'true' }],
    });
    assert.equal(result.ok, true, `${key} ${JSON.stringify(result.report.validation.findings)}`);
    const condition = node(result, 'check').condition;
    assert.equal(condition.op, 'or', key);
    for (const [payload, expected] of [[{ currency: 'USD', name: 'x' }, true], [{ currency: 'EUR', name: 'VIP' }, true], [{ currency: 'EUR', name: 'x' }, false]]) {
      assert.equal(evaluateFilter(condition, { trigger: { payload } }), expected, `${key} ${JSON.stringify(payload)}`);
    }
    await assertSuccessParity(result);
  }
});

test('conflicting resource id aliases across containers and top-level fields fail closed with no approval or write nodes', async () => {
  const cases = [
    { properties: { orderId: '777' }, args: { order_id: '888' } },
    { orderId: '777', properties: { order_id: '888' } },
    { properties: { order: '777', order_id: '888' } },
  ];
  for (const extra of cases) {
    const result = importShopifyFlow({
      name: 'Alias Conflict',
      steps: [trigger('orders/paid'), { id: 'cancel', type: 'ACTION', action: 'cancel_order', ...extra }],
      edges: [{ from: 'start', to: 'cancel' }],
    });
    assert.equal(result.ok, false, JSON.stringify(extra));
    assert.ok(codes(result).includes('SHOPIFY_ACTION_PARAMS_AMBIGUOUS'), JSON.stringify(extra));
    assert.equal(node(result, 'cancel').type, 'noop');
    assert.equal(result.definition.nodes.some(n => n.type === 'approval' || n.type === 'connect_tool' || n.type === 'tool'), false);
  }
  const agree = importShopifyFlow({
    name: 'Alias Agree',
    steps: [trigger('orders/paid'), { id: 'tag', type: 'ACTION', action: 'add_order_tags', properties: { orderId: '777', tags: 'a' }, args: { order_id: 777 } }],
    edges: [{ from: 'start', to: 'tag' }],
  });
  assert.equal(codes(agree).includes('SHOPIFY_ACTION_PARAMS_AMBIGUOUS'), false);
});

test('nested object and non-allowlisted leaf reads after a wait fail closed as stale snapshots', async () => {
  const build = body => importShopifyFlow({
    name: 'Nested Stale',
    steps: [
      trigger('orders/create'),
      { id: 'pause', type: 'WAIT', duration: 24, unit: 'hours' },
      { id: 'hook', type: 'ACTION', action: 'send_http_request', properties: { url: 'https://hooks.example.com/in', method: 'POST', body } },
    ],
    edges: [{ from: 'start', to: 'pause' }, { from: 'pause', to: 'hook' }],
  });
  for (const body of ['{{order.customer}}', '{{order.customer.firstName}}', '{{order.customer.email}}', '{{order.shippingAddress}}']) {
    const result = build(body);
    assert.equal(result.ok, false, body);
    assert.ok(codes(result).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'), body);
  }
  const immutable = build('{{order.id}}');
  assert.equal(codes(immutable).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'), false);
});

test('a fulfillment hold with a dynamic or unknown reason fails closed instead of becoming OTHER', async () => {
  for (const reason of ['{{order.note}}', 'because']) {
    const result = importShopifyFlow({
      name: 'Hold Reason',
      steps: [trigger('orders/create'), action('hold', 'hold_fulfillment_order', { fulfillmentOrderId: 'fo_1', reason }), action('after', 'add_order_tags', { tags: 'x' })],
      edges: [{ from: 'start', to: 'hold' }, { from: 'hold', to: 'after' }],
    });
    assert.equal(result.ok, false, reason);
    assert.ok(codes(result).includes('SHOPIFY_HOLD_REASON_UNSUPPORTED'), reason);
    assert.equal(node(result, 'hold').type, 'noop');
    assert.equal(result.definition.edges.some(e => e.from === 'hold'), false);
  }
  const omitted = importShopifyFlow(chain(trigger('orders/create'), action('hold', 'hold_fulfillment_order', { fulfillmentOrderId: 'fo_1' })));
  assert.equal(codes(omitted).includes('SHOPIFY_HOLD_REASON_UNSUPPORTED'), false);
  assert.equal(JSON.stringify(omitted.definition).includes('"OTHER"'), true);
});

test('an oversized ID membership list is rejected in linear time', async () => {
  const value = Array.from({ length: 200000 }, (_, i) => String(i + 1));
  const started = Date.now();
  const result = importShopifyFlow({
    name: 'Huge List',
    steps: [trigger('orders/create'), { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.id', operator: 'is_one_of', value }] }, action('yes', 'add_order_tags', { tags: 'a' })],
    edges: [{ from: 'start', to: 'check' }, { from: 'check', to: 'yes', label: 'true' }],
  });
  assert.ok(Date.now() - started < 2000);
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('SHOPIFY_FILTER_TOO_LARGE'));
  assert.equal(node(result, 'check').type, 'noop');
});

test('cancellation restockItems resolves identically to restock in the approval and cancel nodes', () => {
  const result = importShopifyFlow(chain(trigger('orders/paid'), action('cancel', 'cancel_order', { reason: 'FRAUD', restockItems: true })));
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  assert.equal(node(result, 'cancel_approval').governedArgs.restock, true);
  assert.equal(node(result, 'cancel_approval').input.restock, true);
  assert.equal(node(result, 'cancel').args.restock, true);
  for (const restockItems of ['{{order.restock}}', 'yes']) {
    const bad = importShopifyFlow(chain(trigger('orders/paid'), action('cancel', 'cancel_order', { restockItems }), action('after', 'add_order_tags', { tags: 'x' })));
    assert.equal(bad.ok, false);
    assert.ok(codes(bad).includes('SHOPIFY_CANCEL_ARG_UNSUPPORTED'));
    assert.equal(node(bad, 'cancel').type, 'noop');
  }
});

test('array-form parameters with duplicate keys fail closed before the map is built', () => {
  const build = parameters => importShopifyFlow({
    name: 'Array Dup',
    steps: [trigger('orders/paid'), { id: 'tag', type: 'ACTION', action: 'add_order_tags', parameters: [...parameters, { name: 'tags', value: 'x' }] }, action('after', 'add_order_tags', { tags: 'y' })],
    edges: [{ from: 'start', to: 'tag' }, { from: 'tag', to: 'after' }],
  });
  const duplicate = build([{ name: 'orderId', value: '777' }, { name: 'orderId', value: '888' }]);
  assert.equal(duplicate.ok, false);
  assert.ok(codes(duplicate).includes('SHOPIFY_PARAMS_DUPLICATE_KEY'));
  assert.equal(node(duplicate, 'tag').type, 'noop');
  assert.equal(node(duplicate, 'after'), undefined);
  const alias = build([{ name: 'orderId', value: '777' }, { name: 'order_id', value: '888' }]);
  assert.equal(alias.ok, false);
  assert.ok(codes(alias).includes('SHOPIFY_ACTION_PARAMS_AMBIGUOUS'));
  const agree = build([{ name: 'orderId', value: '777' }, { name: 'orderId', value: '777' }]);
  assert.equal(agree.ok, false);
  assert.ok(codes(agree).includes('SHOPIFY_PARAMS_DUPLICATE_KEY'));
  assert.equal(codes(agree).includes('SHOPIFY_ACTION_PARAMS_AMBIGUOUS'), false);
});

test('whole loop items and mutable loop-item fields read after a wait fail closed', () => {
  const build = (field, value = 'x') => importShopifyFlow({
    name: 'LoopStale',
    steps: [
      trigger('orders/create'),
      {
        id: 'each',
        type: 'FOR_EACH',
        list: 'order.lineItems',
        variable: 'lineItem',
        steps: [
          { id: 'pause', type: 'WAIT', duration: 2, unit: 'days' },
          action('note', 'send_slack_message', { channel: 'ops', message: `{{${field}}}` }),
        ],
        edges: [{ from: 'pause', to: 'note' }],
      },
    ],
    edges: [{ from: 'start', to: 'each' }],
  });
  for (const field of ['lineItem', 'lineItem.quantity', 'lineItem.fulfillableQuantity', 'lineItem.fulfillmentStatus']) {
    const result = build(field);
    assert.equal(result.ok, false, field);
    assert.ok(codes(result).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'), field);
  }
  const mutableCatalog = build('lineItem.sku');
  assert.equal(mutableCatalog.ok, false);
  assert.ok(codes(mutableCatalog).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'));
  const immutable = build('lineItem.variant_id');
  assert.equal(codes(immutable).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'), false, JSON.stringify(immutable.report.validation.findings));
});

test('an http action with more than 32 headers fails closed instead of truncating', () => {
  const headers = Array.from({ length: 33 }, (_, index) => ({ key: `X-Header-${index}`, value: 'v' }));
  const result = importShopifyFlow(chain(trigger('orders/paid'), action('call', 'send_http_request', { url: 'https://api.example.com/hook', method: 'POST', headers }), action('after', 'add_order_tags', { tags: 'x' })));
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('SHOPIFY_HTTP_HEADERS_TOO_MANY'));
  assert.equal(node(result, 'call').type, 'noop');
  assert.equal(node(result, 'after'), undefined);
  const exact = importShopifyFlow(chain(trigger('orders/paid'), action('call', 'send_http_request', { url: 'https://api.example.com/hook', method: 'POST', headers: headers.slice(0, 32) })));
  assert.equal(codes(exact).includes('SHOPIFY_HTTP_HEADERS_TOO_MANY'), false);
  assert.equal(Object.keys(node(exact, 'call').headers).length, 32);
});

test('a placeholder step inside a post-wait loop does not bypass the stale snapshot check for the loop or its writes', async () => {
  const result = importShopifyFlow({
    name: 'Loop Stale',
    steps: [
      trigger('orders/create'),
      { id: 'pause', type: 'WAIT', duration: 1, unit: 'hours' },
      {
        id: 'each',
        type: 'FOR_EACH',
        list: 'order.lineItems',
        variable: 'line',
        steps: [
          { id: 'post', type: 'ACTION', action: 'send_http_request', properties: { url: 'https://hooks.example.com/line', method: 'POST', body: '{"line":"{{line.sku}}"}' } },
          { id: 'mystery', type: 'ACTION', action: 'unknown_vendor_action', properties: { a: 1 } },
        ],
        edges: [{ from: 'post', to: 'mystery' }],
      },
    ],
    edges: [{ from: 'start', to: 'pause' }, { from: 'pause', to: 'each' }],
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'), JSON.stringify(codes(result)));
  assert.equal(node(result, 'each').type, 'noop');
  assert.equal(JSON.stringify(result.definition).includes('"type":"http_request"'), false);
});

test('a generic id nested in properties conflicting with a top-level resource id fails closed with no approval or write nodes', async () => {
  const result = importShopifyFlow({
    name: 'Generic Id Conflict',
    steps: [trigger('orders/paid'), { id: 'cancel', type: 'ACTION', action: 'cancel_order', orderId: '123', properties: { id: '456' } }],
    edges: [{ from: 'start', to: 'cancel' }],
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('SHOPIFY_ACTION_PARAMS_AMBIGUOUS'));
  assert.equal(node(result, 'cancel').type, 'noop');
  assert.equal(result.definition.nodes.some(n => n.type === 'approval' || n.type === 'connect_tool'), false);
  const agree = importShopifyFlow({
    name: 'Generic Id Agree',
    steps: [trigger('orders/paid'), { id: 'tag', type: 'ACTION', action: 'add_order_tags', orderId: '123', properties: { id: '123', tags: 'a' } }],
    edges: [{ from: 'start', to: 'tag' }],
  });
  assert.equal(codes(agree).includes('SHOPIFY_ACTION_PARAMS_AMBIGUOUS'), false);
});

test('a loop body that reads a mutable field before a wait fails closed because later iterations run after the wait', async () => {
  const result = importShopifyFlow({
    name: 'Loop Wait Stale',
    steps: [
      trigger('orders/create'),
      {
        id: 'each',
        type: 'FOR_EACH',
        list: 'order.lineItems',
        variable: 'line',
        steps: [
          { id: 'check', type: 'CONDITION', condition: { field: 'order.financialStatus', operator: 'equals', value: 'PAID' } },
          action('tag', 'add_order_tags', { tags: 'paid' }),
          { id: 'pause', type: 'WAIT', duration: 1, unit: 'hours' },
        ],
        edges: [{ from: 'check', to: 'tag', branch: 'true' }, { from: 'tag', to: 'pause' }],
      },
    ],
    edges: [{ from: 'start', to: 'each' }],
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'), JSON.stringify(codes(result)));
});

test('a cumulative wait beyond the 360 day idempotency window before an http write fails closed', async () => {
  const build = (days, method = 'POST') => importShopifyFlow({
    name: 'Long Wait',
    steps: [
      trigger('orders/create'),
      { id: 'pause', type: 'WAIT', duration: days, unit: 'days' },
      { id: 'hook', type: 'ACTION', action: 'send_http_request', properties: { url: 'https://hooks.example.com/in', method, body: '{"x":1}' } },
    ],
    edges: [{ from: 'start', to: 'pause' }, { from: 'pause', to: 'hook' }],
  });
  const result = build(365);
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'), JSON.stringify(codes(result)));
  assert.equal(node(result, 'hook').type, 'noop');
  assert.equal(result.definition.nodes.some(n => n.type === 'http_request'), false);
  const split = importShopifyFlow({
    name: 'Two Long Waits',
    steps: [
      trigger('orders/create'),
      { id: 'a', type: 'WAIT', duration: 200, unit: 'days' },
      { id: 'b', type: 'WAIT', duration: 200, unit: 'days' },
      { id: 'hook', type: 'ACTION', action: 'send_http_request', properties: { url: 'https://hooks.example.com/in', method: 'POST', body: '{"x":1}' } },
    ],
    edges: [{ from: 'start', to: 'a' }, { from: 'a', to: 'b' }, { from: 'b', to: 'hook' }],
  });
  assert.equal(split.ok, false);
  assert.ok(codes(split).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'));
  const within = build(300);
  assert.equal(codes(within).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'), false);
});

const ruleOf = result => result.report.validation.findings.map(f => f.rule);
const slackAction = id => action(id, 'send_slack_message', { channel: 'ops', message: 'hi' });
const httpPost = id => action(id, 'send_http_request', { url: 'https://hooks.example.com/in', method: 'POST', body: '{"x":1}' });

test('an inline nested loop that references its enclosing loop fails closed without hanging', () => {
  const started = Date.now();
  const result = importShopifyFlow({
    name: 'Inline Cycle',
    steps: [
      trigger('orders/create'),
      {
        id: 'outer',
        type: 'FOR_EACH',
        list: 'order.lineItems',
        variable: 'lineItem',
        steps: [
          { id: 'inner', type: 'FOR_EACH', list: 'order.lineItems', variable: 'sub', body: ['outer'] },
          { id: 'pause', type: 'WAIT', duration: 1, unit: 'days' },
        ],
      },
      httpPost('notify'),
    ],
    edges: [{ from: 'start', to: 'outer' }, { from: 'outer', to: 'notify' }],
  });
  assert.ok(Date.now() - started < 5000);
  assert.equal(result.ok, false);
  assert.ok(ruleOf(result).includes('SHOPIFY_LOOP_OWNERSHIP_CYCLE'), JSON.stringify(ruleOf(result)));
  assert.equal(node(result, 'outer').type, 'noop');
  assert.equal(result.definition.nodes.some(n => n.type === 'http_request'), false);
  assert.equal(result.definition.edges.some(e => e.from === 'outer'), false);
});

test('a condition that assigns a branch both inline and through an explicit edge fails closed', () => {
  const build = explicitLabel => importShopifyFlow({
    name: 'Branch Conflict',
    steps: [
      trigger('orders/create'),
      { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.id', operator: 'equal_to', value: '1' }], else: 'no' },
      slackAction('yes'),
      slackAction('no'),
    ],
    edges: [{ from: 'start', to: 'check' }, { from: 'check', to: 'yes', label: 'true' }, { from: 'check', to: 'no', label: explicitLabel }],
  });
  const conflict = build('true');
  assert.equal(conflict.ok, false);
  assert.ok(ruleOf(conflict).includes('SHOPIFY_CONDITION_BRANCH_CONFLICT'), JSON.stringify(ruleOf(conflict)));
  assert.equal(node(conflict, 'check').type, 'noop');
  assert.equal(conflict.definition.edges.some(e => e.from === 'check'), false);
  const consistent = build('false');
  assert.equal(ruleOf(consistent).includes('SHOPIFY_CONDITION_BRANCH_CONFLICT'), false);
  assert.equal(node(consistent, 'check').type, 'branch');
});

test('an empty for_each loop blocks the http write after it instead of running it', () => {
  const result = importShopifyFlow({
    name: 'Empty Loop',
    steps: [
      trigger('orders/create'),
      { id: 'each', type: 'FOR_EACH', list: 'order.lineItems', variable: 'lineItem' },
      httpPost('notify'),
    ],
    edges: [{ from: 'start', to: 'each' }, { from: 'each', to: 'notify' }],
  });
  assert.equal(result.ok, false);
  assert.ok(ruleOf(result).includes('SHOPIFY_LOOP_BODY_EMPTY'), JSON.stringify(ruleOf(result)));
  assert.equal(node(result, 'each').type, 'noop');
  assert.equal(result.definition.nodes.filter(n => n.type === 'http_request').length, 0);
  assert.equal(result.definition.edges.some(e => e.from === 'each'), false);
});

test('waits that reach or can multiply past the 360 day idempotency window block later writes', () => {
  const afterWait = (wait, tail = httpPost('hook')) => importShopifyFlow({
    name: 'Window',
    steps: [trigger('orders/create'), wait, tail],
    edges: [{ from: 'start', to: wait.id }, { from: wait.id, to: tail.id }],
  });
  const exact = afterWait({ id: 'pause', type: 'WAIT', duration: 360, unit: 'days' });
  assert.equal(exact.ok, false);
  assert.ok(ruleOf(exact).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'));
  assert.equal(exact.definition.nodes.some(n => n.type === 'http_request'), false);
  const looped = importShopifyFlow({
    name: 'Loop Window',
    steps: [
      trigger('orders/create'),
      { id: 'each', type: 'FOR_EACH', list: 'order.lineItems', variable: 'lineItem', steps: [{ id: 'pause', type: 'WAIT', duration: 200, unit: 'days' }] },
      httpPost('hook'),
    ],
    edges: [{ from: 'start', to: 'each' }, { from: 'each', to: 'hook' }],
  });
  assert.equal(looped.ok, false);
  assert.ok(ruleOf(looped).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'), JSON.stringify(ruleOf(looped)));
  assert.equal(looped.definition.nodes.some(n => n.type === 'http_request'), false);
  const absolute = afterWait({ id: 'pause', type: 'WAIT', until: '{{order.createdAt}}' });
  assert.equal(absolute.ok, false);
  assert.ok(ruleOf(absolute).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'), JSON.stringify(ruleOf(absolute)));
  const within = afterWait({ id: 'pause', type: 'WAIT', duration: 300, unit: 'days' });
  assert.equal(ruleOf(within).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'), false);
  assert.equal(within.definition.nodes.some(n => n.type === 'http_request'), true);
});

test('a nested mutable path such as the shipping address name is stale after a wait while top level immutable fields are not', () => {
  const build = field => importShopifyFlow({
    name: 'Nested Stale',
    steps: [
      trigger('orders/create'),
      { id: 'pause', type: 'WAIT', duration: 48, unit: 'hours' },
      { id: 'check', type: 'CONDITION', conditions: [{ field, operator: 'equal_to', value: 'x' }] },
      slackAction('alert'),
    ],
    edges: [{ from: 'start', to: 'pause' }, { from: 'pause', to: 'check' }, { from: 'check', to: 'alert', label: 'true' }],
  });
  for (const field of ['order.shippingAddress.name', 'order.billingAddress.name']) {
    const stale = build(field);
    assert.equal(stale.ok, false, field);
    assert.ok(ruleOf(stale).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'), field);
  }
  for (const field of ['order.name', 'order.id', 'order.createdAt', 'order.currency', 'order.customer.id']) {
    const fresh = build(field);
    assert.equal(ruleOf(fresh).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'), false, field);
  }
});

test('post-wait loop fields are allowlisted per iterated resource type', () => {
  const build = (topic, list, variable, field) => importShopifyFlow({
    name: 'Loop Resource',
    steps: [
      trigger(topic),
      {
        id: 'each',
        type: 'FOR_EACH',
        list,
        variable,
        steps: [
          { id: 'pause', type: 'WAIT', duration: 2, unit: 'days' },
          { id: 'check', type: 'CONDITION', conditions: [{ field: `${variable}.${field}`, operator: 'equal_to', value: 'x' }] },
          slackAction('alert'),
        ],
        edges: [{ from: 'pause', to: 'check' }, { from: 'check', to: 'alert', label: 'true' }],
      },
    ],
    edges: [{ from: 'start', to: 'each' }],
  });
  for (const field of ['sku', 'title', 'inventory_quantity', 'barcode']) {
    const result = build('products/update', 'product.variants', 'variant', field);
    assert.equal(result.ok, false, field);
    assert.ok(ruleOf(result).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'), field);
  }
  for (const field of ['id', 'created_at']) {
    const result = build('products/update', 'product.variants', 'variant', field);
    assert.equal(ruleOf(result).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'), false, field);
  }
  for (const field of ['title', 'sku', 'quantity', 'fulfillment_status']) {
    const result = build('orders/create', 'order.lineItems', 'line', field);
    assert.equal(ruleOf(result).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'), true, field);
  }
  for (const field of ['id', 'variant_id', 'product_id', 'created_at', 'currency']) {
    const result = build('orders/create', 'order.lineItems', 'line', field);
    assert.equal(ruleOf(result).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'), false, field);
  }
});

test('wait normalization merges top-level and nested parameters and rejects conflicts', () => {
  const build = wait => importShopifyFlow({
    name: 'Merged Wait',
    steps: [trigger('orders/create'), wait, slackAction('after')],
    edges: [{ from: 'start', to: wait.id }, { from: wait.id, to: 'after' }],
  });
  const merged = build({ id: 'pause', type: 'WAIT', unit: 'days', properties: { duration: 2 } });
  assert.equal(merged.ok, true, JSON.stringify(merged.report.validation.findings));
  assert.equal(node(merged, 'pause').durationSec, 172800);
  const nestedUnit = build({ id: 'pause', type: 'WAIT', duration: 3, params: { unit: 'hours' } });
  assert.equal(node(nestedUnit, 'pause').durationSec, 10800);
  const conflict = build({ id: 'pause', type: 'WAIT', unit: 'days', duration: 2, properties: { unit: 'hours' } });
  assert.equal(conflict.ok, false);
  assert.ok(ruleOf(conflict).includes('SHOPIFY_WAIT_PARAMS_AMBIGUOUS'), JSON.stringify(ruleOf(conflict)));
  assert.equal(node(conflict, 'pause').type, 'noop');
  assert.equal(node(conflict, 'after'), undefined);
  const agreeing = build({ id: 'pause', type: 'WAIT', unit: 'days', duration: 2, properties: { unit: 'days' } });
  assert.equal(node(agreeing, 'pause').durationSec, 172800);
});

test('loop waits are bounded by the emitted maxItems instead of treated as infinite', () => {
  const outside = (seconds, unit) => importShopifyFlow({
    name: 'Loop Outside',
    steps: [
      trigger('orders/create'),
      { id: 'each', type: 'FOR_EACH', list: 'order.lineItems', variable: 'lineItem', steps: [{ id: 'pause', type: 'WAIT', duration: seconds, unit }] },
      httpPost('hook'),
    ],
    edges: [{ from: 'start', to: 'each' }, { from: 'each', to: 'hook' }],
  });
  const short = outside(1, 'seconds');
  assert.equal(short.ok, true, JSON.stringify(short.report.validation.findings));
  assert.equal(short.definition.nodes.some(n => n.type === 'http_request'), true);
  const long = outside(200, 'days');
  assert.equal(long.ok, false);
  assert.ok(ruleOf(long).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'));
  assert.equal(long.definition.nodes.some(n => n.type === 'http_request'), false);
  const inside = (seconds, unit) => importShopifyFlow({
    name: 'Loop Inside',
    steps: [
      trigger('orders/create'),
      {
        id: 'each',
        type: 'FOR_EACH',
        list: 'order.lineItems',
        variable: 'lineItem',
        steps: [{ id: 'pause', type: 'WAIT', duration: seconds, unit }, httpPost('hook')],
        edges: [{ from: 'pause', to: 'hook' }],
      },
    ],
    edges: [{ from: 'start', to: 'each' }],
  });
  const insideShort = inside(1, 'seconds');
  assert.equal(ruleOf(insideShort).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'), false, JSON.stringify(ruleOf(insideShort)));
  const insideLong = inside(1, 'days');
  assert.equal(insideLong.ok, false);
  assert.ok(ruleOf(insideLong).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'));
});

test('thousands of unresolved loop body references finish quickly with bounded diagnostics', () => {
  const refs = Array.from({ length: 20000 }, (_, index) => `missing-${index}`);
  const started = Date.now();
  const result = importShopifyFlow({
    name: 'Unresolved Refs',
    steps: [
      trigger('orders/create'),
      { id: 'each', type: 'FOR_EACH', list: 'order.lineItems', variable: 'lineItem', steps: refs, edges: [] },
      slackAction('after'),
    ],
    edges: [{ from: 'start', to: 'each' }, { from: 'each', to: 'after' }],
  });
  assert.ok(Date.now() - started < 5000);
  assert.equal(result.ok, false);
  const unresolved = result.report.warnings.filter(w => w.code === 'SHOPIFY_UNRESOLVED_LOOP_BODY_STEP');
  assert.ok(unresolved.length <= 2);
  assert.ok(JSON.stringify(unresolved).length < 4000);
});

const NOW = '2026-12-23T00:00:00Z';
const countNodes = (result, type) => result.definition.nodes.filter(n => n.type === type).length;
const httpWith = (id, method, extra = {}) => action(id, 'send_http_request', { url: 'https://hooks.example.com/in', method, body: '{"x":1}', ...extra });

test('fan-out siblings that run after a wait in worker order see the stale snapshot and the idempotency window', async () => {
  const build = steps => importShopifyFlow({
    name: 'Fan Out',
    steps,
    edges: [{ from: 'start', to: 'a_wait' }, { from: 'start', to: 'z_send' }],
  }, { now: NOW });
  const result = build([
    trigger('orders/create'),
    { id: 'a_wait', type: 'WAIT', duration: 365, unit: 'days' },
    action('z_send', 'send_http_request', { url: 'https://hooks.example.com/in', method: 'POST', body: '{"note":"{{order.note}}"}' }),
  ]);
  assert.equal(result.ok, false);
  assert.ok(ruleOf(result).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'), JSON.stringify(ruleOf(result)));
  assert.ok(ruleOf(result).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'), JSON.stringify(ruleOf(result)));
  assert.equal(countNodes(result, 'http_request'), 0);
  await assertErrorParity(result);
  const windowOnly = build([
    trigger('orders/create'),
    { id: 'a_wait', type: 'WAIT', duration: 365, unit: 'days' },
    httpPost('z_send'),
  ]);
  assert.equal(windowOnly.ok, false);
  assert.ok(ruleOf(windowOnly).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'));
  assert.equal(countNodes(windowOnly, 'http_request'), 0);
  const earlier = importShopifyFlow({
    name: 'Fan Out Earlier',
    steps: [trigger('orders/create'), { id: 'z_wait', type: 'WAIT', duration: 365, unit: 'days' }, httpPost('a_send')],
    edges: [{ from: 'start', to: 'z_wait' }, { from: 'start', to: 'a_send' }],
  }, { now: NOW });
  assert.equal(ruleOf(earlier).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'), false);
  assert.equal(countNodes(earlier, 'http_request'), 1);
  const exclusive = importShopifyFlow({
    name: 'Exclusive Branches',
    steps: [
      trigger('orders/create'),
      { id: 'check', type: 'CONDITION', conditions: [{ field: 'order.id', operator: 'equal_to', value: '1' }] },
      { id: 'a_wait', type: 'WAIT', duration: 365, unit: 'days' },
      httpPost('z_send'),
    ],
    edges: [{ from: 'start', to: 'check' }, { from: 'check', to: 'a_wait', label: 'true' }, { from: 'check', to: 'z_send', label: 'false' }],
  }, { now: NOW });
  assert.equal(ruleOf(exclusive).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'), false, JSON.stringify(ruleOf(exclusive)));
  assert.equal(countNodes(exclusive, 'http_request'), 1);
});

test('loop waits multiply by the worker foreach cap of 10000 iterations', async () => {
  const build = (duration, unit) => importShopifyFlow({
    name: 'Default Loop',
    steps: [
      trigger('orders/create'),
      { id: 'each', type: 'FOR_EACH', list: 'order.lineItems', variable: 'lineItem', steps: [{ id: 'pause', type: 'WAIT', duration, unit }] },
      httpPost('hook'),
    ],
    edges: [{ from: 'start', to: 'each' }, { from: 'each', to: 'hook' }],
  }, { now: NOW });
  const long = build(6, 'hours');
  assert.equal(long.ok, false);
  assert.ok(ruleOf(long).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'), JSON.stringify(ruleOf(long)));
  assert.equal(countNodes(long, 'http_request'), 0);
  await assertErrorParity(long);
  const short = build(1, 'seconds');
  assert.equal(ruleOf(short).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'), false, JSON.stringify(ruleOf(short)));
  assert.equal(countNodes(short, 'http_request'), 1);
});

test('invalid waits become disconnected placeholders with no executable writes after them', async () => {
  const build = props => importShopifyFlow({
    name: 'Invalid Wait',
    steps: [trigger('orders/create'), { id: 'pause', type: 'WAIT', ...props }, httpPost('hook')],
    edges: [{ from: 'start', to: 'pause' }, { from: 'pause', to: 'hook' }],
  }, { now: NOW });
  for (const props of [{ duration: 'soon' }, { until: 'not a date' }, { until: '2027-01-01T09:00:00' }, {}]) {
    const result = build(props);
    assert.equal(result.ok, false, JSON.stringify(props));
    assert.equal(countNodes(result, 'wait'), 0, JSON.stringify(props));
    assert.equal(countNodes(result, 'http_request'), 0, JSON.stringify(props));
    assert.equal(node(result, 'pause').type, 'noop');
    assert.equal(result.definition.edges.some(e => e.from === 'pause'), false);
    await assertErrorParity(result);
  }
});

test('unsupported http bodies and invalid header templates block the http step', async () => {
  const build = properties => importShopifyFlow({
    name: 'Blocked Http',
    steps: [trigger('orders/create'), action('call', 'send_http_request', { url: 'https://hooks.example.com/in', method: 'POST', ...properties }), slackAction('after')],
    edges: [{ from: 'start', to: 'call' }, { from: 'call', to: 'after' }],
  });
  const bodies = [
    { body: '{"x":"{% raw %}y{% endraw %}"}' },
    { body: { x: '{{order.someUnknownField}}' } },
    { headers: { 'X-Note': '{{order.someUnknownField}}' }, body: '{"x":1}' },
    { headers: { 'X-Note': '{% if order.id %}y{% endif %}' } },
  ];
  for (const properties of bodies) {
    const result = build(properties);
    assert.equal(result.ok, false, JSON.stringify(properties));
    assert.equal(countNodes(result, 'http_request'), 0, JSON.stringify(properties));
    assert.equal(node(result, 'call').type, 'noop');
    assert.equal(node(result, 'after'), undefined);
    await assertErrorParity(result);
  }
});

test('trigger filters are rejected fail closed instead of being silently discarded', async () => {
  const filtered = importShopifyFlow({
    name: 'Filtered',
    steps: [{ id: 'start', type: 'TRIGGER', trigger: 'orders/create', filter: { field: 'order.totalPrice', operator: 'greater_than', value: 100 } }, httpPost('hook')],
    edges: [{ from: 'start', to: 'hook' }],
  });
  assert.equal(filtered.ok, false);
  assert.ok(ruleOf(filtered).includes('SHOPIFY_TRIGGER_FILTER_UNSUPPORTED'), JSON.stringify(ruleOf(filtered)));
  assert.equal(countNodes(filtered, 'http_request'), 0);
  assert.equal(countNodes(filtered, 'connect_tool'), 0);
  await assertErrorParity(filtered);
  const nestedFilter = importShopifyFlow({
    name: 'Filtered Settings',
    trigger: { id: 'start', trigger: 'orders/create', settings: { conditions: [{ field: 'order.id', operator: 'equal_to', value: '1' }] } },
    steps: [httpPost('hook')],
  });
  assert.equal(nestedFilter.ok, false);
  assert.ok(ruleOf(nestedFilter).includes('SHOPIFY_TRIGGER_FILTER_UNSUPPORTED'));
  assert.equal(countNodes(nestedFilter, 'http_request'), 0);
  const unfiltered = importShopifyFlow(chain({ id: 'start', type: 'TRIGGER', trigger: 'orders/create', filter: [] }, httpPost('hook')));
  assert.equal(ruleOf(unfiltered).includes('SHOPIFY_TRIGGER_FILTER_UNSUPPORTED'), false);
  assert.equal(countNodes(unfiltered, 'http_request'), 1);
});

test('raw credentials in tags are redacted for pinned and unpinned tag actions', async () => {
  const secret = ['sk', 'live', '123456789012345678901234'].join('_');
  for (const name of ['add_order_tags', 'remove_order_tags', 'add_customer_tags', 'remove_product_tags']) {
    for (const importer of [importShopifyFlow, importWithoutDescriptors]) {
      const result = importer(chain(trigger('orders/create'), action('tagit', name, { productId: '1', tags: ['vip', secret] })));
      assert.equal(JSON.stringify(result.definition).includes(secret), false, name);
      assert.equal(JSON.stringify(result.report).includes(secret), false, name);
      assert.ok(result.report.strippedCredentials > 0, name);
      assert.equal(result.ok, false, name);
    }
  }
  const csv = importShopifyFlow(chain(trigger('orders/create'), action('tagit', 'add_order_tags', { tags: `vip, ${secret}` })));
  assert.equal(JSON.stringify(csv.definition).includes(secret), false);
  assert.ok(csv.report.strippedCredentials > 0);
});

test('a loop body that serializes past the batch payload headroom fails closed', async () => {
  const result = importShopifyFlow({
    name: 'Huge Loop',
    steps: [
      trigger('orders/create'),
      {
        id: 'each',
        type: 'FOR_EACH',
        list: 'order.lineItems',
        variable: 'lineItem',
        steps: [action('call', 'send_http_request', { url: 'https://hooks.example.com/in', method: 'POST', body: { blob: 'x'.repeat(1_100_000) } })],
      },
      slackAction('after'),
    ],
    edges: [{ from: 'start', to: 'each' }, { from: 'each', to: 'after' }],
  });
  assert.equal(result.ok, false);
  assert.ok(ruleOf(result).includes('SHOPIFY_LOOP_BODY_TOO_LARGE'), JSON.stringify(ruleOf(result)));
  assert.equal(node(result, 'each').type, 'noop');
  assert.equal(countNodes(result, 'http_request'), 0);
  assert.equal(node(result, 'after'), undefined);
});

test('loop variable names and limits merge across top-level and nested containers', async () => {
  const result = importShopifyFlow({
    name: 'Mixed Loop',
    steps: [
      trigger('orders/create'),
      { id: 'each', type: 'FOR_EACH', list: 'order.lineItems', variableName: 'line', properties: { maxItems: 10000 }, steps: [action('tag', 'add_order_tags', { tags: '{{line.sku}}' })] },
    ],
    edges: [{ from: 'start', to: 'each' }],
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const serialized = JSON.stringify(node(result, 'each').body);
  assert.ok(serialized.includes('loop.item.sku'), serialized);
  assert.equal(serialized.includes('trigger.payload.line'), false);
  await assertSuccessParity(result);
  const conflict = importShopifyFlow({
    name: 'Conflicting Loop',
    steps: [
      trigger('orders/create'),
      { id: 'each', type: 'FOR_EACH', list: 'order.lineItems', variableName: 'line', params: { variable: 'row' }, steps: [action('tag', 'add_order_tags', { tags: 'x' })] },
      slackAction('after'),
    ],
    edges: [{ from: 'start', to: 'each' }, { from: 'each', to: 'after' }],
  });
  assert.equal(conflict.ok, false);
  assert.ok(ruleOf(conflict).includes('SHOPIFY_LOOP_PARAMS_AMBIGUOUS'), JSON.stringify(ruleOf(conflict)));
  assert.equal(node(conflict, 'each').type, 'noop');
  assert.equal(node(conflict, 'after'), undefined);
});

test('absolute waits clamp past timestamps and combine with max instead of summing', async () => {
  const loopPast = importShopifyFlow({
    name: 'Past Loop',
    steps: [
      trigger('orders/create'),
      { id: 'each', type: 'FOR_EACH', list: 'order.lineItems', variable: 'lineItem', steps: [{ id: 'pause', type: 'WAIT', until: '2020-01-01T00:00:00Z' }] },
      httpPost('hook'),
    ],
    edges: [{ from: 'start', to: 'each' }, { from: 'each', to: 'hook' }],
  }, { now: NOW });
  assert.equal(loopPast.ok, true, JSON.stringify(loopPast.report.validation.findings));
  assert.equal(countNodes(loopPast, 'http_request'), 1);
  await assertSuccessParity(loopPast);
  const consecutive = importShopifyFlow({
    name: 'Two Absolute',
    steps: [
      trigger('orders/create'),
      { id: 'a', type: 'WAIT', until: '2027-07-11T00:00:00Z' },
      { id: 'b', type: 'WAIT', until: '2027-07-12T00:00:00Z' },
      httpPost('hook'),
    ],
    edges: [{ from: 'start', to: 'a' }, { from: 'a', to: 'b' }, { from: 'b', to: 'hook' }],
  }, { now: NOW });
  assert.equal(consecutive.ok, true, JSON.stringify(consecutive.report.validation.findings));
  await assertSuccessParity(consecutive);
  const beyond = importShopifyFlow({
    name: 'Far Absolute',
    steps: [trigger('orders/create'), { id: 'a', type: 'WAIT', until: '2028-01-01T00:00:00Z' }, httpPost('hook')],
    edges: [{ from: 'start', to: 'a' }, { from: 'a', to: 'hook' }],
  }, { now: NOW });
  assert.equal(beyond.ok, false);
  assert.ok(ruleOf(beyond).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'));
  const naive = importShopifyFlow({
    name: 'Zoned',
    steps: [trigger('orders/create'), { id: 'a', type: 'WAIT', until: '2027-01-05T09:00:00' }, slackAction('after')],
    edges: [{ from: 'start', to: 'a' }, { from: 'a', to: 'after' }],
  }, { now: NOW, timezone: 'America/Chicago' });
  assert.equal(node(naive, 'a').waitUntil, '2027-01-05T15:00:00.000Z');
});

test('the http idempotency window only blocks http writes that need an idempotency key', async () => {
  const build = tail => importShopifyFlow({
    name: 'Long Wait Tail',
    steps: [trigger('orders/create'), { id: 'pause', type: 'WAIT', duration: 365, unit: 'days' }, tail],
    edges: [{ from: 'start', to: 'pause' }, { from: 'pause', to: tail.id }],
  }, { now: NOW });
  const put = build(httpWith('hook', 'PUT'));
  assert.equal(put.ok, true, JSON.stringify(put.report.validation.findings));
  assert.equal(node(put, 'hook').sideEffects, 'idempotent');
  await assertSuccessParity(put);
  const del = build(action('hook', 'send_http_request', { url: 'https://hooks.example.com/in', method: 'DELETE' }));
  assert.equal(ruleOf(del).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'), false);
  const tool = build(action('tagit', 'add_order_tags', { tags: 'late' }));
  assert.equal(ruleOf(tool).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'), false);
  assert.equal(countNodes(tool, 'connect_tool'), 1);
  const post = build(httpPost('hook'));
  assert.equal(post.ok, false);
  assert.ok(ruleOf(post).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'));
});

test('wait aliases for duration and absolute time map to one canonical key and conflicts fail closed', async () => {
  const build = wait => importShopifyFlow({
    name: 'Aliased Wait',
    steps: [trigger('orders/create'), wait, slackAction('after')],
    edges: [{ from: 'start', to: wait.id }, { from: wait.id, to: 'after' }],
  }, { now: NOW });
  const conflict = build({ id: 'pause', type: 'WAIT', duration: 1, unit: 'seconds', properties: { amount: 60 } });
  assert.equal(conflict.ok, false);
  assert.ok(ruleOf(conflict).includes('SHOPIFY_WAIT_PARAMS_AMBIGUOUS'), JSON.stringify(ruleOf(conflict)));
  assert.equal(node(conflict, 'pause').type, 'noop');
  assert.equal(node(conflict, 'after'), undefined);
  const absolute = build({ id: 'pause', type: 'WAIT', until: '2027-01-01T00:00:00Z', properties: { resumeAt: '2027-02-01T00:00:00Z' } });
  assert.equal(absolute.ok, false);
  assert.ok(ruleOf(absolute).includes('SHOPIFY_WAIT_PARAMS_AMBIGUOUS'));
  const agreeing = build({ id: 'pause', type: 'WAIT', delay: 60, unit: 'seconds', properties: { amount: 60 } });
  assert.equal(node(agreeing, 'pause').durationSec, 60);
  const timestamp = build({ id: 'pause', type: 'WAIT', timestamp: '2027-01-01T00:00:00Z' });
  assert.equal(node(timestamp, 'pause').waitUntil, '2027-01-01T00:00:00.000Z');
});

test('an invalid explicit step timezone fails closed instead of using the workflow default', async () => {
  const result = importShopifyFlow({
    name: 'Bad Zone',
    steps: [trigger('orders/create'), { id: 'pause', type: 'WAIT', until: '2027-01-05T09:00:00', timezone: 'America/Chicagoo' }, httpPost('hook')],
    edges: [{ from: 'start', to: 'pause' }, { from: 'pause', to: 'hook' }],
  }, { now: NOW, timezone: 'UTC' });
  assert.equal(result.ok, false);
  assert.ok(ruleOf(result).includes('SHOPIFY_WAIT_TIMEZONE_INVALID'), JSON.stringify(ruleOf(result)));
  assert.equal(countNodes(result, 'wait'), 0);
  assert.equal(countNodes(result, 'http_request'), 0);
  await assertErrorParity(result);
  const valid = importShopifyFlow({
    name: 'Good Zone',
    steps: [trigger('orders/create'), { id: 'pause', type: 'WAIT', until: '2027-01-05T09:00:00', timezone: 'America/Chicago' }, slackAction('after')],
    edges: [{ from: 'start', to: 'pause' }, { from: 'pause', to: 'after' }],
  }, { now: NOW, timezone: 'UTC' });
  assert.equal(node(valid, 'pause').waitUntil, '2027-01-05T15:00:00.000Z');
});

test('standalone dynamic text parameters are coerced to strings for string-typed tool schemas', async () => {
  const result = importShopifyFlow(chain(
    trigger('orders/create'),
    action('say', 'send_slack_message', { channel: 'ops', message: '{{order.id}}' }),
    action('mail', 'send_email', { from: 'noreply@example.com', recipient: 'ops@example.com', subject: '{{order.id}}', body: '{{order.id}}' }),
  ));
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const say = node(result, 'say');
  assert.deepEqual(say.args.text, { $expr: 'str(trigger.payload.id)' });
  assert.equal(evaluateKernelExpr(say.args.text.$expr, { trigger: { payload: { id: 123 } } }), '123');
  const mail = node(result, 'mail');
  assert.deepEqual(mail.args.subject, { $expr: 'str(trigger.payload.id)' });
  assert.deepEqual(mail.args.text, { $expr: 'str(trigger.payload.id)' });
  await assertSuccessParity(result);
});

test('duplicate explicit source ids fail closed instead of renaming one step and binding edges to the other', async () => {
  const result = importShopifyFlow({
    name: 'Duplicate Ids',
    steps: [trigger('orders/create'), action('dup', 'add_order_tags', { tags: 'a' }), action('dup', 'send_slack_message', { channel: 'ops', message: 'x' })],
    edges: [{ from: 'start', to: 'dup' }],
  });
  assert.equal(result.ok, false);
  assert.ok(ruleOf(result).includes('SHOPIFY_DUPLICATE_NODE_ID'), JSON.stringify(ruleOf(result)));
  assert.equal(countNodes(result, 'connect_tool'), 0);
  await assertErrorParity(result);
});

test('large successor lists and many form body fields import in linear time', async () => {
  const targets = Array.from({ length: 30000 }, (_, index) => `missing_${index}`);
  const started = Date.now();
  const fanOut = importShopifyFlow({
    name: 'Wide Trigger',
    trigger: { id: 'trg', topic: 'orders/create', next: ['only', ...targets, ...targets] },
    steps: [slackAction('only')],
  });
  assert.ok(Date.now() - started < 4000, `successor list took ${Date.now() - started}ms`);
  assert.equal(fanOut.ok, false);
  const formStarted = Date.now();
  const fields = Array.from({ length: 40000 }, (_, index) => `field${index}={{order.id}}`).join('&');
  const form = importShopifyFlow(chain(trigger('orders/create'), action('call', 'send_http_request', { url: 'https://hooks.example.com/in', method: 'POST', body: fields })));
  assert.ok(Date.now() - formStarted < 4000, `form body took ${Date.now() - formStarted}ms`);
  assert.ok(form.definition.nodes.length > 0);
});

const executableCount = result => result.definition.nodes.filter(n => ['connect_tool', 'http_request', 'approval', 'agent', 'for_each'].includes(n.type)).length;
const nestedDepth = (depth, leaf) => {
  let value = leaf;
  for (let index = 0; index < depth; index += 1) value = { next: value };
  return value;
};

test('a filtered embedded trigger is not discarded when it consolidates with an unfiltered top-level trigger', () => {
  const filter = { field: 'order.email', operator: 'contains', value: '@vip.example' };
  const cases = [
    {
      name: 'Embedded Filter',
      trigger: { id: 'top', topic: 'orders/create' },
      steps: [{ id: 'embedded', type: 'TRIGGER', trigger: 'orders/create', conditions: [filter] }, slackAction('after')],
      edges: [{ from: 'embedded', to: 'after' }],
    },
    {
      name: 'Second Embedded Filter',
      steps: [trigger('orders/create'), { id: 'second', type: 'TRIGGER', trigger: 'orders/create', settings: { filter } }, slackAction('after')],
      edges: [{ from: 'start', to: 'after' }],
    },
    {
      name: 'Top Filter',
      trigger: { id: 'top', topic: 'orders/create', filter },
      steps: [{ id: 'embedded', type: 'TRIGGER', trigger: 'orders/create' }, slackAction('after')],
      edges: [{ from: 'embedded', to: 'after' }],
    },
  ];
  for (const doc of cases) {
    const result = importShopifyFlow(doc);
    assert.equal(result.ok, false, doc.name);
    assert.ok(ruleOf(result).includes('SHOPIFY_TRIGGER_FILTER_UNSUPPORTED'), `${doc.name} ${JSON.stringify(ruleOf(result))}`);
    assert.equal(executableCount(result), 0, doc.name);
  }
  const unfiltered = importShopifyFlow({
    name: 'Unfiltered',
    trigger: { id: 'top', topic: 'orders/create' },
    steps: [{ id: 'embedded', type: 'TRIGGER', trigger: 'orders/create' }, slackAction('after')],
    edges: [{ from: 'embedded', to: 'after' }],
  });
  assert.equal(ruleOf(unfiltered).includes('SHOPIFY_TRIGGER_FILTER_UNSUPPORTED'), false);
});

test('a duplicated array parameter key fails closed even when the later entry has no value', () => {
  const build = properties => importShopifyFlow({
    name: 'Dup Cancel',
    steps: [trigger('orders/paid'), { id: 'cancel', type: 'ACTION', action: 'cancel_order', properties }],
    edges: [{ from: 'start', to: 'cancel' }],
  });
  for (const properties of [
    [{ key: 'orderId', value: '777' }, { key: 'orderId' }],
    [{ key: 'orderId' }, { key: 'orderId', value: '777' }],
    [{ key: 'orderId', value: '777' }, { key: 'orderId', value: '777' }],
  ]) {
    const result = build(properties);
    assert.equal(result.ok, false, JSON.stringify(properties));
    assert.ok(ruleOf(result).includes('SHOPIFY_PARAMS_DUPLICATE_KEY'), JSON.stringify(properties));
    assert.equal(countNodes(result, 'approval'), 0);
    assert.equal(countNodes(result, 'connect_tool'), 0);
    assert.equal(JSON.stringify(result.definition).includes('777'), false);
  }
  const waitResult = importShopifyFlow({
    name: 'Dup Wait',
    steps: [trigger('orders/paid'), { id: 'pause', type: 'WAIT', properties: [{ key: 'duration', value: 5 }, { key: 'duration' }] }, httpPost('send')],
    edges: [{ from: 'start', to: 'pause' }, { from: 'pause', to: 'send' }],
  });
  assert.equal(waitResult.ok, false);
  assert.ok(ruleOf(waitResult).includes('SHOPIFY_PARAMS_DUPLICATE_KEY'));
  assert.equal(countNodes(waitResult, 'http_request'), 0);
  const loopResult = importShopifyFlow({
    name: 'Dup Loop',
    steps: [
      trigger('orders/paid'),
      { id: 'each', type: 'FOR_EACH', properties: [{ key: 'list', value: 'order.lineItems' }, { key: 'list' }], steps: [slackAction('inner')] },
    ],
    edges: [{ from: 'start', to: 'each' }],
  });
  assert.equal(loopResult.ok, false);
  assert.ok(ruleOf(loopResult).includes('SHOPIFY_PARAMS_DUPLICATE_KEY'));
  assert.equal(countNodes(loopResult, 'for_each'), 0);
});

test('conflicting values across top-level fields, nested containers and every alias fail closed', () => {
  const http = importShopifyFlow({
    name: 'Conflicting Http',
    steps: [
      trigger('orders/paid'),
      {
        id: 'call',
        type: 'ACTION',
        action: 'send_http_request',
        method: 'GET',
        url: 'https://a.example/in',
        properties: { method: 'POST', url: 'https://b.example/in' },
      },
    ],
    edges: [{ from: 'start', to: 'call' }],
  });
  assert.equal(http.ok, false);
  assert.ok(ruleOf(http).includes('SHOPIFY_ACTION_PARAMS_AMBIGUOUS'));
  assert.equal(countNodes(http, 'http_request'), 0);
  assert.equal(JSON.stringify(http.definition).includes('b.example'), false);
  const cancel = reasonFields => importShopifyFlow({
    name: 'Conflicting Cancel',
    steps: [trigger('orders/paid'), { id: 'cancel', type: 'ACTION', action: 'cancel_order', ...reasonFields.top, properties: { orderId: '1', ...reasonFields.nested } }],
    edges: [{ from: 'start', to: 'cancel' }],
  });
  for (const [top, nested] of [
    [{ reason: 'FRAUD' }, { reason: 'OTHER' }],
    [{ cancelReason: 'FRAUD' }, { reason: 'OTHER' }],
    [{ restock: true }, { restockItems: false }],
    [{ notifyCustomer: true }, { sendNotification: false }],
  ]) {
    const result = cancel({ top, nested });
    assert.equal(result.ok, false, JSON.stringify([top, nested]));
    assert.ok(ruleOf(result).includes('SHOPIFY_ACTION_PARAMS_AMBIGUOUS'), JSON.stringify([top, nested]));
    assert.equal(countNodes(result, 'approval'), 0);
    assert.equal(countNodes(result, 'connect_tool'), 0);
  }
  const slack = importShopifyFlow({
    name: 'Conflicting Message',
    steps: [trigger('orders/paid'), { id: 'say', type: 'ACTION', action: 'send_slack_message', message: 'hello', properties: { channel: 'ops', text: 'goodbye' } }],
    edges: [{ from: 'start', to: 'say' }],
  });
  assert.equal(slack.ok, false);
  assert.ok(ruleOf(slack).includes('SHOPIFY_ACTION_PARAMS_AMBIGUOUS'));
  const agreeing = cancel({ top: { reason: 'FRAUD' }, nested: { reason: 'FRAUD' } });
  assert.equal(ruleOf(agreeing).includes('SHOPIFY_ACTION_PARAMS_AMBIGUOUS'), false);
});

test('wait analysis runs on the emitted graph so generated helper nodes sort after sibling waits', () => {
  const build = withWait => importShopifyFlow({
    name: 'Helper Order',
    steps: [
      trigger('orders/create'),
      { id: 'a', type: 'CONDITION', conditions: [{ field: 'order.totalPrice', operator: 'greater_than', value: 100 }] },
      ...(withWait ? [{ id: 'a_delay', type: 'WAIT', duration: 365, unit: 'days' }] : []),
      httpPost('a_b'),
    ],
    edges: [
      { from: 'start', to: 'a' },
      ...(withWait ? [{ from: 'start', to: 'a_delay' }] : []),
      { from: 'a', to: 'a_b', label: 'true' },
    ],
  }, { now: NOW });
  const baseline = build(false);
  assert.equal(baseline.ok, true, JSON.stringify(baseline.report.validation.findings));
  assert.ok(node(baseline, 'a_parse'));
  const result = build(true);
  assert.equal(result.ok, false);
  assert.ok(ruleOf(result).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'), JSON.stringify(ruleOf(result)));
  assert.ok(ruleOf(result).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'), JSON.stringify(ruleOf(result)));
  const flagged = result.report.validation.findings.filter(f => f.severity === 'error').map(f => f.path);
  assert.ok(flagged.includes('$.nodes.a'), JSON.stringify(flagged));
  assert.ok(flagged.includes('$.nodes.a_b'), JSON.stringify(flagged));
  assert.equal(executableCount(result), 0);
  assert.equal(result.definition.nodes.some(n => n.id === 'a_parse'), false);
  assert.equal(JSON.stringify(result.definition).includes('trigger.payload.total_price'), false);
});

test('mutually exclusive waits contribute their longest feasible branch to the elapsed time', () => {
  const build = (shortDays, longDays) => importShopifyFlow({
    name: 'Exclusive Max',
    steps: [
      trigger('orders/create'),
      { id: 'a_cond', type: 'CONDITION', conditions: [{ field: 'order.id', operator: 'equal_to', value: '1' }] },
      { id: 'b_short', type: 'WAIT', duration: shortDays, unit: 'days' },
      { id: 'c_long', type: 'WAIT', duration: longDays, unit: 'days' },
      { id: 'd_wait', type: 'WAIT', duration: 200, unit: 'days' },
      httpPost('e_post'),
    ],
    edges: [
      { from: 'start', to: 'a_cond' },
      { from: 'start', to: 'd_wait' },
      { from: 'start', to: 'e_post' },
      { from: 'a_cond', to: 'b_short', label: 'true' },
      { from: 'a_cond', to: 'c_long', label: 'false' },
    ],
  }, { now: NOW });
  const over = build(1, 200);
  assert.equal(over.ok, false);
  assert.ok(ruleOf(over).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'), JSON.stringify(ruleOf(over)));
  assert.equal(countNodes(over, 'http_request'), 0);
  const swapped = build(200, 1);
  assert.ok(ruleOf(swapped).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'), JSON.stringify(ruleOf(swapped)));
  const under = build(1, 100);
  assert.equal(ruleOf(under).includes('SHOPIFY_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'), false, JSON.stringify(ruleOf(under)));
  assert.equal(countNodes(under, 'http_request'), 1);
});

test('reserved expression keys are detected at every depth the input parser accepts', () => {
  for (const depth of [3, 20, 40, 55]) {
    const result = importShopifyFlow({
      name: 'Deep Reserved',
      steps: [trigger('orders/create'), action('say', 'send_slack_message', { channel: 'ops', message: nestedDepth(depth, { $expr: 'trigger.secret' }) })],
      edges: [{ from: 'start', to: 'say' }],
    });
    assert.equal(result.ok, false, `depth ${depth}`);
    assert.ok(ruleOf(result).includes('SHOPIFY_RESERVED_EXPRESSION_KEY'), `depth ${depth} ${JSON.stringify(ruleOf(result))}`);
    assert.equal(JSON.stringify(result.definition).includes('trigger.secret'), false, `depth ${depth}`);
    assert.equal(JSON.stringify(result.definition).includes('$expr":"trigger.secret'), false, `depth ${depth}`);
  }
  const cell = importShopifyFlow({
    name: 'Deep Cell',
    steps: [
      trigger('orders/create'),
      action('row', 'add_row_to_spreadsheet', { spreadsheet: 'sheet1', range: 'A1', row: [nestedDepth(30, { $secretRef: 'connect:default/key' })] }),
    ],
    edges: [{ from: 'start', to: 'row' }],
  });
  assert.equal(cell.ok, false);
  assert.ok(ruleOf(cell).includes('SHOPIFY_RESERVED_EXPRESSION_KEY'));
  assert.equal(JSON.stringify(cell.definition).includes('$secretRef'), false);
  const body = importShopifyFlow({
    name: 'Deep Body',
    steps: [trigger('orders/create'), action('call', 'send_http_request', { url: 'https://hooks.example.com/in', method: 'POST', body: nestedDepth(30, { $expr: 'trigger.secret' }) })],
    edges: [{ from: 'start', to: 'call' }],
  });
  assert.equal(body.ok, false);
  assert.ok(ruleOf(body).includes('SHOPIFY_RESERVED_EXPRESSION_KEY'));
  assert.equal(countNodes(body, 'http_request'), 0);
});

test('repeated and distinct successor references beyond the argument spread limit import without a RangeError', () => {
  const refs = 140_000;
  const started = Date.now();
  const repeated = importShopifyFlow({
    name: 'Repeated Successors',
    trigger: { id: 't', topic: 'orders/create', next: Array.from({ length: refs }, () => 'o') },
    steps: [{ ...slackAction('o'), next: Array.from({ length: refs }, () => 'a') }, slackAction('a')],
  });
  assert.equal(repeated.ok, true, JSON.stringify(repeated.report.validation.findings));
  assert.deepEqual(repeated.definition.edges.map(e => [e.from, e.to]), [['trigger', 'o'], ['o', 'a']]);
  const distinct = importShopifyFlow({
    name: 'Distinct Successors',
    trigger: { id: 't', topic: 'orders/create', next: ['o', ...Array.from({ length: refs }, (_, index) => `m${index}`)] },
    steps: [{ id: 'extra', type: 'TRIGGER', trigger: 'orders/create' }, slackAction('o')],
  });
  assert.equal(distinct.ok, false);
  assert.ok(ruleOf(distinct).includes('SHOPIFY_UNRESOLVED_TARGET'));
  assert.equal(executableCount(distinct), 1);
  assert.ok(Date.now() - started < 8000, `repeated references took ${Date.now() - started}ms`);
});

test('loop bodies are measured in UTF-8 bytes and loops over trigger payloads warn about the worker batch ceiling', () => {
  const build = blob => importShopifyFlow({
    name: 'Utf8 Loop',
    steps: [
      trigger('orders/create'),
      {
        id: 'each',
        type: 'FOR_EACH',
        list: 'order.lineItems',
        variable: 'lineItem',
        steps: [action('call', 'send_http_request', { url: 'https://hooks.example.com/in', method: 'POST', body: { blob } })],
      },
    ],
    edges: [{ from: 'start', to: 'each' }],
  });
  const wide = build('€'.repeat(200_000));
  assert.ok('€'.repeat(200_000).length < 512 * 1024);
  assert.equal(wide.ok, false);
  assert.ok(ruleOf(wide).includes('SHOPIFY_LOOP_BODY_TOO_LARGE'), JSON.stringify(ruleOf(wide)));
  assert.equal(countNodes(wide, 'for_each'), 0);
  const narrow = build('x'.repeat(200_000));
  assert.equal(ruleOf(narrow).includes('SHOPIFY_LOOP_BODY_TOO_LARGE'), false);
  assert.equal(countNodes(narrow, 'for_each'), 1);
  const warning = narrow.report.warnings.find(w => w.code === 'SHOPIFY_LOOP_BATCH_PAYLOAD_LIMIT');
  assert.ok(warning);
  assert.equal(warning.nodeId, 'each');
  assert.match(warning.message, /1048576/);
  assert.equal(codes(wide).includes('SHOPIFY_LOOP_BATCH_PAYLOAD_LIMIT'), false);
});

test('waits that mix an absolute time with a relative duration or disagree on units fail closed', () => {
  const build = wait => importShopifyFlow({
    name: 'Mixed Wait',
    steps: [trigger('orders/create'), { id: 'pause', type: 'WAIT', ...wait }, httpPost('send')],
    edges: [{ from: 'start', to: 'pause' }, { from: 'pause', to: 'send' }],
  }, { now: NOW });
  const cases = [
    [{ until: '2027-12-01T00:00:00Z', duration: 'P364D' }, 'SHOPIFY_WAIT_PARAMS_AMBIGUOUS'],
    [{ waitUntil: '2027-12-01T00:00:00Z', amount: 5, unit: 'days' }, 'SHOPIFY_WAIT_PARAMS_AMBIGUOUS'],
    [{ datetime: '2027-12-01T00:00:00Z', properties: { delay: 3, unit: 'days' } }, 'SHOPIFY_WAIT_PARAMS_AMBIGUOUS'],
    [{ duration: { amount: 2, unit: 'days' }, unit: 'hours' }, 'SHOPIFY_WAIT_PARAMS_AMBIGUOUS'],
    [{ duration: 'P1D', unit: 'hours' }, 'SHOPIFY_WAIT_PARAMS_AMBIGUOUS'],
    [{ duration: '2 days', unit: 'hours' }, 'SHOPIFY_WAIT_PARAMS_AMBIGUOUS'],
    [{ unit: 'days', properties: { duration: 2, unit: 'hours' } }, 'SHOPIFY_WAIT_PARAMS_AMBIGUOUS'],
  ];
  for (const [wait, rule] of cases) {
    const result = build(wait);
    assert.equal(result.ok, false, JSON.stringify(wait));
    assert.ok(ruleOf(result).includes(rule), `${JSON.stringify(wait)} ${JSON.stringify(ruleOf(result))}`);
    assert.equal(node(result, 'pause').type, 'noop', JSON.stringify(wait));
    assert.equal(countNodes(result, 'http_request'), 0, JSON.stringify(wait));
  }
  const agreeing = build({ duration: { amount: 2, unit: 'days' }, unit: 'days' });
  assert.equal(ruleOf(agreeing).includes('SHOPIFY_WAIT_PARAMS_AMBIGUOUS'), false);
  assert.equal(node(agreeing, 'pause').durationSec, 172_800);
});

test('http urls must use https including templated prefixes', () => {
  const build = url => importShopifyFlow(chain(trigger(), action('call', 'send_http_request', { url, method: 'POST', body: '{"x":1}' })));
  for (const url of [
    'ftp://example.com/{{order.id}}',
    'http://example.com/hook',
    'http://example.com/{{order.id}}',
    'file:///etc/passwd',
    'data:text/plain,hi',
    'javascript:alert(1)',
    'example.com/{{order.id}}',
  ]) {
    const result = build(url);
    assert.equal(result.ok, false, url);
    assert.ok(ruleOf(result).includes('SHOPIFY_HTTP_URL_HTTPS_REQUIRED'), `${url} ${JSON.stringify(ruleOf(result))}`);
    assert.equal(countNodes(result, 'http_request'), 0, url);
    assert.equal(node(result, 'call').type, 'noop', url);
  }
  const secure = build('HTTPS://example.com/{{order.id}}');
  assert.equal(secure.ok, true, JSON.stringify(secure.report.validation.findings));
  assert.equal(countNodes(secure, 'http_request'), 1);
  const dynamic = build('{{order.id}}');
  assert.equal(ruleOf(dynamic).includes('SHOPIFY_HTTP_URL_HTTPS_REQUIRED'), false);
});

test('invalid and case-insensitively duplicate http header names fail closed', () => {
  const build = headers => importShopifyFlow(chain(trigger(), action('call', 'send_http_request', { url: 'https://hooks.example.com/in', method: 'POST', body: '{"x":1}', headers })));
  const underscore = build({ X_Foo: 'a' });
  assert.equal(underscore.ok, false);
  assert.ok(ruleOf(underscore).includes('SHOPIFY_HTTP_HEADER_INVALID'));
  assert.equal(countNodes(underscore, 'http_request'), 0);
  const illegal = build([{ key: 'X Foo', value: 'a' }]);
  assert.ok(ruleOf(illegal).includes('SHOPIFY_HTTP_HEADER_INVALID'));
  const duplicate = build([{ key: 'X-Foo', value: 'a' }, { key: 'x-foo', value: 'b' }]);
  assert.equal(duplicate.ok, false);
  assert.ok(ruleOf(duplicate).includes('SHOPIFY_HTTP_HEADER_DUPLICATE'));
  assert.equal(countNodes(duplicate, 'http_request'), 0);
  assert.equal(node(duplicate, 'call').type, 'noop');
  const valid = build({ 'X-Foo': 'a', 'X-Bar': 'b' });
  assert.equal(valid.ok, true, JSON.stringify(valid.report.validation.findings));
  assert.deepEqual(node(valid, 'call').headers, { 'X-Foo': 'a', 'X-Bar': 'b' });
});

test('template sentinels never collide with literal text in urls or bodies', () => {
  const url = importShopifyFlow(chain(trigger(), action('call', 'send_http_request', { url: 'https://example.com/{{order.id}}/zzflowvar0zz', method: 'POST', body: '{"x":1}' })));
  assert.equal(url.ok, true, JSON.stringify(url.report.validation.findings));
  assert.deepEqual(node(url, 'call').url, { $expr: "concat('https://example.com/', trigger.payload.id, '/zzflowvar0zz')" });
  const literalOnly = importShopifyFlow(chain(trigger(), action('call', 'send_http_request', { url: 'https://example.com/zzflowvar0zz', method: 'POST', body: '{"x":1}' })));
  assert.equal(node(literalOnly, 'call').url, 'https://example.com/zzflowvar0zz');
  const body = importShopifyFlow(chain(trigger(), action('call', 'send_http_request', { url: 'https://example.com/in', method: 'POST', body: '{"id":"{{order.id}}","tag":"zzflowvar0zz","mix":"a-zzflowvar0zz-{{order.name}}"}' })));
  assert.equal(body.ok, true, JSON.stringify(body.report.validation.findings));
  assert.deepEqual(node(body, 'call').body, {
    id: { $expr: 'trigger.payload.id' },
    tag: 'zzflowvar0zz',
    mix: { $expr: "concat('a-zzflowvar0zz-', trigger.payload.name)" },
  });
  const nested = importShopifyFlow(chain(trigger(), action('call', 'send_http_request', { url: 'https://example.com/in', method: 'POST', body: '{"zzflowvarq0zz":"{{order.id}}","zzflowvar9zz":"zzflowvarq0zz"}' })));
  assert.deepEqual(node(nested, 'call').body, { zzflowvarq0zz: { $expr: 'trigger.payload.id' }, zzflowvar9zz: 'zzflowvarq0zz' });
});

test('secret headers are never attached to a URL whose scheme, host or port is a template', async () => {
  const bearer = ['Bearer', ['tok', 'en', 'value', '123456789012345678'].join('_')].join(' ');
  const build = (url, headers) => importShopifyFlow(
    chain(trigger(), action('call', 'send_http_request', { url, method: 'POST', headers, body: '{"id":"{{order.id}}"}' }), action('after', 'add_order_tags', { tags: 'done' })),
  );
  const secretHeaders = [{ key: 'Authorization', value: bearer }];
  for (const url of [
    'https://{{order.note}}/hook',
    'https://api.{{order.note}}/hook',
    'https://hooks.example.com:{{order.note}}/hook',
    'https://hooks.example.com@{{order.note}}/hook',
    '{{order.note}}/hook',
    'https:{{order.note}}/hook',
    'https://hooks.example.com.{{order.note}}',
  ]) {
    for (const headers of [secretHeaders, [{ key: 'X-Api-Key', value: 'plain' }], { 'X-Trace': bearer }]) {
      const result = build(url, headers);
      assert.equal(result.ok, false, url);
      assert.equal(result.report.validation.ok, false, url);
      assert.ok(result.report.validation.findings.some(f => f.rule === 'SHOPIFY_HTTP_DYNAMIC_HOST_SECRET_FORBIDDEN' && f.severity === 'error'), `${url} ${JSON.stringify(result.report.validation.findings)}`);
      assert.equal(result.definition.nodes.filter(n => n.type === 'http_request').length, 0, url);
      assert.equal(JSON.stringify(result.definition).includes('$secretRef'), false, url);
      assert.equal(JSON.stringify(result).includes('123456789012345678'), false, url);
      assert.equal(node(result, 'call').type, 'noop', url);
      assert.equal(result.definition.edges.some(e => e.from === 'call'), false, url);
      assert.equal(result.definition.edges.some(e => e.to === 'after'), false, url);
    }
  }
  const dynamicPath = build('https://hooks.example.com/orders/{{order.id}}', secretHeaders);
  assert.equal(dynamicPath.ok, true, JSON.stringify(dynamicPath.report.validation.findings));
  assert.match(node(dynamicPath, 'call').headers.Authorization.$secretRef, /^connect:default\//);
  await assertSuccessParity(dynamicPath);
  const dynamicHostNoSecret = build('https://{{order.note}}/hook', [{ key: 'X-Source', value: 'shopify-flow' }]);
  assert.equal(codes(dynamicHostNoSecret).includes('SHOPIFY_HTTP_DYNAMIC_HOST_SECRET_FORBIDDEN'), false);
});

test('a schedule trigger without a timezone inherits the workflow or import timezone and warns when it falls back to UTC', async () => {
  const doc = extra => ({ name: 'Nightly', trigger: { type: 'scheduled', cron: '0 3 * * *' }, steps: [action('note', 'send_slack_message', { channel: 'ops', message: 'x' })], ...extra });
  const fromOptions = importShopifyFlow(doc({}), { timezone: 'America/Chicago' });
  assert.equal(fromOptions.definition.trigger.timezone, 'America/Chicago');
  assert.equal(codes(fromOptions).includes('SHOPIFY_SCHEDULE_TIMEZONE_DEFAULTED'), false);
  await assertSuccessParity(fromOptions);
  const fromSettings = importShopifyFlow(doc({ settings: { timezone: 'Europe/Berlin' } }), { timezone: 'America/Chicago' });
  assert.equal(fromSettings.definition.trigger.timezone, 'Europe/Berlin');
  assert.equal(codes(fromSettings).includes('SHOPIFY_SCHEDULE_TIMEZONE_DEFAULTED'), false);
  const explicit = importShopifyFlow({ ...doc({ settings: { timezone: 'Europe/Berlin' } }), trigger: { type: 'scheduled', cron: '0 3 * * *', timezone: 'Asia/Tokyo' } }, { timezone: 'America/Chicago' });
  assert.equal(explicit.definition.trigger.timezone, 'Asia/Tokyo');
  const invalidInherited = importShopifyFlow(doc({ settings: { timezone: 'Mars/Olympus' } }), { timezone: 'America/Chicago' });
  assert.equal(invalidInherited.definition.trigger.timezone, 'America/Chicago');
  const fallback = importShopifyFlow(doc({}));
  assert.equal(fallback.ok, true, JSON.stringify(fallback.report.validation.findings));
  assert.equal(fallback.definition.trigger.timezone, 'UTC');
  const warning = fallback.report.warnings.find(w => w.code === 'SHOPIFY_SCHEDULE_TIMEZONE_DEFAULTED');
  assert.equal(warning?.nodeId, fallback.definition.trigger.id);
  assert.match(warning.message, /falls back to UTC/);
});

test('http idempotency keys prefer delivery ids and never collide for repeated events on the same resource', async () => {
  const result = importShopifyFlow(
    chain(trigger('shopify/orders/updated'), action('call', 'send_http_request', { url: 'https://hooks.example.com/orders', method: 'POST', body: '{"id":"{{order.id}}"}' })),
  );
  await assertSuccessParity(result);
  const expr = node(result, 'call').idempotencyKey.$expr;
  const key = triggerData => evaluateKernelExpr(expr, { trigger: triggerData });
  const order = { id: 1001 };
  assert.notEqual(
    key({ receivedAt: '2026-01-01T00:00:00Z', payload: order }),
    key({ receivedAt: '2026-01-01T00:05:00Z', payload: order }),
  );
  assert.notEqual(key({ deliveryId: 'd1', payload: order }), key({ deliveryId: 'd2', payload: order }));
  assert.equal(key({ deliveryId: 'd1', receivedAt: 'a', payload: order }), key({ deliveryId: 'd1', receivedAt: 'b', payload: order }));
  assert.ok(key({ deliveryId: 'd1', event_id: 'e1', webhook_id: 'w1', receivedAt: 'a', payload: order }).endsWith(':d1'));
  assert.ok(key({ event_id: 'e1', webhook_id: 'w1', receivedAt: 'a', payload: order }).endsWith(':e1'));
  assert.ok(key({ webhook_id: 'w1', receivedAt: 'a', payload: order }).endsWith(':w1'));
  assert.ok(key({ receivedAt: '2026-01-01T00:00:00Z', payload: order }).endsWith(':2026-01-01T00:00:00Z:1001'));
  assert.notEqual(
    key({ receivedAt: '2026-01-01T00:00:00Z', payload: { id: 1001 } }),
    key({ receivedAt: '2026-01-01T00:00:00Z', payload: { id: 1002 } }),
  );
  const deliveryIndex = expr.indexOf('trigger.deliveryId');
  assert.ok(deliveryIndex >= 0 && deliveryIndex < expr.indexOf('trigger.receivedAt') && expr.indexOf('trigger.receivedAt') < expr.indexOf('trigger.payload.id'));
});

test('the config package hashes with portable code and imports no node builtins or Buffer', () => {
  const distDirUrl = new URL('../dist/', import.meta.url);
  const distModules = readdirSync(distDirUrl)
    .filter(name => name.endsWith('.js'))
    .sort();
  assert.ok(distModules.length > 0, 'expected compiled JS modules in packages/config/dist');
  assert.ok(distModules.includes('index.js'), 'expected index.js in packages/config/dist');

  const probeScript = [
    "import { isBuiltin, registerHooks } from 'node:module';",
    'registerHooks({',
    '  resolve(specifier, context, next) {',
    "    if (specifier.startsWith('node:') || isBuiltin(specifier)) {",
    '      throw new Error(`Disallowed Node builtin import in @archwayai/flows-config: ${specifier}`);',
    '    }',
    '    return next(specifier, context);',
    '  },',
    '});',
    'Object.defineProperty(globalThis, "Buffer", { value: undefined, configurable: true, writable: true });',
    `const distDirUrl = ${JSON.stringify(distDirUrl.href)};`,
    `const modules = ${JSON.stringify(distModules)};`,
    'const importedModules = [];',
    'let mainMod;',
    'for (const name of modules) {',
    '  const mod = await import(new URL(name, distDirUrl).href);',
    '  importedModules.push(name);',
    "  if (name === 'index.js') mainMod = mod;",
    '}',
    'const sample = { b: [1, "two", null], a: { nested: "\\u00e9" } };',
    'const imported = mainMod.importShopifyFlow({',
    '  name: "Portable",',
    '  steps: [',
    '    { id: "t1", type: "trigger", name: "order_created" },',
    '    { id: "a1", type: "action", name: "shopify::add_order_tag", properties: { tags: "vip" } },',
    '  ],',
    '  edges: [{ from: "t1", to: "a1" }],',
    '});',
    'process.stdout.write(JSON.stringify({',
    '  emptyHash: mainMod.sha256Hex(""),',
    '  abcHash: mainMod.sha256Hex("abc"),',
    '  utf8Hash: mainMod.sha256Hex("h\\u00e9llo \\ud83d\\ude80"),',
    '  digest: mainMod.canonicalDigest("flows.test", sample),',
    '  importedSlug: imported.definition.slug,',
    '  importedModules,',
    '}));',
  ].join('\n');

  const raw = execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
    encoding: 'utf8',
  });
  const portable = JSON.parse(raw);
  const reference = value => createHash('sha256').update(value).digest('hex');
  assert.deepEqual(portable.importedModules, distModules);
  assert.equal(portable.emptyHash, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(portable.abcHash, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(portable.utf8Hash, reference('h\u00e9llo \ud83d\ude80'));
  assert.equal(
    portable.digest,
    createHash('sha256')
      .update('flows.test', 'utf8')
      .update('\0')
      .update(canonicalizeJson({ b: [1, 'two', null], a: { nested: '\u00e9' } }), 'utf8')
      .digest('hex'),
  );
  assert.equal(typeof portable.importedSlug, 'string');

  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  for (const length of [1, 54, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 1000, 70_000]) {
    const text = Array.from({ length }, (_, index) => String.fromCharCode(33 + ((index * 7) % 90))).join('');
    assert.equal(sha256Hex(text), reference(text), String(length));
    const bytes = Uint8Array.from({ length }, (_, index) => (index * 31 + 7) % 256);
    assert.equal(sha256Hex(bytes), reference(bytes), String(length));
  }
  for (const text of ['h\u00e9llo w\u00f6rld', '\u65e5\u672c\u8a9e', '\ud83d\ude80 launch', 'a\u0000b']) assert.equal(sha256Hex(text), reference(text), text);
  const value = { b: [1, 'two', null], a: { nested: '\u00e9' } };
  assert.equal(canonicalDigest('flows.test', value), createHash('sha256').update('flows.test', 'utf8').update('\0').update(canonicalizeJson(value), 'utf8').digest('hex'));
});

test('actions named after Object.prototype members fail closed without throwing', () => {
  for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
    let result;
    assert.doesNotThrow(() => {
      result = importShopifyFlow(chain(trigger(), action('n', name, { tags: 'x' })));
    }, name);
    assert.equal(node(result, 'n').type, 'noop', name);
    assert.ok(codes(result).includes('SHOPIFY_ACTION_UNSUPPORTED'), name);
  }
  assert.doesNotThrow(() => importShopifyFlow(chain(trigger(), action('n', 'shopify::constructor', {}))));
  assert.doesNotThrow(() =>
    importShopifyFlow({
      name: 'Proto Fields',
      steps: [trigger(), { id: 'c', type: 'CONDITION', condition: { field: 'order.constructor', op: 'EQUALS', value: 'x' } }],
    }),
  );
});

test('steps that share a display name without explicit ids are disambiguated instead of rejected', () => {
  const result = importShopifyFlow(
    chain(
      trigger(),
      { type: 'ACTION', name: 'Add order tags', action: 'add_order_tags', properties: { tags: 'a' } },
      { type: 'ACTION', name: 'Add order tags', action: 'add_order_tags', properties: { tags: 'b' } },
    ),
  );
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  assert.equal(codes(result).includes('SHOPIFY_DUPLICATE_NODE_ID'), false);
  const ids = result.definition.nodes.map(n => n.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.includes('add_order_tags'));
  assert.ok(ids.includes('add_order_tags_2'));
});

test('steps that share an explicit id still fail closed', () => {
  const result = importShopifyFlow(
    chain(trigger(), action('same', 'add_order_tags', { tags: 'a' }), action('same', 'add_order_tags', { tags: 'b' })),
  );
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('SHOPIFY_DUPLICATE_NODE_ID'));
});

test('trigger topics and condition operators named after Object.prototype members never leak functions', () => {
  const topicResult = importShopifyFlow(chain(trigger('orders/constructor'), action('n', 'add_order_tags', { tags: 'x' })));
  assert.equal(JSON.stringify(topicResult.definition).includes('function Object'), false);
  assert.equal(topicResult.definition.trigger.topic === undefined || typeof topicResult.definition.trigger.topic === 'string', true);
  const opResult = importShopifyFlow({
    name: 'Proto Op',
    steps: [trigger(), { id: 'c', type: 'CONDITION', condition: { field: 'order.total_price', op: 'constructor', value: '5' } }],
  });
  assert.equal(JSON.stringify(opResult.definition).includes('function Object'), false);
  assert.equal(opResult.ok, false);
});

test('edges that reference a display name shared by several unnamed-id steps fail closed', () => {
  const result = importShopifyFlow({
    name: 'Ambiguous',
    steps: [
      { id: 'start', type: 'TRIGGER', trigger: 'shopify/orders/create', next: 'Tag' },
      { type: 'ACTION', name: 'Tag', action: 'add_order_tags', properties: { tags: 'a' } },
      { type: 'ACTION', name: 'Tag', action: 'add_order_tags', properties: { tags: 'b' } },
    ],
  });
  assert.equal(result.ok, false);
  assert.ok(codes(result).includes('SHOPIFY_AMBIGUOUS_STEP_NAME'));
});

test('a name-derived id never collides with a later explicit id of the same value', () => {
  const result = importShopifyFlow(
    chain(
      trigger(),
      { type: 'ACTION', name: 'x', action: 'add_order_tags', properties: { tags: 'a' } },
      { id: 'x', type: 'ACTION', action: 'add_order_tags', properties: { tags: 'b' } },
    ),
  );
  assert.equal(codes(result).includes('SHOPIFY_DUPLICATE_NODE_ID'), false);
  const ids = result.definition.nodes.map(n => n.id);
  assert.ok(ids.includes('x'));
  assert.ok(ids.includes('x_2'));
});

const MONTHLY_TAG = 'tp-invited-{{ "now" | date: "%Y-%m" }}';
const EVENT = { deliveryId: 'd1', receivedAt: '2026-12-31T23:59:59.000Z' };

async function runLiquid(result, trigger) {
  const pinData = {};
  for (const helper of result.definition.nodes.filter(n => n.type === 'code')) {
    const { default: run } = await import(`data:text/javascript,${encodeURIComponent(helper.code)}`);
    const input = Object.fromEntries(Object.entries(helper.input).map(([key, { $expr }]) => [key, evaluateKernelExpr($expr, { trigger })]));
    pinData[helper.id] = run(input);
  }
  const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: trigger, pinData });
  assert.equal(sim.ok, true, sim.error);
  const context = { trigger, steps: Object.fromEntries(Object.entries(pinData).map(([id, output]) => [id, { output }])) };
  return expression => evaluateKernelExpr(expression, context);
}

test('a monthly invite tag imports as a code step that feeds the customer tag tool', async () => {
  const result = importShopifyFlow(chain(trigger('orders/paid'), action('invite', 'add_customer_tags', { tags: ['vip', MONTHLY_TAG] }), action('note', 'update_order_note', { note: 'done' })));
  await assertSuccessParity(result);
  assert.deepEqual(result.definition.nodes.map(n => `${n.id}:${n.type}`), ['invite_liquid:code', 'invite:connect_tool', 'note:connect_tool']);
  assert.deepEqual(edgeList(result.definition.edges), ['invite:out>note', 'invite_liquid:out>invite', 'start:out>invite_liquid']);
  assert.deepEqual(node(result, 'invite').args.tags, ['vip', { $expr: 'str(steps.invite_liquid.output.value)' }]);
  assert.deepEqual(node(result, 'invite_liquid').input, { v0: { $expr: 'trigger.receivedAt' } });
  const evaluate = await runLiquid(result, { ...EVENT, payload: { id: 1, customer: { id: 9 } } });
  assert.equal(evaluate(node(result, 'invite').args.tags[1].$expr), 'tp-invited-2026-12');
  assert.equal(codes(result).includes('SHOPIFY_TEMPLATE_UNSUPPORTED'), false);
  const info = result.report.warnings.filter(w => w.code === 'SHOPIFY_LIQUID_TRANSLATED');
  assert.deepEqual(info.map(w => [w.stepId, w.nodeId]), [['invite', 'invite_liquid']]);
  assert.deepEqual(result.report.validation.findings.filter(f => f.severity === 'error'), []);
  assert.deepEqual(result.liquidTranslations.map(t => [t.source, t.targetKind, t.jsCode === node(result, 'invite_liquid').code]), [[MONTHLY_TAG, 'quickjs', true]]);
});

test('comma-separated tags split outside Liquid only and repeated templates share one code step', async () => {
  const tags = `vip, {{ customer.email | replace: ",", "_" }},${MONTHLY_TAG},{{ customer.email | replace: ",", "_" }}`;
  const result = importShopifyFlow(chain(trigger(), action('tag', 'add_order_tags', { tags })));
  await assertSuccessParity(result);
  assert.deepEqual(result.definition.nodes.filter(n => n.type === 'code').map(n => n.id), ['tag_liquid', 'tag_liquid_2']);
  const evaluate = await runLiquid(result, { ...EVENT, payload: { id: 1, customer: { email: 'a,b@example.com' } } });
  assert.deepEqual(
    result.definition.nodes.filter(n => n.type === 'connect_tool').map(n => (typeof n.args.tag === 'string' ? n.args.tag : evaluate(n.args.tag.$expr))),
    ['vip', 'a_b@example.com', 'tp-invited-2026-12', 'a_b@example.com'],
  );
});

test('text fields, spreadsheet cells and HTTP bodies accept Liquid filters', async () => {
  const slack = importShopifyFlow(chain(trigger(), action('ping', 'send_slack_message', { channel: 'ops', message: 'Order {{ order.name }} for {{ customer.tags | join: "/" | upcase }}' })));
  await assertSuccessParity(slack);
  const payload = { id: 1, name: '#1001', customer: { tags: 'vip, b2b' }, email: 'A@B.CO' };
  assert.equal((await runLiquid(slack, { ...EVENT, payload }))(node(slack, 'ping').args.text.$expr), 'Order #1001 for VIP/B2B');

  const sheet = importShopifyFlow(chain(trigger(), action('row', 'add_row_to_spreadsheet', { spreadsheetId: 's1', range: 'A1', values: ['{{ order.email | downcase }}', '{{ order.name }}'] })));
  await assertSuccessParity(sheet);
  assert.equal((await runLiquid(sheet, { ...EVENT, payload }))(node(sheet, 'row').args.values[0].$expr), 'a@b.co');
  assert.deepEqual(sheet.liquidTranslations.map(t => t.targetKind), ['quickjs', 'expr']);

  const http = importShopifyFlow(chain(trigger(), action('call', 'send_http_request', { method: 'POST', url: 'https://api.example.com/x', body: '{"month":"{{ "now" | date: "%Y-%m" }}","id":"{{ order.id }}"}' })));
  await assertSuccessParity(http);
  assert.equal((await runLiquid(http, { ...EVENT, payload }))(node(http, 'call').body.month.$expr), '2026-12');
});

test('plain templates keep their kernel expressions and are listed without a code step', () => {
  const result = importShopifyFlow(chain(trigger(), action('ping', 'send_slack_message', { channel: 'ops', message: 'Order {{ order.name }}' })));
  assert.deepEqual(node(result, 'ping').args.text, { $expr: "concat('Order ', trigger.payload.name)" });
  assert.deepEqual(result.liquidTranslations, [{ source: 'Order {{ order.name }}', targetKind: 'expr', expression: "concat('Order ', trigger.payload.name)", warnings: [] }]);
  assert.equal(codes(result).includes('SHOPIFY_LIQUID_TRANSLATED'), false);
  assert.deepEqual(importShopifyFlow(chain(trigger(), action('ping', 'send_slack_message', { channel: 'ops', message: 'hi' }))).liquidTranslations, []);
});

test('a missing tool descriptor still keeps the translated tag for the placeholder', async () => {
  const result = importWithoutDescriptors(chain(trigger(), action('tag', 'add_customer_tags', { tags: [MONTHLY_TAG] })));
  await assertSuccessParity(result);
  assert.deepEqual(result.definition.nodes.map(n => n.type), ['code', 'noop']);
  assert.deepEqual(node(result, 'tag').config.suggestedArgs.tags, [{ $expr: 'str(steps.tag_liquid.output.value)' }]);
});

test('"now" follows the trigger kind and is refused where no event time applies', async () => {
  const scheduled = importShopifyFlow({ name: 'S', trigger: { type: 'scheduled', cron: '0 3 * * *', timezone: 'UTC' }, steps: [action('ping', 'send_slack_message', { channel: 'ops', message: MONTHLY_TAG })] });
  await assertSuccessParity(scheduled);
  assert.deepEqual(node(scheduled, 'ping_liquid').input, { v0: { $expr: 'trigger.scheduledAt' } });

  const waited = importShopifyFlow(chain(trigger(), { id: 'pause', type: 'WAIT', duration: 40, unit: 'days' }, action('tag', 'add_order_tags', { tags: [MONTHLY_TAG] })));
  await assertErrorParity(waited);
  assert.ok(codes(waited).includes('SHOPIFY_TEMPLATE_UNSUPPORTED'));
  assert.match(waited.liquidTranslations[0].warnings[0], /no fixed event time/);
  assert.equal(waited.definition.nodes.some(n => n.type === 'code'), false);
});

test('Liquid that reads mutable payload fields after a wait stays disconnected', async () => {
  const result = importShopifyFlow(chain(trigger(), { id: 'pause', type: 'WAIT', duration: 5, unit: 'minutes' }, action('ping', 'send_slack_message', { channel: 'ops', message: '{{ order.note | upcase }}' })));
  await assertErrorParity(result);
  assert.ok(codes(result).includes('SHOPIFY_POST_WAIT_STALE_SNAPSHOT'));
  assert.equal(node(result, 'ping').type, 'noop');
  assert.equal(result.definition.nodes.some(n => n.type === 'code'), false);
  assert.deepEqual(result.liquidTranslations, []);
});

test('Liquid filters stay fail-closed in conditions, resource ids, HTTP URLs and headers while working in loops', async () => {
  const refused = [
    [action('call', 'send_http_request', { method: 'POST', url: 'https://api.example.com/{{ order.name | url_encode }}' }), 'SHOPIFY_HTTP_URL_UNSUPPORTED'],
    [action('call', 'send_http_request', { method: 'POST', url: 'https://api.example.com/x', headers: { 'X-Order': '{{ order.name | upcase }}' } }), 'SHOPIFY_TEMPLATE_UNSUPPORTED'],
    [action('tag', 'add_order_tags', { orderId: '{{ order.id | strip }}', tags: 'x' }), 'SHOPIFY_RESOURCE_ID_UNPRESERVED'],
    [{ id: 'check', type: 'CONDITION', conditions: cond('order.email | downcase') }, 'SHOPIFY_CONDITION_UNSUPPORTED'],
    [{ id: 'each', type: 'FOR_EACH', list: 'order.lineItems', variable: 'lineItem', steps: [action('tag', 'add_order_tags', { tags: ['{{ lineItem.sku | unknown_filter }}'] })] }, 'SHOPIFY_TEMPLATE_UNSUPPORTED'],
  ];
  for (const [step, code] of refused) {
    const result = importShopifyFlow(chain(trigger(), step));
    assert.equal(result.ok, false, code);
    assert.ok(codes(result).includes(code), code);
    assert.equal(JSON.stringify(result.definition).includes('_liquid'), false, code);
  }
  const loopLiquid = importShopifyFlow(chain(trigger(), { id: 'each', type: 'FOR_EACH', list: 'order.lineItems', variable: 'lineItem', steps: [action('tag', 'add_order_tags', { tags: ['{{ lineItem.sku | upcase }}'] })] }));
  await assertSuccessParity(loopLiquid);
  assert.equal(node(loopLiquid, 'each').body.nodes.some(n => n.type === 'code'), true);
});

test('unsupported Liquid is listed with its reason and credentials are not echoed', () => {
  const unsupported = importShopifyFlow(chain(trigger(), action('ping', 'send_slack_message', { channel: 'ops', message: '{{ order.name | nonexistent_filter }}' })));
  assert.equal(unsupported.ok, false);
  assert.deepEqual(unsupported.liquidTranslations, [{ source: '{{ order.name | nonexistent_filter }}', targetKind: 'unsupported', warnings: ['filter "nonexistent_filter" is not supported'] }]);
  const secret = ['sk', 'live', 'abcdefghijklmnop1234'].join('_');
  const leaked = importShopifyFlow(chain(trigger(), action('ping', 'send_slack_message', { channel: 'ops', message: `${secret} {{ order.name | upcase }}` })));
  assert.equal(leaked.ok, false);
  assert.equal(JSON.stringify(leaked).includes(secret), false);
});
