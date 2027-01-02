import {
  KERNEL_EXPR_FUNCTIONS,
  evaluateKernelExpr,
  parseKernelExpr,
  simulateFlowDryRun,
  validateFlowDefinition,
  type FlowDefinition,
} from '@archwayai/flows-config';
import { exportTop25ConnectTools } from '@archwayai/flows-extensions';
import { describe, expect, it } from 'vitest';
import { executeCodePreview, runCodePreview } from '../code-editor-utils';
import {
  applyExpressionSuggestion,
  buildCodeContextChips,
  collectBindableCodeInputSources,
  collectExpressionSuggestions,
  collectJumpableSteps,
  compileTemplateToFlowValue,
  decompileFlowValueToTemplate,
  encodeKernelStringLiteral,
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
  it('derives realistic Shopify orders/paid webhook envelope fields under trigger.payload plus pinData previews', () => {
    const flow: StudioFlow = {
      ...shopifyOrderFlow(),
      pinData: {
        start: {
          provider: 'shopify',
          eventType: 'orders/paid',
          deliveryId: 'del_991',
          shopDomain: 'demo-shop.myshopify.com',
          verified: true,
          receivedAt: '2026-12-30T00:00:00.000Z',
          payload: {
            id: 'ord_991',
            name: '#4042',
            order_number: 4042,
            total_price: '749.00',
            custom_channel: 'pos-nyc',
            customer: { email: 'vip@example.com', id: 'cust_7' },
          },
        },
      },
    };

    const suggestions = collectExpressionSuggestions(flow, 'fetch_order');
    const paths = suggestions.map(item => item.path);

    for (const expected of [
      'trigger.provider',
      'trigger.eventType',
      'trigger.deliveryId',
      'trigger.shopDomain',
      'trigger.verified',
      'trigger.receivedAt',
      'trigger.payload',
      'trigger.payload.id',
      'trigger.payload.name',
      'trigger.payload.order_number',
      'trigger.payload.total_price',
      'trigger.payload.currency',
      'trigger.payload.financial_status',
      'trigger.payload.customer.email',
      'trigger.payload.customer.id',
      'trigger.payload.line_items',
      'trigger.payload.custom_channel',
    ]) {
      expect(paths).toContain(expected);
    }

    expect(paths).not.toContain('trigger.id');
    expect(paths).not.toContain('trigger.customer.email');
    expect(paths).not.toContain('trigger.total_price');
    expect(paths).not.toContain('trigger.order_number');

    const email = suggestions.find(item => item.path === 'trigger.payload.customer.email');
    expect(email?.fromPinData).toBe(true);
    expect(email?.preview).toBe('"vip@example.com"');
    expect(email?.source).toBe('trigger');
  });

  it('derives canonical trigger fields for webhook, schedule, manual, form, and chat triggers', () => {
    const cases: Array<[StudioFlow['trigger'], string[]]> = [
      [{ id: 't', type: 'webhook' }, ['trigger.body', 'trigger.headers', 'trigger.query']],
      [
        { id: 't', type: 'schedule', cron: '0 9 * * *' },
        [
          'trigger.scheduledAt',
          'trigger.executionId',
          'trigger.event_id',
          'trigger.scheduleId',
          'trigger.flowId',
          'trigger.type',
        ],
      ],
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
    expect(paths).toContain('steps.fetch_order.output.order_id');
    expect(paths).toContain('steps.fetch_order.output.total_price');
    expect(paths).toContain('steps.fetch_order.output.fulfillment_status');
    expect(paths).toContain('steps.fetch_order.output.email');
    expect(paths).toContain('steps.fetch_order.output.customer_id');
    expect(paths).not.toContain('steps.fetch_order.output.order.id');
    expect(paths).not.toContain('steps.fetch_order.output.order.total_price');
    expect(paths).not.toContain('steps.fetch_order.output.order.customer.email');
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
          items: { $expr: 'trigger.payload.line_items' },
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
    const filtered = filterExpressionSuggestions(suggestions, 'trigger.payload.order');
    expect(filtered[0]?.path).toBe('trigger.payload.order_number');

    const fuzzy = filterExpressionSuggestions(suggestions, 'trgcustem');
    expect(fuzzy.some(item => item.path === 'trigger.payload.customer.email')).toBe(true);

    const fnSearch = filterExpressionSuggestions(suggestions, 'coal');
    expect(fnSearch[0]?.path).toBe('coalesce()');
  });

  it('applies suggestions cleanly in template and expr modes without duplicating closing braces', () => {
    const suggestions = collectExpressionSuggestions(shopifyOrderFlow(), 'capture');
    const email = suggestions.find(item => item.path === 'trigger.payload.customer.email')!;
    const lowerFn = suggestions.find(item => item.path === 'lower()')!;

    const t1 = findActiveExpressionToken('Hi {{ trigger.payload.c', 23, 'template')!;
    const applied1 = applyExpressionSuggestion('Hi {{ trigger.payload.c', t1, email, 'template');
    expect(applied1.value).toBe('Hi {{ trigger.payload.customer.email }}');
    expect(applied1.cursor).toBe(applied1.value.length);

    const t2 = findActiveExpressionToken('Hi {{', 5, 'template')!;
    const applied2 = applyExpressionSuggestion('Hi {{', t2, email, 'template');
    expect(applied2.value).toBe('Hi {{ trigger.payload.customer.email }}');

    const t3 = findActiveExpressionToken('Hi {{ trigger.payload.c }}!', 23, 'template')!;
    const applied3 = applyExpressionSuggestion('Hi {{ trigger.payload.c }}!', t3, email, 'template');
    expect(applied3.value).toBe('Hi {{ trigger.payload.customer.email }}!');

    const t4 = findActiveExpressionToken('{{ low', 6, 'template')!;
    const applied4 = applyExpressionSuggestion('{{ low', t4, lowerFn, 'template');
    expect(applied4.value).toBe('{{ lower() }}');
    expect(applied4.cursor).toBe('{{ lower('.length);

    const e1 = findActiveExpressionToken('lower(trigger.payload.c)', 23, 'expr')!;
    const applied5 = applyExpressionSuggestion('lower(trigger.payload.c)', e1, email, 'expr');
    expect(applied5.value).toBe('lower(trigger.payload.customer.email)');
    expect(applied5.cursor).toBe('lower(trigger.payload.customer.email'.length);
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
    expect(chips.every(chip => chip.insertText === 'input' || chip.insertText.startsWith('input.') || chip.insertText.startsWith('input['))).toBe(true);
    expect(chips.some(chip => chip.insertText.startsWith('steps.'))).toBe(false);
    expect(chips.some(chip => chip.insertText.startsWith('trigger.'))).toBe(false);
    expect(chips.some(chip => chip.insertText.startsWith('vars.'))).toBe(false);
    expect(chips.some(chip => chip.insertText.startsWith('loop.'))).toBe(false);

    const stepBoundChips = buildCodeContextChips(
      collectExpressionSuggestions(flow, 'capture'),
      undefined,
      'steps.fetch_order.output',
    );
    expect(stepBoundChips.some(chip => chip.insertText === 'input?.total_price')).toBe(true);
    expect(stepBoundChips.some(chip => chip.insertText === 'input?.order_id')).toBe(true);
    expect(stepBoundChips.every(chip => /^input($|\??\.|\??\[)/.test(chip.insertText))).toBe(true);

    const pinnedStepChips = buildCodeContextChips(
      collectExpressionSuggestions(flow, 'capture'),
      { order_id: '55', total_price: '120.00' },
      'steps.fetch_order.output',
    );
    expect(pinnedStepChips.some(chip => chip.insertText === 'input.total_price')).toBe(true);
    expect(pinnedStepChips.some(chip => chip.insertText === 'input.order_id')).toBe(true);

    const bindable = collectBindableCodeInputSources(collectExpressionSuggestions(flow, 'capture'));
    expect(bindable.map(entry => entry.expr)).toEqual(
      expect.arrayContaining(['trigger', 'steps.fetch_order.output', 'steps.risk_llm.output']),
    );

    const steps = collectJumpableSteps(flow);
    expect(steps.some(step => step.id === 'tag_sku' && step.selectableId === 'line_loop' && step.parentLoopTitle === 'Each line item')).toBe(true);
    expect(filterJumpableSteps(steps, 'shopify_capture_payment')[0]?.id).toBe('capture');
    expect(filterJumpableSteps(steps, 'tag_sku')[0]?.selectableId).toBe('line_loop');
    expect(filterJumpableSteps(steps, 'approval')[0]?.id).toBe('review');
  });
});

describe('P1-03 bidirectional template <-> kernel $expr compilation and simulation execution', () => {
  it('compiles plain literals, pure single tokens, interpolated templates, and escaped strings into validated kernel $expr', () => {
    expect(compileTemplateToFlowValue('https://api.example.com/orders')).toEqual({
      ok: true,
      value: 'https://api.example.com/orders',
      isDynamic: false,
    });

    const single = compileTemplateToFlowValue('{{ trigger.payload.id }}');
    expect(single).toEqual({
      ok: true,
      value: { $expr: 'trigger.payload.id' },
      compiledExpr: 'trigger.payload.id',
      isDynamic: true,
    });

    const interpolated = compileTemplateToFlowValue('vip-{{ trigger.customer.email }}');
    expect(interpolated).toEqual({
      ok: true,
      value: { $expr: 'concat("vip-", trigger.customer.email)' },
      compiledExpr: 'concat("vip-", trigger.customer.email)',
      isDynamic: true,
    });

    const multi = compileTemplateToFlowValue(
      'Order {{ trigger.payload.name }}: {{ steps.fetch.output.total_price }}',
    );
    expect(multi).toEqual({
      ok: true,
      value: { $expr: 'concat("Order ", trigger.payload.name, ": ", steps.fetch.output.total_price)' },
      compiledExpr: 'concat("Order ", trigger.payload.name, ": ", steps.fetch.output.total_price)',
      isDynamic: true,
    });

    // Special characters (quotes, backslashes, newlines, tabs, nested JSON closing braces)
    const escapedTemplate = '{"note":"Line 1\\n\\t\\"{{ trigger.id }}\\"\\\\end"}';
    const escaped = compileTemplateToFlowValue(escapedTemplate);
    expect(escaped.ok).toBe(true);
    if (escaped.ok && escaped.compiledExpr) {
      expect(() => parseKernelExpr(escaped.compiledExpr!)).not.toThrow();
      expect(evaluateKernelExpr(escaped.compiledExpr, { trigger: { id: '42' } })).toBe(
        '{"note":"Line 1\\n\\t\\"42\\"\\\\end"}',
      );
      expect(decompileFlowValueToTemplate(escaped.value)).toEqual({
        template: escapedTemplate,
        lossless: true,
        expr: escaped.compiledExpr,
        isConcatTemplate: true,
      });
    }

    // Real newline/tab/quote characters inside literal segments
    const multilineTemplate = 'Line 1\n\t"quoted" {{ trigger.id }}\\tail';
    const multiline = compileTemplateToFlowValue(multilineTemplate);
    expect(multiline.ok).toBe(true);
    if (multiline.ok && multiline.compiledExpr) {
      expect(evaluateKernelExpr(multiline.compiledExpr, { trigger: { id: '99' } })).toBe(
        'Line 1\n\t"quoted" 99\\tail',
      );
      expect(decompileFlowValueToTemplate(multiline.value).template).toBe(multilineTemplate);
    }

    // Closing braces inside quoted string argument inside {{ ... }}
    const quotedBraces = compileTemplateToFlowValue('Tag: {{ coalesce(trigger.tag, "a}}b") }}');
    expect(quotedBraces.ok).toBe(true);
    if (quotedBraces.ok && quotedBraces.compiledExpr) {
      expect(evaluateKernelExpr(quotedBraces.compiledExpr, { trigger: {} })).toBe('Tag: a}}b');
    }

    // Unclosed / empty / invalid expressions fail cleanly instead of saving broken placeholders
    const unclosed = compileTemplateToFlowValue('vip-{{ trigger.customer.email');
    expect(unclosed.ok).toBe(false);
    const empty = compileTemplateToFlowValue('vip-{{ }}');
    expect(empty.ok).toBe(false);
    const badScope = compileTemplateToFlowValue('vip-{{ unknown.field }}');
    expect(badScope.ok).toBe(false);

    // Kernel string literal encoding only emits escapes valid in both TS and Rust parsers
    const encoded = encodeKernelStringLiteral('a"b\\c\nd\re\tf');
    expect(evaluateKernelExpr(encoded, {})).toBe('a"b\\c\nd\re\tf');
  });

  it('decompiles plain strings, pure $expr, concat(...) templates, and complex/invalid $expr safely', () => {
    expect(decompileFlowValueToTemplate('plain text')).toEqual({
      template: 'plain text',
      lossless: true,
    });
    expect(decompileFlowValueToTemplate({ $expr: 'trigger.payload.id' })).toEqual({
      template: '{{ trigger.payload.id }}',
      lossless: true,
      expr: 'trigger.payload.id',
      isConcatTemplate: false,
    });
    expect(decompileFlowValueToTemplate({ $expr: 'concat("vip-", trigger.customer.email)' })).toEqual({
      template: 'vip-{{ trigger.customer.email }}',
      lossless: true,
      expr: 'concat("vip-", trigger.customer.email)',
      isConcatTemplate: true,
    });
    expect(decompileFlowValueToTemplate({ $expr: 'concat("{{raw}}", trigger.id)' }).lossless).toBe(false);
    const invalid = decompileFlowValueToTemplate({ $expr: 'broken((' });
    expect(invalid.lossless).toBe(false);
    expect(invalid.template).toBe('{{ broken(( }}');
  });

  it('validates and executes compiled templates through validateFlowDefinition and simulateFlowDryRun with real runtime values', async () => {
    const tagTool = exportTop25ConnectTools().find(tool => tool.name === 'shopify_add_order_tag')!;
    const getOrderTool = exportTop25ConnectTools().find(tool => tool.name === 'shopify_get_order')!;

    const compiledOrderId = compileTemplateToFlowValue('{{ trigger.payload.id }}');
    const compiledTag = compileTemplateToFlowValue('vip-{{ trigger.customer.email }}');
    const compiledUrl = compileTemplateToFlowValue('https://api.example.com/orders/{{ steps.fetch.output.order_id }}');
    const compiledBody = compileTemplateToFlowValue('{"email":"{{ trigger.customer.email }}","total":"{{ steps.fetch.output.total_price }}"}');
    const compiledInstructions = compileTemplateToFlowValue('Summarize order {{ steps.fetch.output.order_number }} for {{ trigger.customer.email }}');

    expect(compiledOrderId.ok && compiledTag.ok && compiledUrl.ok && compiledBody.ok && compiledInstructions.ok).toBe(true);
    if (!compiledOrderId.ok || !compiledTag.ok || !compiledUrl.ok || !compiledBody.ok || !compiledInstructions.ok) return;

    const flow: FlowDefinition = {
      schema: 'archway.flows.definition.v1',
      slug: 'compiled-template-e2e',
      title: 'Compiled template E2E',
      tenant: { connectProfileSlug: 'default' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        {
          id: 'fetch',
          type: 'query',
          tool: 'shopify_get_order',
          schemaHash: getOrderTool.schemaHash,
          sideEffects: 'none',
          args: { order_id: compiledOrderId.value },
        },
        {
          id: 'tag_order',
          type: 'connect_tool',
          tool: 'shopify_add_order_tag',
          schemaHash: tagTool.schemaHash,
          sideEffects: 'idempotent',
          args: {
            order_id: compiledOrderId.value,
            tag: compiledTag.value,
          },
        },
        {
          id: 'notify',
          type: 'http_request',
          method: 'POST',
          url: compiledUrl.value,
          body: compiledBody.value,
          sideEffects: 'idempotent',
          idempotencyKey: { $expr: 'concat("notify:", trigger.payload.id)' },
        },
        {
          id: 'summary',
          type: 'llm',
          provider: 'openai',
          model: 'gpt-4o-mini',
          sideEffects: 'none',
          instructions: compiledInstructions.value,
        },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'fetch' },
        { from: 'fetch', port: 'out', to: 'tag_order' },
        { from: 'tag_order', port: 'out', to: 'notify' },
        { from: 'notify', port: 'out', to: 'summary' },
      ],
    };

    const validation = validateFlowDefinition(flow, {
      strict: true,
      toolSchemas: new Map([
        [
          getOrderTool.name,
          {
            name: getOrderTool.name,
            schemaHash: getOrderTool.schemaHash,
            inputSchema: getOrderTool.inputSchema as Record<string, unknown>,
            outputSchema: getOrderTool.outputSchema as Record<string, unknown>,
            readOnly: true,
            idempotent: true,
          },
        ],
        [
          tagTool.name,
          {
            name: tagTool.name,
            schemaHash: tagTool.schemaHash,
            inputSchema: tagTool.inputSchema as Record<string, unknown>,
            outputSchema: tagTool.outputSchema as Record<string, unknown>,
            idempotent: true,
          },
        ],
      ]),
    });
    expect(validation.ok, JSON.stringify(validation.findings)).toBe(true);

    const capturedReadOnlyCalls: Array<{ tool: string; args: unknown }> = [];
    const dryRun = await simulateFlowDryRun(flow, {
      strictKernelExpr: true,
      triggerPayload: {
        payload: { id: 'gid://shopify/Order/1001' },
        customer: { email: 'ada@example.com' },
      },
      onReadOnlyTool: async (node, args) => {
        capturedReadOnlyCalls.push({ tool: String(node.tool), args });
        return {
          order_id: '1001',
          order_number: '#1001',
          total_price: '420.00',
          email: 'ada@example.com',
        };
      },
    });

    expect(dryRun.ok, JSON.stringify(dryRun)).toBe(true);
    expect(dryRun.finalStatus).toBe('succeeded');
    expect(capturedReadOnlyCalls[0]).toEqual({
      tool: 'shopify_get_order',
      args: { order_id: 'gid://shopify/Order/1001' },
    });
    const tagStep = dryRun.steps.find(step => step.nodeId === 'tag_order');
    const tagOutput = tagStep?.output as Record<string, unknown>;
    expect(tagOutput.args ?? tagOutput).toEqual(
      expect.objectContaining({
        order_id: 'gid://shopify/Order/1001',
        tag: 'vip-ada@example.com',
      }),
    );
    const notifyStep = dryRun.steps.find(step => step.nodeId === 'notify');
    const notifyArgs = (notifyStep?.output as Record<string, unknown>).args as Record<string, unknown>;
    expect(notifyArgs.url).toBe('https://api.example.com/orders/1001');
    expect(notifyArgs.body).toBe('{"email":"ada@example.com","total":"420.00"}');
    const summaryStep = dryRun.steps.find(step => step.nodeId === 'summary');
    expect((summaryStep?.output as Record<string, unknown>).instructions).toBe(
      'Summarize order #1001 for ada@example.com',
    );
    expect(JSON.stringify(dryRun.steps)).not.toContain('{{');
  });
});

