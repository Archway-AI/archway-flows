import { KERNEL_EXPR_FUNCTIONS } from '@archwayai/flows-config';
import { describe, expect, it } from 'vitest';
import {
  applyExpressionSuggestion,
  buildCodeContextChips,
  collectExpressionSuggestions,
  collectJumpableSteps,
  filterExpressionSuggestions,
  filterJumpableSteps,
  findActiveExpressionToken,
  shouldAutoOpenExpressionToken,
} from '../expression-autocomplete';
import type { StudioFlow } from '../types';

function shopifyOrderFlow(): StudioFlow {
  return {
    schema: 'archway.flows.definition.v1',
    slug: 'shopify-high-value',
    title: 'High-value order review',
    trigger: {
      id: 'start',
      type: 'webhook',
      provider: 'shopify',
      eventType: 'orders/paid',
      title: 'Order paid',
    },
    nodes: [
      { id: 'fetch_order', type: 'connect_tool', tool: 'shopify_get_order', title: 'Fetch order' },
      { id: 'set_tier', type: 'set_var', key: 'vip_tier', value: 'gold', title: 'Set VIP tier' },
      { id: 'risk_llm', type: 'llm', title: 'Assess fraud risk', outputSchema: { type: 'object', properties: { risk_score: { type: 'number' }, summary: { type: 'string' } } } },
      { id: 'review', type: 'approval', title: 'Manager approval' },
      { id: 'capture', type: 'connect_tool', tool: 'shopify_capture_payment', title: 'Capture payment' },
      { id: 'branch_side', type: 'http_request', title: 'Unrelated sibling HTTP' },
      { id: 'downstream_var', type: 'set_var', key: 'after_capture', value: true, title: 'After capture var' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fetch_order' },
      { from: 'start', port: 'out', to: 'branch_side' },
      { from: 'fetch_order', port: 'out', to: 'set_tier' },
      { from: 'set_tier', port: 'out', to: 'risk_llm' },
      { from: 'risk_llm', port: 'out', to: 'review' },
      { from: 'review', port: 'approved', to: 'capture' },
      { from: 'capture', port: 'out', to: 'downstream_var' },
    ],
  };
}

describe('collectExpressionSuggestions', () => {
  it('derives realistic Shopify orders/paid trigger fields plus pinData fields with previews', () => {
    const flow: StudioFlow = {
      ...shopifyOrderFlow(),
      pinData: {
        start: {
          id: 'ord_991',
          order_number: 4042,
          total_price: '749.00',
          custom_channel: 'pos-nyc',
          customer: { email: 'vip@example.com', id: 'cust_7' },
        },
      },
    };

    const suggestions = collectExpressionSuggestions(flow, 'fetch_order');
    const paths = suggestions.map(item => item.path);

    for (const expected of [
      'trigger.id',
      'trigger.order_number',
      'trigger.total_price',
      'trigger.currency',
      'trigger.financial_status',
      'trigger.customer.email',
      'trigger.customer.id',
      'trigger.line_items',
      'trigger.custom_channel',
    ]) {
      expect(paths).toContain(expected);
    }

    const email = suggestions.find(item => item.path === 'trigger.customer.email');
    expect(email?.fromPinData).toBe(true);
    expect(email?.preview).toBe('"vip@example.com"');
    expect(email?.source).toBe('trigger');
  });

  it('derives canonical trigger fields for webhook, schedule, manual, form, and chat triggers', () => {
    const cases: Array<[StudioFlow['trigger'], string[]]> = [
      [{ id: 't', type: 'webhook' }, ['trigger.body', 'trigger.headers', 'trigger.query']],
      [{ id: 't', type: 'schedule', cron: '0 9 * * *' }, ['trigger.scheduled_at', 'trigger.run_at', 'trigger.cron', 'trigger.timezone']],
      [{ id: 't', type: 'manual' }, ['trigger.actor', 'trigger.triggered_at', 'trigger.input']],
      [
        { id: 't', type: 'form', fields: [{ name: 'company_email', type: 'email', label: 'Company email' }] },
        ['trigger.submissionId', 'trigger.submittedAt', 'trigger.fields.company_email'],
      ],
      [{ id: 't', type: 'chat' }, ['trigger.messageId', 'trigger.sessionId', 'trigger.message', 'trigger.metadata']],
    ];

    for (const [trigger, expectedPaths] of cases) {
      const flow: StudioFlow = {
        schema: 'archway.flows.definition.v1',
        slug: 'trig-test',
        title: 'Trigger test',
        trigger,
        nodes: [{ id: 'n1', type: 'noop' }],
        edges: [{ from: 't', port: 'out', to: 'n1' }],
      };
      const paths = collectExpressionSuggestions(flow, 'n1').map(item => item.path);
      for (const expected of expectedPaths) {
        expect(paths, `${trigger.type} missing ${expected}`).toContain(expected);
      }
    }
  });

  it('isolates upstream steps via DAG traversal and excludes self, sibling, and downstream steps', () => {
    const flow = shopifyOrderFlow();
    const suggestions = collectExpressionSuggestions(flow, 'capture');
    const paths = suggestions.map(item => item.path);

    expect(paths).toContain('steps.fetch_order.output');
    expect(paths).toContain('steps.fetch_order.output.order.id');
    expect(paths).toContain('steps.fetch_order.output.order.total_price');
    expect(paths).toContain('steps.fetch_order.output.order.fulfillment_status');
    expect(paths).toContain('steps.risk_llm.output.text');
    expect(paths).toContain('steps.risk_llm.output.json');
    expect(paths).toContain('steps.risk_llm.output.model');
    expect(paths).toContain('steps.risk_llm.output.risk_score');
    expect(paths).toContain('steps.risk_llm.output.summary');
    expect(paths).toContain('steps.review.output.decision');
    expect(paths).toContain('steps.review.output.reason');
    expect(paths).toContain('steps.review.output.actor');
    expect(paths).toContain('vars.vip_tier');

    expect(paths.some(path => path.startsWith('steps.capture.'))).toBe(false);
    expect(paths.some(path => path.startsWith('steps.branch_side.'))).toBe(false);
    expect(paths.some(path => path.startsWith('steps.downstream_var.'))).toBe(false);
    expect(paths).not.toContain('vars.after_capture');
  });

  it('prioritizes step pinData over static schemas and handles known tool and http_request outputs', () => {
    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'pin-priority',
      title: 'Pin priority',
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        { id: 'cap', type: 'connect_tool', tool: 'shopify_capture_payment', title: 'Capture' },
        { id: 'http_call', type: 'http_request', method: 'GET', url: 'https://api.example.com/status', title: 'Check status' },
        { id: 'final', type: 'noop', title: 'Done' },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'cap' },
        { from: 'cap', port: 'out', to: 'http_call' },
        { from: 'http_call', port: 'out', to: 'final' },
      ],
      pinData: {
        cap: { status: 'succeeded', transaction_id: 'txn_42', captured: true, gateway_ref: 'gw_9' },
        http_call: { status: 200, body: { healthy: true } },
      },
    };

    const suggestions = collectExpressionSuggestions(flow, 'final');
    const txn = suggestions.find(item => item.path === 'steps.cap.output.transaction_id');
    expect(txn?.fromPinData).toBe(true);
    expect(txn?.preview).toBe('"txn_42"');

    const gateway = suggestions.find(item => item.path === 'steps.cap.output.gateway_ref');
    expect(gateway?.fromPinData).toBe(true);
    expect(gateway?.preview).toBe('"gw_9"');

    const healthy = suggestions.find(item => item.path === 'steps.http_call.output.body.healthy');
    expect(healthy?.fromPinData).toBe(true);
    expect(healthy?.preview).toBe('true');
    expect(suggestions.some(item => item.path === 'steps.http_call.output.status')).toBe(true);
  });

  it('terminates safely on cyclic graphs without including self', () => {
    const cyclic: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'cyclic',
      title: 'Cyclic',
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        { id: 'step_a', type: 'http_request', title: 'A' },
        { id: 'step_b', type: 'http_request', title: 'B' },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'step_a' },
        { from: 'step_a', port: 'out', to: 'step_b' },
        { from: 'step_b', port: 'out', to: 'step_a' },
      ],
    };

    const suggestions = collectExpressionSuggestions(cyclic, 'step_b');
    expect(suggestions.some(item => item.path === 'steps.step_a.output')).toBe(true);
    expect(suggestions.some(item => item.path.startsWith('steps.step_b.'))).toBe(false);
  });

  it('emits loop.item and loop.index ONLY inside for_each scope and infers pinned array leaf keys', () => {
    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'loop-scope',
      title: 'Loop scope',
      trigger: { id: 'start', type: 'webhook', provider: 'shopify', eventType: 'orders/paid' },
      nodes: [
        { id: 'prep', type: 'http_request', title: 'Prepare' },
        {
          id: 'each_item',
          type: 'for_each',
          title: 'Each line item',
          items: { $expr: 'trigger.line_items' },
          body: {
            nodes: [
              { id: 'inner_check', type: 'branch', title: 'Check SKU' },
              { id: 'inner_tag', type: 'connect_tool', tool: 'shopify_add_order_tag', title: 'Tag item' },
            ],
            edges: [{ from: 'inner_check', port: 'true', to: 'inner_tag' }],
          },
        },
        { id: 'after_loop', type: 'noop', title: 'After loop' },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'prep' },
        { from: 'prep', port: 'out', to: 'each_item' },
        { from: 'each_item', port: 'done', to: 'after_loop' },
      ],
      pinData: {
        start: {
          id: 'ord_1',
          line_items: [{ sku: 'SKU-VIP-1', quantity: 3, warehouse: { code: 'NYC' } }],
        },
      },
    };

    const insideTag = collectExpressionSuggestions(flow, 'inner_tag');
    const insidePaths = insideTag.map(item => item.path);
    expect(insidePaths).toContain('loop.item');
    expect(insidePaths).toContain('loop.index');
    expect(insidePaths).toContain('loop.item.sku');
    expect(insidePaths).toContain('loop.item.quantity');
    expect(insidePaths).toContain('loop.item.warehouse.code');
    expect(insidePaths).toContain('steps.inner_check.output');
    expect(insidePaths).toContain('steps.prep.output');
    expect(insidePaths.some(path => path.startsWith('steps.each_item.'))).toBe(false);

    const sku = insideTag.find(item => item.path === 'loop.item.sku');
    expect(sku?.fromPinData).toBe(true);
    expect(sku?.preview).toBe('"SKU-VIP-1"');

    for (const outsideId of ['start', 'prep', 'each_item', 'after_loop']) {
      const outside = collectExpressionSuggestions(flow, outsideId);
      expect(outside.some(item => item.path.startsWith('loop.')), `${outsideId} leaked loop.*`).toBe(false);
    }

    const afterPaths = collectExpressionSuggestions(flow, 'after_loop').map(item => item.path);
    expect(afterPaths).toContain('steps.each_item.output');
    expect(afterPaths).toContain('steps.prep.output');
  });

  it('supports edge-based for_each item port scoping and never leaks implicit items[] anywhere', () => {
    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'edge-loop',
      title: 'Edge loop',
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        { id: 'loop', type: 'for_each', items: [{ code: 'A1', amount: 15 }] },
        { id: 'body_step', type: 'http_request', title: 'Inside body' },
        { id: 'done_step', type: 'noop', title: 'Done' },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'loop' },
        { from: 'loop', port: 'item', to: 'body_step' },
        { from: 'loop', port: 'done', to: 'done_step' },
      ],
    };

    const inBody = collectExpressionSuggestions(flow, 'body_step');
    expect(inBody.map(item => item.path)).toContain('loop.item.code');
    expect(inBody.map(item => item.path)).toContain('loop.index');

    const afterDone = collectExpressionSuggestions(flow, 'done_step');
    expect(afterDone.some(item => item.path.startsWith('loop.'))).toBe(false);

    for (const id of ['start', 'loop', 'body_step', 'done_step']) {
      const all = collectExpressionSuggestions(flow, id);
      expect(all.some(item => item.path.includes('items[]') || item.path === 'items' || item.path.startsWith('items['))).toBe(false);
    }
  });

  it('includes KERNEL_EXPR_FUNCTIONS helpers', () => {
    const suggestions = collectExpressionSuggestions(shopifyOrderFlow(), 'capture');
    const fnPaths = new Set(suggestions.filter(item => item.source === 'fn').map(item => item.path));
    for (const fn of KERNEL_EXPR_FUNCTIONS) {
      expect(fnPaths.has(`${fn}()`)).toBe(true);
    }
  });
});