describe('P1-04 Code quick-insert chips execute in runCodePreview without ReferenceError', () => {
  it('executes every generated Code chip expression against bound trigger, step, and special-key inputs', async () => {
    const flow = shopifyOrderFlow();
    const suggestions = collectExpressionSuggestions(flow, 'capture');

    const scenarios: Array<{
      readonly name: string;
      readonly inputExpr: string;
      readonly sampleInput: Record<string, unknown>;
    }> = [
      {
        name: 'trigger-bound Shopify webhook envelope with nested customer and hyphenated key',
        inputExpr: 'trigger',
        sampleInput: {
          provider: 'shopify',
          eventType: 'orders/paid',
          deliveryId: 'del_1',
          shopDomain: 'demo-shop.myshopify.com',
          apiVersion: '2026-10',
          triggeredAt: '2026-12-27T00:00:00Z',
          receivedAt: '2026-12-27T00:00:01Z',
          verified: true,
          payload: {
            id: 'ord_991',
            name: '#4042',
            order_number: 4042,
            total_price: '749.00',
            currency: 'USD',
            financial_status: 'paid',
            fulfillment_status: 'unfulfilled',
            email: 'vip@example.com',
            customer: { email: 'vip@example.com', id: 'cust_7' },
            line_items: [{ sku: 'SKU-1', quantity: 2 }],
            tags: 'vip',
            created_at: '2026-12-27T00:00:00Z',
          },
          'foo-bar': 'hyphen-val',
        },
      },
      {
        name: 'step-bound shopify_get_order output',
        inputExpr: 'steps.fetch_order.output',
        sampleInput: {
          order_id: '5678904821',
          order_number: '#4821',
          name: '#4821',
          total_cents: 78500,
          total_price: '785.00',
          currency: 'USD',
          presentment_total_price: '785.00',
          presentment_currency: 'USD',
          capturable_amount: '785.00',
          capturable_currency: 'USD',
          authorization_transaction_id: 'tx_1',
          fulfillment_status: 'unfulfilled',
          display_fulfillment_status: 'UNFULFILLED',
          financial_status: 'paid',
          tags: ['vip'],
          note: 'rush',
          email: 'buyer@example.com',
          customer_email: 'buyer@example.com',
          customer_id: '88001234',
          fulfillment_orders: [{ id: '99004821', status: 'open' }],
          holdable_fulfillment_orders: [{ id: '99004821', status: 'open' }],
          fulfillment_orders_truncated: false,
        },
      },
      {
        name: 'JSON literal input (unbound)',
        inputExpr: '',
        sampleInput: {
          'order-id': '55',
          nested: { 'sub-key': 'ok', count: 3 },
        },
      },
    ];

    for (const scenario of scenarios) {
      const chips = buildCodeContextChips(suggestions, scenario.sampleInput, scenario.inputExpr);
      expect(chips.length, scenario.name).toBeGreaterThan(0);
      for (const chip of chips) {
        expect(chip.insertText, `${scenario.name}: ${chip.insertText}`).toMatch(/^input($|\.|\[)/);
        expect(chip.insertText).not.toMatch(/^(steps|trigger|vars|loop)\b/);
        const exec = await runCodePreview(
          `export default function run(input) {\n  return ${chip.insertText};\n}`,
          'javascript',
          scenario.sampleInput,
          { runner: async req => executeCodePreview(req) },
        );
        expect(exec.stage, `${scenario.name} chip ${chip.insertText}`).toBe('run');
        expect(exec.ok, `${scenario.name} chip ${chip.insertText} failed: ${exec.ok ? '' : exec.error}`).toBe(true);
        if (exec.stage === 'run') {
          expect(exec.error).toBeUndefined();
          expect(exec.returned).toBe(true);
        }
      }
    }
  });
});

describe('P1-05 Shopify tool outputs and schedule trigger autocomplete match runtime payloads', () => {
  it('resolves EVERY suggested concrete output path for Shopify order/customer/product/inventory tools against actual runtime shapes', () => {
    const toolRuntimeFixtures: ReadonlyArray<{
      readonly tool: string;
      readonly runtimeOutput: Record<string, unknown>;
    }> = [
      {
        tool: 'shopify_get_order',
        runtimeOutput: {
          order_id: '5678904821',
          order_number: '#4821',
          name: '#4821',
          total_cents: 78500,
          total_price: '785.00',
          currency: 'USD',
          presentment_total_price: '785.00',
          presentment_currency: 'USD',
          capturable_amount: '785.00',
          capturable_currency: 'USD',
          authorization_transaction_id: 'gid://shopify/OrderTransaction/1',
          fulfillment_status: 'unfulfilled',
          display_fulfillment_status: 'UNFULFILLED',
          financial_status: 'paid',
          tags: ['vip', 'demo'],
          note: 'Handle with care',
          email: 'demo-buyer@example.com',
          customer_email: 'demo-buyer@example.com',
          customer_id: '88001234',
          fulfillment_orders: [{ id: '99004821', status: 'open' }],
          holdable_fulfillment_orders: [{ id: '99004821', status: 'open' }],
          fulfillment_orders_truncated: false,
        },
      },
      {
        tool: 'shopify_get_customer',
        runtimeOutput: {
          customer_id: '88001234',
          email: 'vip-demo@example.com',
          first_name: 'Maya',
          last_name: 'Chen',
          state: 'enabled',
          tags: ['vip', 'repeat'],
          orders_count: 5,
          total_spent: '1450.00',
          currency: 'USD',
          email_marketing_consent: 'subscribed',
        },
      },
      {
        tool: 'shopify_get_product',
        runtimeOutput: {
          product_id: '77001001',
          title: 'Demo Espresso Grinder',
          handle: 'demo-espresso-grinder',
          status: 'active',
          tags: 'featured, coffee',
        },
      },
      {
        tool: 'shopify_get_order_data',
        runtimeOutput: {
          orders: [
            {
              order_id: '5678904821',
              order_number: '#4821',
              total_cents: 78500,
              total_price: '785.00',
              currency: 'USD',
              fulfillment_status: 'unfulfilled',
              financial_status: 'paid',
              tags: ['vip'],
              email: 'demo-buyer@example.com',
              created_at: '2026-01-01T09:00:00Z',
            },
          ],
          count: 1,
          has_next_page: false,
          end_cursor: 'cursor_ord_1',
        },
      },
      {
        tool: 'shopify_get_product_data',
        runtimeOutput: {
          products: [
            {
              product_id: '77001001',
              title: 'Demo Espresso Grinder',
              handle: 'demo-espresso-grinder',
              status: 'active',
              total_inventory: 12,
              tags: ['featured'],
              vendor: 'Archway Demo',
              product_type: 'Equipment',
            },
          ],
          count: 1,
          has_next_page: false,
          end_cursor: 'cursor_prod_1',
        },
      },
      {
        tool: 'shopify_get_inventory_data',
        runtimeOutput: {
          inventory_items: [
            {
              inventory_item_id: '88001001',
              sku: 'SKU-100',
              tracked: true,
              total_available: 4,
              inventory_levels: [{ location_id: 'loc_1', location_name: 'PDX', available: 4 }],
            },
          ],
          count: 1,
          has_next_page: false,
          end_cursor: 'cursor_inv_1',
          locations_complete: true,
          truncated: false,
        },
      },
      {
        tool: 'shopify_list_orders',
        runtimeOutput: {
          orders: [{ order_id: '5678904821', order_number: '#4821', total_cents: 78500, fulfillment_status: 'unfulfilled' }],
          next_cursor: 'cursor_list_1',
        },
      },
      {
        tool: 'shopify_capture_payment',
        runtimeOutput: {
          order_id: '5678904821',
          transaction_id: 'demo_tx_01',
          status: 'success',
          captured: true,
          pending: false,
          amount: '785.00',
          currency: 'USD',
        },
      },
      {
        tool: 'shopify_add_order_tag',
        runtimeOutput: {
          order_id: '5678904821',
          tag: 'vip',
          applied: true,
        },
      },
    ];

    for (const fixture of toolRuntimeFixtures) {
      const flow: StudioFlow = {
        schema: 'archway.flows.definition.v1',
        slug: `verify-${fixture.tool}`,
        title: `Verify ${fixture.tool}`,
        trigger: { id: 'start', type: 'manual' },
        nodes: [
          { id: 'fetch_step', type: 'connect_tool', tool: fixture.tool, title: fixture.tool },
          { id: 'next_step', type: 'noop', title: 'Next' },
        ],
        edges: [
          { from: 'start', port: 'out', to: 'fetch_step' },
          { from: 'fetch_step', port: 'out', to: 'next_step' },
        ],
      };

      const stepSuggestions = collectExpressionSuggestions(flow, 'next_step').filter(
        item => item.source === 'step' && item.path.startsWith('steps.fetch_step.output.'),
      );
      expect(stepSuggestions.length, `${fixture.tool} should emit concrete output paths`).toBeGreaterThan(0);

      const runtimeContext = {
        trigger: {},
        steps: { fetch_step: { output: fixture.runtimeOutput } },
        vars: {},
      };
      for (const suggestion of stepSuggestions) {
        const resolved = evaluateKernelExpr(suggestion.path, runtimeContext);
        expect(resolved, `${fixture.tool} suggested nonexistent path ${suggestion.path}`).not.toBeNull();
        expect(resolved, `${fixture.tool} suggested undefined path ${suggestion.path}`).not.toBeUndefined();
      }
    }

    // Loop over shopify_get_order_data.orders infers real item fields from authoritative outputSchema
    const loopFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'shopify-orders-loop',
      title: 'Orders loop',
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        { id: 'get_orders', type: 'connect_tool', tool: 'shopify_get_order_data', title: 'Get orders' },
        {
          id: 'each_order',
          type: 'for_each',
          title: 'Each order',
          items: { $expr: 'steps.get_orders.output.orders' },
          body: {
            nodes: [{ id: 'tag_each', type: 'connect_tool', tool: 'shopify_add_order_tag', title: 'Tag order' }],
            edges: [],
          },
        },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'get_orders' },
        { from: 'get_orders', port: 'out', to: 'each_order' },
      ],
    };
    const loopItemSuggestions = collectExpressionSuggestions(loopFlow, 'tag_each').filter(
      item => item.path.startsWith('loop.item.'),
    );
    expect(loopItemSuggestions.map(item => item.path)).toEqual(
      expect.arrayContaining(['loop.item.order_id', 'loop.item.order_number', 'loop.item.total_price']),
    );
    const sampleOrderItem = toolRuntimeFixtures.find(f => f.tool === 'shopify_get_order_data')!.runtimeOutput.orders as unknown[];
    for (const suggestion of loopItemSuggestions) {
      expect(evaluateKernelExpr(suggestion.path, { loop: { item: sampleOrderItem[0], index: 0 } })).not.toBeNull();
    }
  });

  it('resolves EVERY suggested schedule trigger path against the worker runtime schedule event payload', () => {
    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'nightly-schedule',
      title: 'Nightly sync',
      trigger: { id: 'start', type: 'schedule', cron: '0 9 * * *' },
      nodes: [{ id: 'sync', type: 'noop', title: 'Sync' }],
      edges: [{ from: 'start', port: 'out', to: 'sync' }],
    };

    const triggerSuggestions = collectExpressionSuggestions(flow, 'sync').filter(
      item => item.source === 'trigger',
    );
    const paths = triggerSuggestions.map(item => item.path);
    expect(paths).toContain('trigger.scheduledAt');
    expect(paths).toContain('trigger.executionId');
    expect(paths).toContain('trigger.scheduleId');
    expect(paths).not.toContain('trigger.scheduled_at');
    expect(paths).not.toContain('trigger.run_at');
    expect(paths).not.toContain('trigger.cron');
    expect(paths).not.toContain('trigger.timezone');

    // Matches crates/flows-worker/src/bridge/schedules.rs:190 + workflow.rs:588-608
    const runtimeSchedulePayload = {
      type: 'schedule',
      scheduleId: 'nightly',
      flowId: 'flow_nightly_sync',
      executionId: 'sched:org:flow:nightly-2026-12-27T09:00:00Z',
      event_id: 'sched:org:flow:nightly-2026-12-27T09:00:00Z',
      scheduledAt: '2026-12-27T09:00:00Z',
    };

    for (const suggestion of triggerSuggestions) {
      const resolved = evaluateKernelExpr(suggestion.path, { trigger: runtimeSchedulePayload });
      expect(resolved, `schedule trigger suggested nonexistent path ${suggestion.path}`).not.toBeNull();
      expect(resolved).not.toBeUndefined();
    }
  });
});

describe('P2-05 zero-width insertion before existing word on manual Ctrl+Space', () => {
  it('preserves existing words immediately after the caret in template and expr modes', () => {
    const suggestions = collectExpressionSuggestions(shopifyOrderFlow(), 'capture');
    const email = suggestions.find(item => item.path === 'trigger.payload.customer.email')!;

    const manualBeforeWord = findActiveExpressionToken('Hello world', 6, 'template', { manual: true })!;
    expect(manualBeforeWord).toEqual({
      start: 6,
      end: 6,
      query: '',
      insideBraces: false,
      hasClosingBraces: false,
    });
    const appliedManual = applyExpressionSuggestion('Hello world', manualBeforeWord, email, 'template');
    expect(appliedManual.value).toBe('Hello {{ trigger.payload.customer.email }}world');
    expect(appliedManual.cursor).toBe('Hello {{ trigger.payload.customer.email }}'.length);

    const openBraceBeforeWord = findActiveExpressionToken('Hello {{ world', 9, 'template')!;
    expect(openBraceBeforeWord.start).toBe(9);
    expect(openBraceBeforeWord.end).toBe(9);
    const appliedOpenBrace = applyExpressionSuggestion('Hello {{ world', openBraceBeforeWord, email, 'template');
    expect(appliedOpenBrace.value).toBe('Hello {{ trigger.payload.customer.email }}world');

    const exprBeforeWord = findActiveExpressionToken('concat(world)', 7, 'expr')!;
    expect(exprBeforeWord.start).toBe(7);
    expect(exprBeforeWord.end).toBe(7);
    const appliedExpr = applyExpressionSuggestion('concat(world)', exprBeforeWord, email, 'expr');
    expect(appliedExpr.value).toBe('concat(trigger.payload.customer.emailworld)');
  });
});