describe('token detection, filtering, and application', () => {
  it('detects active template {{ ... tokens and ignores closed mustaches', () => {
    const open = findActiveExpressionToken('Order #{{ trigger.ord', 21, 'template');
    expect(open).toEqual({
      start: 10,
      end: 21,
      query: 'trigger.ord',
      insideBraces: true,
      hasClosingBraces: false,
      braceStart: 7,
    });

    const closed = findActiveExpressionToken('Order #{{ trigger.id }} ready', 29, 'template');
    expect(closed).toBeNull();

    const insideClosed = findActiveExpressionToken('Order #{{ trigger.ord }}', 21, 'template');
    expect(insideClosed?.hasClosingBraces).toBe(true);
    expect(insideClosed?.query).toBe('trigger.ord');

    const expr = findActiveExpressionToken('lower(trigger.cust', 18, 'expr');
    expect(expr).toEqual({
      start: 6,
      end: 18,
      query: 'trigger.cust',
      insideBraces: false,
      hasClosingBraces: false,
    });
  });

  it('ranks exact and prefix matches before substring and fuzzy matches', () => {
    const suggestions = collectExpressionSuggestions(shopifyOrderFlow(), 'capture');
    const filtered = filterExpressionSuggestions(suggestions, 'trigger.order');
    expect(filtered[0]?.path).toBe('trigger.order_number');

    const fuzzy = filterExpressionSuggestions(suggestions, 'trgcustem');
    expect(fuzzy.some(item => item.path === 'trigger.customer.email')).toBe(true);

    const fnSearch = filterExpressionSuggestions(suggestions, 'coal');
    expect(fnSearch[0]?.path).toBe('coalesce()');
  });

  it('applies suggestions cleanly in template and expr modes without duplicating closing braces', () => {
    const suggestions = collectExpressionSuggestions(shopifyOrderFlow(), 'capture');
    const email = suggestions.find(item => item.path === 'trigger.customer.email')!;
    const lowerFn = suggestions.find(item => item.path === 'lower()')!;

    const t1 = findActiveExpressionToken('Hi {{ trigger.c', 15, 'template')!;
    const applied1 = applyExpressionSuggestion('Hi {{ trigger.c', t1, email, 'template');
    expect(applied1.value).toBe('Hi {{ trigger.customer.email }}');
    expect(applied1.cursor).toBe(applied1.value.length);

    const t2 = findActiveExpressionToken('Hi {{', 5, 'template')!;
    const applied2 = applyExpressionSuggestion('Hi {{', t2, email, 'template');
    expect(applied2.value).toBe('Hi {{ trigger.customer.email }}');

    const t3 = findActiveExpressionToken('Hi {{ trigger.c }}!', 15, 'template')!;
    const applied3 = applyExpressionSuggestion('Hi {{ trigger.c }}!', t3, email, 'template');
    expect(applied3.value).toBe('Hi {{ trigger.customer.email }}!');

    const t4 = findActiveExpressionToken('{{ low', 6, 'template')!;
    const applied4 = applyExpressionSuggestion('{{ low', t4, lowerFn, 'template');
    expect(applied4.value).toBe('{{ lower() }}');
    expect(applied4.cursor).toBe('{{ lower('.length);

    const e1 = findActiveExpressionToken('lower(trigger.c)', 15, 'expr')!;
    const applied5 = applyExpressionSuggestion('lower(trigger.c)', e1, email, 'expr');
    expect(applied5.value).toBe('lower(trigger.customer.email)');
    expect(applied5.cursor).toBe('lower(trigger.customer.email'.length);
  });

  it('evaluates auto-open rules for expr and template modes', () => {
    const suggestions = collectExpressionSuggestions(shopifyOrderFlow(), 'capture');
    expect(shouldAutoOpenExpressionToken(findActiveExpressionToken('{{', 2, 'template'), 'template', suggestions)).toBe(true);
    expect(shouldAutoOpenExpressionToken(findActiveExpressionToken('trigger.', 8, 'expr'), 'expr', suggestions)).toBe(true);
    expect(shouldAutoOpenExpressionToken(findActiveExpressionToken('steps.', 6, 'expr'), 'expr', suggestions)).toBe(true);
    expect(shouldAutoOpenExpressionToken(findActiveExpressionToken('vars.', 5, 'expr'), 'expr', suggestions)).toBe(true);
    expect(shouldAutoOpenExpressionToken(findActiveExpressionToken('loop.', 5, 'expr'), 'expr', suggestions)).toBe(true);
    expect(shouldAutoOpenExpressionToken(findActiveExpressionToken('', 0, 'expr'), 'expr', suggestions)).toBe(false);
  });

  it('builds CodeNodeEditor context chips and indexes nested for_each steps for jump search', () => {
    const flow: StudioFlow = {
      ...shopifyOrderFlow(),
      nodes: [
        ...shopifyOrderFlow().nodes,
        {
          id: 'line_loop',
          type: 'for_each',
          title: 'Each line item',
          items: { $expr: 'trigger.line_items' },
          body: {
            nodes: [{ id: 'tag_sku', type: 'connect_tool', tool: 'shopify_add_product_tags', title: 'Tag SKU' }],
            edges: [],
          },
        },
      ],
      pinData: { start: { id: 'ord_1', order_number: 55 } },
    };

    const chips = buildCodeContextChips(
      collectExpressionSuggestions(flow, 'capture'),
      { id: 'ord_1', order_number: 55 },
      'trigger',
    );
    expect(chips.some(chip => chip.insertText === 'input.order_number')).toBe(true);
    expect(chips.some(chip => chip.insertText === 'steps.fetch_order.output.order.total_price')).toBe(true);

    const steps = collectJumpableSteps(flow);
    expect(steps.some(step => step.id === 'tag_sku' && step.selectableId === 'line_loop' && step.parentLoopTitle === 'Each line item')).toBe(true);
    expect(filterJumpableSteps(steps, 'shopify_capture_payment')[0]?.id).toBe('capture');
    expect(filterJumpableSteps(steps, 'tag_sku')[0]?.selectableId).toBe('line_loop');
    expect(filterJumpableSteps(steps, 'approval')[0]?.id).toBe('review');
  });
});