describe('V20-P1-08 provider webhook autocomplete matches production trigger.payload.* envelope', () => {
  it('resolves EVERY suggested Shopify orders/paid webhook path against apps/api envelope and executes compiled template in strict dry run', async () => {
    const tagTool = exportTop25ConnectTools().find(tool => tool.name === 'shopify_add_order_tag')!;
    const productionShopifyEnvelope = {
      provider: 'shopify',
      eventType: 'orders/paid',
      deliveryId: 'del_shopify_4821',
      shopDomain: 'espresso-store.myshopify.com',
      apiVersion: '2026-10',
      triggeredAt: '2026-12-30T11:59:59Z',
      verified: true,
      receivedAt: '2026-12-30T12:00:00.000Z',
      payload: {
        id: '5678904821',
        name: '#4821',
        order_number: 4821,
        total_price: '610.00',
        currency: 'USD',
        financial_status: 'paid',
        fulfillment_status: 'unfulfilled',
        email: 'vip@espresso.example',
        customer: { id: 'cust_8800', email: 'vip@espresso.example' },
        line_items: [{ id: 'li_1', sku: 'GRINDER-01', quantity: 1, price: '610.00' }],
        tags: 'vip',
        created_at: '2026-12-30T11:59:58Z',
      },
    };

    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'shopify-v20-webhook-envelope',
      title: 'Shopify webhook envelope parity',
      tenant: { connectProfileSlug: 'default' },
      trigger: {
        id: 'on_order_paid',
        type: 'webhook',
        provider: 'shopify',
        eventTypes: ['orders/paid'],
        title: 'Shopify order paid',
      },
      nodes: [
        {
          id: 'tag_vip',
          type: 'connect_tool',
          tool: 'shopify_add_order_tag',
          schemaHash: tagTool.schemaHash,
          sideEffects: 'idempotent',
          args: { order_id: '', tag: '' },
        },
      ],
      edges: [{ from: 'on_order_paid', port: 'out', to: 'tag_vip' }],
    };

    const triggerSuggestions = collectExpressionSuggestions(flow, 'tag_vip').filter(
      item => item.source === 'trigger',
    );
    const paths = triggerSuggestions.map(item => item.path);

    expect(paths).toContain('trigger.provider');
    expect(paths).toContain('trigger.eventType');
    expect(paths).toContain('trigger.deliveryId');
    expect(paths).toContain('trigger.shopDomain');
    expect(paths).toContain('trigger.apiVersion');
    expect(paths).toContain('trigger.triggeredAt');
    expect(paths).toContain('trigger.verified');
    expect(paths).toContain('trigger.receivedAt');
    expect(paths).toContain('trigger.payload.id');
    expect(paths).toContain('trigger.payload.name');
    expect(paths).toContain('trigger.payload.total_price');
    expect(paths).toContain('trigger.payload.customer.email');
    expect(paths).toContain('trigger.payload.line_items');

    expect(paths).not.toContain('trigger.id');
    expect(paths).not.toContain('trigger.customer.email');
    expect(paths).not.toContain('trigger.total_price');
    expect(paths).not.toContain('trigger.order_number');
    expect(paths).not.toContain('trigger.line_items');

    for (const suggestion of triggerSuggestions) {
      const value = evaluateKernelExpr(suggestion.path, { trigger: productionShopifyEnvelope });
      expect(value, `Shopify webhook suggestion ${suggestion.path} resolved to null/undefined`).not.toBeNull();
      expect(value, `Shopify webhook suggestion ${suggestion.path} resolved to undefined`).not.toBeUndefined();
    }

    const compiledOrderId = compileTemplateToFlowValue('{{ trigger.payload.id }}');
    const compiledTag = compileTemplateToFlowValue('vip-{{ trigger.payload.customer.email }}');
    expect(compiledOrderId.ok && compiledTag.ok).toBe(true);
    if (!compiledOrderId.ok || !compiledTag.ok) return;

    const executableFlow: FlowDefinition = {
      schema: 'archway.flows.definition.v1',
      slug: flow.slug,
      title: flow.title,
      tenant: { connectProfileSlug: 'default' },
      trigger: {
        id: 'on_order_paid',
        type: 'webhook',
        provider: 'shopify',
        eventTypes: ['orders/paid'],
      },
      nodes: [
        {
          id: 'tag_vip',
          type: 'connect_tool',
          tool: 'shopify_add_order_tag',
          schemaHash: tagTool.schemaHash,
          sideEffects: 'idempotent',
          args: {
            order_id: compiledOrderId.value,
            tag: compiledTag.value,
          },
        },
      ],
      edges: [{ from: 'on_order_paid', port: 'out', to: 'tag_vip' }],
    };

    const sim = await simulateFlowDryRun(executableFlow, {
      strictKernelExpr: true,
      triggerPayload: productionShopifyEnvelope,
    });
    expect(sim.ok, JSON.stringify(sim)).toBe(true);
    expect(sim.finalStatus).toBe('succeeded');
    const tagArgs = (sim.steps.find(step => step.nodeId === 'tag_vip')?.output as Record<string, unknown>)
      .args as Record<string, unknown>;
    expect(tagArgs).toEqual({
      order_id: '5678904821',
      tag: 'vip-vip@espresso.example',
    });
  });

  it('scopes Stripe webhooks and Shopify customer/product webhooks strictly under trigger.payload.* and connections_event under trigger.properties.*', () => {
    const stripeFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'stripe-webhook-envelope',
      title: 'Stripe webhook',
      trigger: { id: 'start', type: 'webhook', provider: 'stripe', eventTypes: ['payment_intent.succeeded'] },
      nodes: [{ id: 'next', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'next' }],
    };
    const stripeSuggestions = collectExpressionSuggestions(stripeFlow, 'next').filter(s => s.source === 'trigger');
    const stripePaths = stripeSuggestions.map(s => s.path);
    expect(stripePaths).toContain('trigger.payload.id');
    expect(stripePaths).toContain('trigger.payload.data.object.id');
    expect(stripePaths).toContain('trigger.payload.data.object.amount');
    expect(stripePaths).not.toContain('trigger.id');
    expect(stripePaths).not.toContain('trigger.data.object.id');

    const productionStripeEnvelope = {
      provider: 'stripe',
      eventType: 'payment_intent.succeeded',
      deliveryId: 'evt_1QSample',
      verified: true,
      receivedAt: '2026-12-30T12:00:00.000Z',
      payload: {
        id: 'evt_1QSample',
        type: 'payment_intent.succeeded',
        data: {
          object: {
            id: 'pi_123',
            amount: 4900,
            currency: 'usd',
            customer: 'cus_99',
            status: 'succeeded',
          },
        },
      },
    };
    for (const suggestion of stripeSuggestions) {
      const value = evaluateKernelExpr(suggestion.path, { trigger: productionStripeEnvelope });
      expect(value, `Stripe webhook suggestion ${suggestion.path}`).not.toBeNull();
      expect(value, `Stripe webhook suggestion ${suggestion.path}`).not.toBeUndefined();
    }

    const customerWebhookFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'shopify-customer-webhook',
      title: 'Shopify customer webhook',
      trigger: { id: 'start', type: 'webhook', provider: 'shopify', eventTypes: ['customers/create'] },
      nodes: [{ id: 'next', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'next' }],
    };
    const customerPaths = collectExpressionSuggestions(customerWebhookFlow, 'next')
      .filter(s => s.source === 'trigger')
      .map(s => s.path);
    expect(customerPaths).toContain('trigger.payload.email');
    expect(customerPaths).toContain('trigger.payload.orders_count');
    expect(customerPaths).not.toContain('trigger.payload.total_price');
    expect(customerPaths).not.toContain('trigger.email');

    const connectionsFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'shopify-connections-event',
      title: 'Shopify connections event',
      trigger: { id: 'start', type: 'connections_event', eventName: 'order_paid' },
      nodes: [{ id: 'next', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'next' }],
    };
    const connPaths = collectExpressionSuggestions(connectionsFlow, 'next')
      .filter(s => s.source === 'trigger')
      .map(s => s.path);
    expect(connPaths).toContain('trigger.properties.total_price');
    expect(connPaths).toContain('trigger.properties.customer.email');
    expect(connPaths).not.toContain('trigger.total_price');
    expect(connPaths).not.toContain('trigger.customer.email');
  });
});

describe('V20-P2-01 decompileFlowValueToTemplate preserves concat string coercion semantics', () => {
  it('marks concat("", trigger.id) and similar coercion forms lossless: false and preserves string evaluation "12"', () => {
    const coercionCases = [
      'concat("", trigger.id)',
      'concat(trigger.id, "")',
      'concat("", trigger.id, "")',
      'concat("", 12)',
      'concat("{", "{", trigger.id)',
      'concat("{{ trigger.id }}", trigger.id)',
    ];

    for (const expr of coercionCases) {
      const originalValue = { $expr: expr };
      const decompiled = decompileFlowValueToTemplate(originalValue);
      expect(decompiled.lossless, expr).toBe(false);

      // Even if the fallback template text is compiled back, it MUST preserve the exact evaluated type and value
      const recompiled = compileTemplateToFlowValue(decompiled.template);
      expect(recompiled.ok, expr).toBe(true);
      if (recompiled.ok && recompiled.compiledExpr) {
        const ctx = { trigger: { id: 12 } };
        const before = evaluateKernelExpr(expr, ctx);
        const after = evaluateKernelExpr(recompiled.compiledExpr, ctx);
        expect(after, expr).toBe(before);
        expect(typeof after, expr).toBe('string');
      }
    }

    // Exact Astra counterexample: concat("", trigger.id) with trigger.id = 12 stays string "12", NEVER number 12
    const exact = decompileFlowValueToTemplate({ $expr: 'concat("", trigger.id)' });
    expect(exact.lossless).toBe(false);
    expect(exact.template).toBe('{{ concat("", trigger.id) }}');
    const rt = compileTemplateToFlowValue(exact.template);
    expect(rt.ok).toBe(true);
    if (rt.ok && rt.compiledExpr) {
      const evaluated = evaluateKernelExpr(rt.compiledExpr, { trigger: { id: 12 } });
      expect(evaluated).toBe('12');
      expect(typeof evaluated).toBe('string');
    }

    // Genuine lossless concat templates still round-trip cleanly with identical evaluated value and type
    for (const losslessExpr of [
      'concat("vip-", trigger.id)',
      'concat(trigger.a, trigger.b)',
      'concat(" ", trigger.id)',
    ]) {
      const dec = decompileFlowValueToTemplate({ $expr: losslessExpr });
      expect(dec.lossless, losslessExpr).toBe(true);
      const compiled = compileTemplateToFlowValue(dec.template);
      expect(compiled.ok, losslessExpr).toBe(true);
      if (compiled.ok && compiled.compiledExpr) {
        const ctx = { trigger: { id: 12, a: 1, b: 2 } };
        expect(evaluateKernelExpr(compiled.compiledExpr, ctx)).toBe(evaluateKernelExpr(losslessExpr, ctx));
        expect(typeof evaluateKernelExpr(compiled.compiledExpr, ctx)).toBe('string');
      }
    }
  });
});

describe('V21-P2-06 provider-scoped webhook autocomplete & strict pinned root envelope isolation', () => {
  it('dispatches Stripe customer.subscription.deleted strictly to Stripe payload schema without Shopify customer bleed', () => {
    for (const trigger of [
      { id: 'start', type: 'webhook', provider: 'stripe', event: 'customer.subscription.deleted' },
      { id: 'start', type: 'webhook', provider: 'stripe', eventType: 'customer.subscription.deleted' },
      { id: 'start', type: 'webhook', provider: ' STRIPE ', eventTypes: ['customer.subscription.deleted'] },
    ]) {
      const flow: StudioFlow = {
        schema: 'archway.flows.definition.v1',
        slug: 'stripe-sub-deleted',
        title: 'Stripe subscription deleted',
        trigger,
        nodes: [{ id: 'next', type: 'noop' }],
        edges: [{ from: 'start', port: 'out', to: 'next' }],
      };

      const paths = collectExpressionSuggestions(flow, 'next')
        .filter(item => item.source === 'trigger')
        .map(item => item.path);

      expect(paths).toContain('trigger.provider');
      expect(paths).toContain('trigger.eventType');
      expect(paths).toContain('trigger.deliveryId');
      expect(paths).toContain('trigger.receivedAt');
      expect(paths).toContain('trigger.verified');
      expect(paths).toContain('trigger.payload');
      expect(paths).toContain('trigger.payload.id');
      expect(paths).toContain('trigger.payload.type');
      expect(paths).toContain('trigger.payload.data.object.id');
      expect(paths).toContain('trigger.payload.data.object.customer');
      expect(paths).toContain('trigger.payload.data.object.status');

      expect(paths).not.toContain('trigger.shopDomain');
      expect(paths).not.toContain('trigger.payload.orders_count');
      expect(paths).not.toContain('trigger.payload.total_spent');
      expect(paths).not.toContain('trigger.payload.default_address');
      expect(paths).not.toContain('trigger.payload.first_name');
      expect(paths).not.toContain('trigger.payload.last_name');
      expect(paths).not.toContain('trigger.payload.total_price');
    }
  });

  it('never leaks Shopify topic schemas into other explicit non-Shopify webhook providers', () => {
    const archwayFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'archway-order-event',
      title: 'Archway order webhook',
      trigger: { id: 'start', type: 'webhook', provider: 'archway', eventType: 'order.updated' },
      nodes: [{ id: 'next', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'next' }],
    };
    const archwayPaths = collectExpressionSuggestions(archwayFlow, 'next')
      .filter(item => item.source === 'trigger')
      .map(item => item.path);
    expect(archwayPaths).toContain('trigger.payload.amount_cents');
    expect(archwayPaths).toContain('trigger.payload.customer_id');
    expect(archwayPaths).not.toContain('trigger.payload.total_price');
    expect(archwayPaths).not.toContain('trigger.payload.line_items');
    expect(archwayPaths).not.toContain('trigger.shopDomain');

    const customProviderFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'custom-vendor-customer',
      title: 'Custom vendor webhook',
      trigger: { id: 'start', type: 'webhook', provider: 'custom_vendor', event: 'customer.deleted' },
      nodes: [{ id: 'next', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'next' }],
      pinData: {
        start: {
          provider: 'custom_vendor',
          eventType: 'customer.deleted',
          payload: { account_ref: 'acct_9' },
        },
      },
    };
    const customPaths = collectExpressionSuggestions(customProviderFlow, 'next')
      .filter(item => item.source === 'trigger')
      .map(item => item.path);
    expect(customPaths).toContain('trigger.deliveryId');
    expect(customPaths).toContain('trigger.payload.account_ref');
    expect(customPaths).not.toContain('trigger.payload.orders_count');
    expect(customPaths).not.toContain('trigger.payload.total_spent');
    expect(customPaths).not.toContain('trigger.shopDomain');
  });

  it('excludes root keys never supplied by the production webhook API (headers, rawTopic, event_id, topic, and Shopify-only keys on non-Shopify providers) while keeping trigger.payload.* fields', () => {
    const shopifyPinnedWithBogusRoot: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'shopify-pinned-bogus-root',
      title: 'Shopify pinned sample with bogus root',
      trigger: { id: 'start', type: 'webhook', provider: 'shopify', eventType: 'orders/paid' },
      nodes: [{ id: 'next', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'next' }],
      pinData: {
        start: {
          bogusRoot: 1,
          nestedBogus: { leak: 'no' },
          headers: { 'x-shopify-topic': 'orders/paid' },
          rawTopic: 'orders/paid',
          event_id: 'evt_legacy_1',
          topic: 'orders/paid',
          shopDomain: 'demo-shop.myshopify.com',
          apiVersion: '2025-01',
          triggeredAt: '2026-12-30T10:00:00Z',
          payload: { id: 42, custom_flag: true },
        },
      },
    };
    const shopifySuggestions = collectExpressionSuggestions(shopifyPinnedWithBogusRoot, 'next').filter(
      item => item.source === 'trigger',
    );
    const shopifyPaths = shopifySuggestions.map(item => item.path);
    expect(shopifyPaths).not.toContain('trigger.bogusRoot');
    expect(shopifyPaths).not.toContain('trigger.nestedBogus');
    expect(shopifyPaths).not.toContain('trigger.nestedBogus.leak');
    expect(shopifyPaths).not.toContain('trigger.payload.bogusRoot');
    expect(shopifyPaths).not.toContain('trigger.headers');
    expect(shopifyPaths).not.toContain('trigger.rawTopic');
    expect(shopifyPaths).not.toContain('trigger.event_id');
    expect(shopifyPaths).not.toContain('trigger.topic');
    expect(shopifyPaths).toContain('trigger.shopDomain');
    expect(shopifyPaths).toContain('trigger.apiVersion');
    expect(shopifyPaths).toContain('trigger.triggeredAt');
    expect(shopifyPaths).toContain('trigger.payload.id');
    expect(shopifyPaths).toContain('trigger.payload.custom_flag');
    const pinnedId = shopifySuggestions.find(item => item.path === 'trigger.payload.id');
    expect(pinnedId?.fromPinData).toBe(true);
    expect(pinnedId?.preview).toBe('42');
    const pinnedApiVersion = shopifySuggestions.find(item => item.path === 'trigger.apiVersion');
    expect(pinnedApiVersion?.fromPinData).toBe(true);
    expect(pinnedApiVersion?.preview).toBe('"2025-01"');

    const stripePinnedWithBogusRoot: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'stripe-pinned-bogus-root',
      title: 'Stripe pinned sample with bogus root',
      trigger: { id: 'start', type: 'webhook', provider: 'stripe', event: 'customer.subscription.deleted' },
      nodes: [{ id: 'next', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'next' }],
      pinData: {
        start: {
          bogusRoot: 1,
          shopDomain: 'wrong-provider.myshopify.com',
          apiVersion: '2025-01',
          triggeredAt: '2026-12-30T10:00:00Z',
          headers: { 'stripe-signature': 't=1,v1=abc' },
          rawTopic: 'customer.subscription.deleted',
          event_id: 'evt_legacy_stripe',
          topic: 'customer.subscription.deleted',
          payload: { id: 42, data: { object: { id: 'sub_42', status: 'canceled' } } },
        },
      },
    };
    const stripePaths = collectExpressionSuggestions(stripePinnedWithBogusRoot, 'next')
      .filter(item => item.source === 'trigger')
      .map(item => item.path);
    expect(stripePaths).not.toContain('trigger.bogusRoot');
    expect(stripePaths).not.toContain('trigger.shopDomain');
    expect(stripePaths).not.toContain('trigger.apiVersion');
    expect(stripePaths).not.toContain('trigger.triggeredAt');
    expect(stripePaths).not.toContain('trigger.headers');
    expect(stripePaths).not.toContain('trigger.rawTopic');
    expect(stripePaths).not.toContain('trigger.event_id');
    expect(stripePaths).not.toContain('trigger.topic');
    expect(stripePaths).toContain('trigger.provider');
    expect(stripePaths).toContain('trigger.eventType');
    expect(stripePaths).toContain('trigger.deliveryId');
    expect(stripePaths).toContain('trigger.receivedAt');
    expect(stripePaths).toContain('trigger.verified');
    expect(stripePaths).toContain('trigger.payload.id');
    expect(stripePaths).toContain('trigger.payload.data.object.id');

    const hubspotPinnedWithNonApiKeys: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'hubspot-pinned-envelope',
      title: 'HubSpot pinned sample excludes deliveryId and non-API keys',
      trigger: { id: 'start', type: 'webhook', provider: 'hubspot', eventType: 'deal.propertyChange' },
      nodes: [{ id: 'next', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'next' }],
      pinData: {
        start: {
          provider: 'hubspot',
          eventType: 'deal.propertyChange',
          deliveryId: 'not-emitted-by-hubspot',
          shopDomain: 'wrong.myshopify.com',
          apiVersion: '2025-01',
          triggeredAt: '2026-12-30T10:00:00Z',
          headers: { 'x-hubspot-signature-v3': 'sig' },
          rawTopic: 'deal.propertyChange',
          event_id: 'evt_hs_1',
          topic: 'deal.propertyChange',
          payload: { items: [{ objectId: 91234 }] },
        },
      },
    };
    const hubspotPaths = collectExpressionSuggestions(hubspotPinnedWithNonApiKeys, 'next')
      .filter(item => item.source === 'trigger')
      .map(item => item.path);
    expect(hubspotPaths).not.toContain('trigger.deliveryId');
    expect(hubspotPaths).not.toContain('trigger.shopDomain');
    expect(hubspotPaths).not.toContain('trigger.apiVersion');
    expect(hubspotPaths).not.toContain('trigger.triggeredAt');
    expect(hubspotPaths).not.toContain('trigger.headers');
    expect(hubspotPaths).not.toContain('trigger.rawTopic');
    expect(hubspotPaths).not.toContain('trigger.event_id');
    expect(hubspotPaths).not.toContain('trigger.topic');
    expect(hubspotPaths).toContain('trigger.payload.items');

    const rawPayloadPinFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'shopify-raw-payload-pin',
      title: 'Shopify raw payload pin',
      trigger: { id: 'start', type: 'webhook', provider: 'shopify', eventType: 'orders/paid' },
      nodes: [{ id: 'next', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'next' }],
      pinData: {
        start: {
          id: 99,
          custom_raw: 'yes',
        },
      },
    };
    const rawPinPaths = collectExpressionSuggestions(rawPayloadPinFlow, 'next')
      .filter(item => item.source === 'trigger')
      .map(item => item.path);
    expect(rawPinPaths).not.toContain('trigger.id');
    expect(rawPinPaths).not.toContain('trigger.custom_raw');
    expect(rawPinPaths).toContain('trigger.payload.id');
    expect(rawPinPaths).toContain('trigger.payload.custom_raw');
  });

  it('normalizes explicit webhook trigger pins inside for_each loop sample resolution', () => {
    const loopFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'stripe-loop-envelope-normalization',
      title: 'Stripe loop envelope normalization',
      trigger: { id: 'start', type: 'webhook', provider: 'stripe', eventType: 'customer.subscription.deleted' },
      nodes: [
        {
          id: 'each_leaked',
          type: 'for_each',
          items: { $expr: 'trigger.headers' },
          body: { nodes: [{ id: 'leaked_step', type: 'noop' }], edges: [] },
        },
        {
          id: 'each_item',
          type: 'for_each',
          items: { $expr: 'trigger.payload.data.object.items' },
          body: { nodes: [{ id: 'valid_step', type: 'noop' }], edges: [] },
        },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'each_leaked' },
        { from: 'start', port: 'out', to: 'each_item' },
      ],
      pinData: {
        start: {
          shopDomain: 'leak.myshopify.com',
          headers: [{ leaked: 'should-not-appear' }],
          provider: 'stripe',
          eventType: 'customer.subscription.deleted',
          payload: { data: { object: { id: 'sub_1', items: [{ price_id: 'price_1' }] } } },
        },
      },
    };

    const leakedPaths = collectExpressionSuggestions(loopFlow, 'leaked_step').map(s => s.path);
    expect(leakedPaths).not.toContain('loop.item.leaked');

    const validPaths = collectExpressionSuggestions(loopFlow, 'valid_step').map(s => s.path);
    expect(validPaths).toContain('loop.item.price_id');
  });

  it('V24-P2-08 & V24-P2-09: preserves raw HubSpot/Shopify pins with overlapping marker keys, wraps HubSpot arrays, and discovers all unpinned Shopify envelope fields', () => {
    const rawHubspotObjectFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'v24-raw-hubspot-object',
      title: 'Raw HubSpot object pin',
      trigger: { id: 'start', type: 'webhook', provider: 'hubspot', eventTypes: ['contact.creation'] },
      nodes: [{ id: 'next', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'next' }],
      pinData: {
        start: { eventType: 'contact.creation', objectId: 27 },
      },
    };
    const hsObjSuggestions = collectExpressionSuggestions(rawHubspotObjectFlow, 'next').filter(s => s.source === 'trigger');
    expect(hsObjSuggestions.find(s => s.path === 'trigger.payload.objectId')?.preview).toBe('27');
    expect(hsObjSuggestions.find(s => s.path === 'trigger.payload.objectId')?.fromPinData).toBe(true);
    expect(hsObjSuggestions.find(s => s.path === 'trigger.payload.eventType')?.preview).toBe('"contact.creation"');
    expect(hsObjSuggestions.some(s => s.path === 'trigger.objectId')).toBe(false);

    const rawHubspotArrayFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'v24-raw-hubspot-array',
      title: 'Raw HubSpot array pin',
      trigger: { id: 'start', type: 'webhook', provider: 'hubspot', eventTypes: ['contact.creation'] },
      nodes: [
        {
          id: 'each_item',
          type: 'for_each',
          items: { $expr: 'trigger.payload.items' },
          body: { nodes: [{ id: 'inside', type: 'noop' }], edges: [] },
        },
      ],
      edges: [{ from: 'start', port: 'out', to: 'each_item' }],
      pinData: {
        start: [{ subscriptionType: 'contact.creation', objectId: 27 }],
      },
    };
    const hsArrSuggestions = collectExpressionSuggestions(rawHubspotArrayFlow, 'inside');
    expect(hsArrSuggestions.find(s => s.path === 'trigger.payload.items')?.fromPinData).toBe(true);
    expect(hsArrSuggestions.find(s => s.path === 'trigger.eventType')?.preview).toBe('"contact.creation"');
    expect(hsArrSuggestions.find(s => s.path === 'loop.item.objectId')?.preview).toBe('27');
    expect(hsArrSuggestions.find(s => s.path === 'loop.item.objectId')?.fromPinData).toBe(true);

    const rawShopifyObjectFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'v24-raw-shopify-object',
      title: 'Raw Shopify object pin',
      trigger: { id: 'start', type: 'webhook', provider: 'shopify', eventTypes: ['orders/paid'] },
      nodes: [{ id: 'next', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'next' }],
      pinData: {
        start: { verified: true, id: 123, total_price: '99.00' },
      },
    };
    const shopifyRawSuggestions = collectExpressionSuggestions(rawShopifyObjectFlow, 'next').filter(s => s.source === 'trigger');
    expect(shopifyRawSuggestions.find(s => s.path === 'trigger.payload.id')?.preview).toBe('123');
    expect(shopifyRawSuggestions.find(s => s.path === 'trigger.payload.total_price')?.preview).toBe('"99.00"');
    expect(shopifyRawSuggestions.find(s => s.path === 'trigger.payload.verified')?.preview).toBe('true');
    expect(shopifyRawSuggestions.find(s => s.path === 'trigger.verified')?.fromPinData).toBeUndefined();

    // Unpinned Shopify webhook discovers shopDomain, apiVersion, triggeredAt from canonical spec.
    const unpinnedShopify: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'v24-unpinned-shopify',
      title: 'Unpinned Shopify webhook',
      trigger: { id: 'start', type: 'webhook', provider: 'shopify', eventTypes: ['orders/paid'] },
      nodes: [{ id: 'next', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'next' }],
    };
    const unpinnedPaths = collectExpressionSuggestions(unpinnedShopify, 'next')
      .filter(s => s.source === 'trigger')
      .map(s => s.path);
    expect(unpinnedPaths).toContain('trigger.shopDomain');
    expect(unpinnedPaths).toContain('trigger.apiVersion');
    expect(unpinnedPaths).toContain('trigger.triggeredAt');
    expect(unpinnedPaths).not.toContain('trigger.headers');
  });

  it('V25-P2-04: preserves business fields on ambiguous raw HubSpot and Shopify samples containing both payload and overlapping keys', () => {
    const ambiguousHubspotFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'v25-ambiguous-raw-hubspot',
      title: 'Ambiguous raw HubSpot sample with payload',
      trigger: { id: 'start', type: 'webhook', provider: 'hubspot', eventTypes: ['contact.propertyChange'] },
      nodes: [{ id: 'next', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'next' }],
      pinData: {
        start: { eventType: 'change', objectId: 42, payload: { x: 1 } },
      },
    };
    const hsSuggestions = collectExpressionSuggestions(ambiguousHubspotFlow, 'next').filter(s => s.source === 'trigger');
    expect(hsSuggestions.find(s => s.path === 'trigger.payload.objectId')?.fromPinData).toBe(true);
    expect(hsSuggestions.find(s => s.path === 'trigger.payload.objectId')?.preview).toBe('42');
    expect(hsSuggestions.find(s => s.path === 'trigger.payload.eventType')?.fromPinData).toBe(true);
    expect(hsSuggestions.find(s => s.path === 'trigger.payload.eventType')?.preview).toBe('"change"');
    expect(hsSuggestions.find(s => s.path === 'trigger.payload.payload.x')?.fromPinData).toBe(true);
    expect(hsSuggestions.find(s => s.path === 'trigger.payload.payload.x')?.preview).toBe('1');
    expect(hsSuggestions.find(s => s.path === 'trigger.eventType')?.fromPinData).toBeUndefined();
    expect(hsSuggestions.some(s => s.path === 'trigger.objectId')).toBe(false);

    const ambiguousShopifyFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'v25-ambiguous-raw-shopify',
      title: 'Ambiguous raw Shopify sample with payload',
      trigger: { id: 'start', type: 'webhook', provider: 'shopify', eventTypes: ['orders/paid'] },
      nodes: [{ id: 'next', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'next' }],
      pinData: {
        start: { verified: true, id: 123, payload: { x: 1 } },
      },
    };
    const shopifySuggestions = collectExpressionSuggestions(ambiguousShopifyFlow, 'next').filter(s => s.source === 'trigger');
    expect(shopifySuggestions.find(s => s.path === 'trigger.payload.id')?.fromPinData).toBe(true);
    expect(shopifySuggestions.find(s => s.path === 'trigger.payload.id')?.preview).toBe('123');
    expect(shopifySuggestions.find(s => s.path === 'trigger.payload.verified')?.fromPinData).toBe(true);
    expect(shopifySuggestions.find(s => s.path === 'trigger.payload.verified')?.preview).toBe('true');
    expect(shopifySuggestions.find(s => s.path === 'trigger.payload.payload.x')?.fromPinData).toBe(true);
    expect(shopifySuggestions.find(s => s.path === 'trigger.payload.payload.x')?.preview).toBe('1');
    expect(shopifySuggestions.find(s => s.path === 'trigger.verified')?.fromPinData).toBeUndefined();
    expect(shopifySuggestions.some(s => s.path === 'trigger.id')).toBe(false);
  });
});
