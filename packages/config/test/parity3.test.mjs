import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateKernelExpr,
  importN8nWorkflow,
  isN8nWorkflowDocument,
  scanRawSecrets,
  simulateFlowDryRun,
  simulateSingleStep,
} from '../dist/index.js';

test('importN8nWorkflow translates Shopify n8n workflow, expressions, sticky notes, strips credentials, and drops cycles', async () => {
  const sampleN8n = {
    name: 'Shopify VIP Order Routing',
    nodes: [
      {
        name: 'Shopify Trigger',
        type: 'n8n-nodes-base.shopifyTrigger',
        position: [100, 200],
        parameters: {},
        credentials: { shopifyApi: { id: '1', name: 'Store creds' } },
      },
      {
        name: 'Check Total',
        type: 'n8n-nodes-base.if',
        position: [320, 200],
        parameters: {
          conditions: {
            conditions: [
              {
                leftValue: '={{ $json.total_price }}',
                rightValue: 500,
                operator: { operation: 'gt' },
              },
            ],
          },
        },
      },
      {
        name: 'Build Summary',
        type: 'n8n-nodes-base.set',
        position: [540, 120],
        parameters: {
          assignments: {
            assignments: [
              { name: 'orderName', value: '={{ $("Shopify Trigger").item.json.name }}' },
              { name: 'tier', value: 'vip' },
            ],
          },
        },
      },
      {
        name: 'Post Slack',
        type: 'n8n-nodes-base.slack',
        position: [760, 120],
        parameters: { channel: '#vip' },
        credentials: { slackApi: { id: '2', name: 'Slack bot' } },
      },
      {
        name: 'Call Webhook',
        type: 'n8n-nodes-base.httpRequest',
        position: [540, 320],
        parameters: { method: 'POST', url: 'https://ops.example.com/notify' },
      },
      {
        name: 'Note',
        type: 'n8n-nodes-base.stickyNote',
        position: [80, 40],
        parameters: { content: 'Routes high-value orders to VIP team.' },
      },
    ],
    connections: {
      'Shopify Trigger': { main: [[{ node: 'Check Total', type: 'main', index: 0 }]] },
      'Check Total': {
        main: [
          [{ node: 'Build Summary', type: 'main', index: 0 }],
          [{ node: 'Call Webhook', type: 'main', index: 0 }],
        ],
      },
      'Build Summary': { main: [[{ node: 'Post Slack', type: 'main', index: 0 }]] },
      'Post Slack': { main: [[{ node: 'Check Total', type: 'main', index: 0 }]] },
    },
  };

  assert.equal(isN8nWorkflowDocument(sampleN8n), true);
  const res = importN8nWorkflow(sampleN8n, { connectProfileSlug: 'commerce-prod' });
  assert.equal(res.ok, true);
  assert.equal(res.definition.schema, 'archway.flows.definition.v1');
  assert.equal(res.definition.slug, 'shopify-vip-order-routing');
  assert.equal(res.definition.trigger.type, 'webhook');
  assert.equal(res.definition.trigger.provider, 'shopify');
  assert.equal(res.report.strippedCredentials, 2);
  assert.equal(res.report.droppedCycles, 1);
  assert.equal(res.report.stickyNotes, 1);
  assert.equal(res.report.fallbackNodes, 1);
  assert.ok(res.report.translatedExpressions >= 2);
  assert.ok(res.report.warnings.some(w => w.suggestedConnectTool === 'slack_post_message'));
  assert.deepEqual(scanRawSecrets(res.definition), []);
  assert.equal(res.report.validation.ok, true, JSON.stringify(res.report.validation.findings));

  const sim = await simulateFlowDryRun(res.definition, {
    strictKernelExpr: true,
    triggerPayload: {
      provider: 'shopify',
      eventType: 'orders/paid',
      deliveryId: 'del_shopify_1',
      verified: true,
      payload: { total_price: 600, name: '#1001' },
    },
  });
  const summaryStep = sim.steps.find(s => s.nodeId === 'build_summary');
  assert.deepEqual(summaryStep?.output, { orderName: '#1001', tier: 'vip' });
});

test('simulateSingleStep runs a single step against upstream pinData, ignores target pin by default, and reports untaken branches', async () => {
  const flow = {
    schema: 'archway.flows.definition.v1',
    slug: 'single-step-check',
    title: 'Single step check',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'shape',
        type: 'transform',
        input: {},
        fields: { greeting: { $expr: 'concat("hi ", trigger.name)' }, total: { $expr: 'trigger.amount' } },
      },
      {
        id: 'gate',
        type: 'branch',
        condition: { op: 'gt', path: 'steps.shape.output.total', value: 100 },
      },
      {
        id: 'vip_step',
        type: 'transform',
        input: {},
        fields: { label: 'VIP', from: { $expr: 'steps.shape.output.greeting' } },
      },
      {
        id: 'std_step',
        type: 'transform',
        input: {},
        fields: { label: 'STANDARD' },
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'shape' },
      { from: 'shape', port: 'out', to: 'gate' },
      { from: 'gate', port: 'true', to: 'vip_step' },
      { from: 'gate', port: 'false', to: 'std_step' },
    ],
    pinData: {
      start: { name: 'Ada', amount: 250 },
      vip_step: { label: 'OLD_STALE_PIN' },
    },
  };

  const vip = await simulateSingleStep(flow, 'vip_step', { strictKernelExpr: true });
  assert.equal(vip.ok, true);
  assert.equal(vip.status, 'succeeded');
  assert.equal(vip.executedExternalWrites, 0);
  assert.equal(vip.usedPinData, false);
  assert.deepEqual(vip.output, { label: 'VIP', from: 'hi Ada' });
  assert.ok(vip.inferredFields.some(f => f.path === 'label' && f.type === 'string'));
  assert.equal(vip.upstreamStepsExecuted, 2);

  const untaken = await simulateSingleStep(flow, 'std_step', { strictKernelExpr: true });
  assert.equal(untaken.ok, false);
  assert.equal(untaken.status, 'not_reached');
});

test('importN8nWorkflow preserves multi-condition IF, HTTP bodies/headers, Rust aggregate op, form/chat keys, branch passthrough $json, cycle order independence, and compiles array index paths via QuickJS helper', async () => {
  const wf = {
    name: 'Form Order Pipeline',
    nodes: [
      { name: 'Intake Form', type: 'n8n-nodes-base.formTrigger', parameters: { formTitle: 'Order Intake' }, position: [0, 0] },
      {
        name: 'Paid And High',
        type: 'n8n-nodes-base.if',
        position: [200, 0],
        parameters: {
          conditions: {
            combinator: 'and',
            conditions: [
              { leftValue: '={{ $json.amount }}', rightValue: 50, operator: { operation: 'gt' } },
              { leftValue: '={{ $json.status }}', rightValue: 'paid', operator: { operation: 'equals' } },
              { leftValue: '={{ $json.note }}', operator: { type: 'string', operation: 'notEmpty' } },
            ],
          },
        },
      },
      { name: 'Cool Down', type: 'n8n-nodes-base.wait', position: [300, 0], parameters: { amount: 5, unit: 'seconds' } },
      {
        name: 'Shape After IF',
        type: 'n8n-nodes-base.set',
        position: [400, 0],
        parameters: {
          assignments: {
            assignments: [
              { name: 'amountCopy', value: '={{ $json.amount }}' },
              { name: 'namedFromWait', value: '={{ $("Cool Down").item.json.amount }}' },
              { name: 'indexedVal', value: '={{ $json.items[0].name }}' },
              { name: 'unsupportedRuntime', value: '={{ $execution.id }}' },
            ],
          },
        },
      },
      {
        name: 'Send Order',
        type: 'n8n-nodes-base.httpRequest',
        position: [600, 0],
        parameters: {
          method: 'POST',
          url: 'https://ops.example.com/orders',
          sendHeaders: true,
          headerParameters: {
            parameters: [
              { name: 'X-Tenant-Hint', value: 'vip' },
              { name: 'Idempotency-Key', value: 'static-key-should-normalize' },
              { name: 'Authorization', value: 'Bearer raw_secret_value_123456' },
            ],
          },
          sendQuery: true,
          queryParameters: {
            parameters: [
              { name: 'source', value: 'n8n' },
              { name: 'api_key', value: 'sk_live_secret_12345' },
            ],
          },
          sendBody: true,
          jsonBody: '{"kind":"vip"}',
        },
      },
      {
        name: 'Count Rows',
        type: 'n8n-nodes-base.summarize',
        position: [800, 0],
        parameters: {
          fieldsToSummarize: { values: [{ aggregation: 'sum', field: 'amount' }] },
        },
      },
      { name: 'Orphan Node', type: 'n8n-nodes-base.noOp', position: [800, 200], parameters: {} },
    ],
    connections: {
      'Count Rows': { main: [[{ node: 'Paid And High', type: 'main', index: 0 }]] },
      'Intake Form': { main: [[{ node: 'Paid And High', type: 'main', index: 0 }]] },
      'Paid And High': { main: [[{ node: 'Cool Down', type: 'main', index: 0 }]] },
      'Cool Down': { main: [[{ node: 'Shape After IF', type: 'main', index: 0 }]] },
      'Shape After IF': { main: [[{ node: 'Send Order', type: 'main', index: 0 }]] },
      'Send Order': { main: [[{ node: 'Count Rows', type: 'main', index: 0 }]] },
    },
  };
  const imported = importN8nWorkflow(wf);
  assert.equal(imported.ok, true, JSON.stringify(imported.report.validation.findings));
  assert.equal(imported.report.droppedCycles, 1);
  assert.ok(imported.report.warnings.some(w => w.code === 'N8N_ORPHAN_SKIPPED'));
  assert.ok(imported.report.warnings.some(w => w.code === 'N8N_UNTRANSLATED_EXPRESSION'));
  assert.ok(imported.report.warnings.some(w => w.code === 'N8N_HTTP_SENSITIVE_FIELD_STRIPPED'));
  assert.ok(imported.report.warnings.some(w => w.code === 'N8N_HTTP_IDEMPOTENCY_HEADER_NORMALIZED'));

  const nodesById = new Map(imported.definition.nodes.map(n => [n.id, n]));
  assert.equal(nodesById.has('orphan_node'), false);
  const branch = nodesById.get('paid_and_high');
  assert.equal(branch.condition.op, 'and');
  assert.equal(branch.condition.children.length, 3);

  const shape = nodesById.get('shape_after_if');
  assert.deepEqual(shape.fields.amountCopy, { $expr: 'trigger.fields.amount' });
  assert.deepEqual(shape.fields.namedFromWait, { $expr: 'trigger.fields.amount' });
  assert.deepEqual(shape.fields.indexedVal, { $expr: 'steps.shape_after_if_expr.output.e0' });
  assert.equal(nodesById.get('shape_after_if_expr')?.type, 'code');
  assert.equal(typeof shape.fields.unsupportedRuntime, 'string');

  const httpNode = nodesById.get('send_order');
  assert.deepEqual(httpNode.headers, { 'X-Tenant-Hint': 'vip' });
  assert.equal(httpNode.query, undefined);
  assert.equal(httpNode.url, 'https://ops.example.com/orders?source=n8n');
  assert.deepEqual(httpNode.body, { kind: 'vip' });
  assert.ok(httpNode.idempotencyKey.$expr.includes('trigger.submissionId'));
  assert.ok(httpNode.idempotencyKey.$expr.includes('trigger.messageId'));

  const aggNode = nodesById.get('count_rows');
  assert.equal(aggNode.op, 'sum');
  assert.equal(aggNode.field, 'amount');
  assert.equal(aggNode.metrics, undefined);

  const simNonEmpty = await simulateFlowDryRun(imported.definition, {
    strictKernelExpr: true,
    triggerPayload: {
      type: 'form',
      submissionId: 'sub_1',
      fields: { amount: 120, status: 'paid', note: 'rush' },
    },
  });
  const shapeStep = simNonEmpty.steps.find(s => s.nodeId === 'shape_after_if');
  assert.equal(shapeStep?.output?.amountCopy, 120);
  assert.equal(shapeStep?.output?.namedFromWait, 120);

  const simEmptyString = await simulateFlowDryRun(imported.definition, {
    strictKernelExpr: true,
    triggerPayload: {
      type: 'form',
      submissionId: 'sub_2',
      fields: { amount: 120, status: 'paid', note: '' },
    },
  });
  assert.equal(simEmptyString.steps.find(s => s.nodeId === 'shape_after_if'), undefined);
});

test('importN8nWorkflow rejects dynamic IF right-hand expressions, compiles dynamic HTTP query values, rejects dynamic query keys, and flags unsupported aggregate ops', () => {
  const badIf = importN8nWorkflow({
    name: 'Dynamic IF',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} },
      {
        name: 'Compare Dynamic',
        type: 'n8n-nodes-base.if',
        parameters: {
          conditions: {
            conditions: [
              { leftValue: '={{ $json.amount }}', rightValue: '={{ $json.threshold }}', operator: { operation: 'gt' } },
            ],
          },
        },
      },
    ],
    connections: { Start: { main: [[{ node: 'Compare Dynamic', type: 'main', index: 0 }]] } },
  });
  assert.equal(badIf.ok, false);
  assert.ok(badIf.report.validation.findings.some(f => f.rule === 'N8N_BRANCH_CONDITION_UNSUPPORTED'));

  const dynQuery = importN8nWorkflow({
    name: 'Dynamic Query',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} },
      {
        name: 'Fetch',
        type: 'n8n-nodes-base.httpRequest',
        parameters: {
          method: 'GET',
          url: 'https://ops.example.com/search',
          sendQuery: true,
          queryParameters: { parameters: [{ name: 'q', value: '={{ $json.query }}' }] },
        },
      },
    ],
    connections: { Start: { main: [[{ node: 'Fetch', type: 'main', index: 0 }]] } },
  });
  assert.equal(dynQuery.ok, true, JSON.stringify(dynQuery.report.validation.findings));
  assert.equal(typeof dynQuery.definition.nodes[0].url?.$expr, 'string');
  assert.equal(
    evaluateKernelExpr(dynQuery.definition.nodes[0].url.$expr, { trigger: { query: 'shoes' } }),
    'https://ops.example.com/search?q=shoes',
  );

  const dynQueryKey = importN8nWorkflow({
    name: 'Dynamic Query Key',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} },
      {
        name: 'Fetch',
        type: 'n8n-nodes-base.httpRequest',
        parameters: {
          method: 'GET',
          url: 'https://ops.example.com/search',
          sendQuery: true,
          queryParameters: { parameters: [{ name: '={{ $json.key }}', value: '1' }] },
        },
      },
    ],
    connections: { Start: { main: [[{ node: 'Fetch', type: 'main', index: 0 }]] } },
  });
  assert.equal(dynQueryKey.ok, false);
  assert.ok(dynQueryKey.report.validation.findings.some(f => f.rule === 'N8N_HTTP_QUERY_UNSUPPORTED'));

  const unsupportedAgg = importN8nWorkflow({
    name: 'Avg Summarize',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} },
      {
        name: 'Avg Price',
        type: 'n8n-nodes-base.summarize',
        parameters: {
          fieldsToSummarize: { values: [{ aggregation: 'average', field: 'price' }] },
        },
      },
    ],
    connections: { Start: { main: [[{ node: 'Avg Price', type: 'main', index: 0 }]] } },
  });
  assert.equal(unsupportedAgg.ok, true);
  assert.equal(unsupportedAgg.definition.nodes[0].type, 'noop');
  assert.ok(unsupportedAgg.report.warnings.some(w => w.code === 'N8N_AGGREGATE_UNSUPPORTED'));
});

test('simulateSingleStep isolates unrelated sibling branches and supports inline for_each body targets', async () => {
  const siblingFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'sibling-isolation',
    title: 'Sibling isolation',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'a_fail', type: 'stop_and_error', message: 'unrelated failure' },
      { id: 'z_target', type: 'transform', input: {}, fields: { value: { $expr: 'trigger.x' } } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'a_fail' },
      { from: 'start', port: 'out', to: 'z_target' },
    ],
    pinData: { start: { x: 42 } },
  };
  const siblingRes = await simulateSingleStep(siblingFlow, 'z_target', { strictKernelExpr: true });
  assert.equal(siblingRes.ok, true, siblingRes.error);
  assert.deepEqual(siblingRes.output, { value: 42 });
  assert.equal(siblingRes.upstreamStepsExecuted, 0);

  const inlineLoopFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'inline-loop-step',
    title: 'Inline loop step',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'loop_items',
        type: 'for_each',
        items: { $expr: 'trigger.items' },
        body: {
          nodes: [
            { id: 'inner_shape', type: 'transform', input: {}, fields: { item: { $expr: 'loop.item' } } },
            { id: 'inner_next', type: 'noop' },
          ],
          edges: [{ from: 'inner_shape', port: 'out', to: 'inner_next' }],
        },
      },
      { id: 'after', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'loop_items' },
      { from: 'loop_items', port: 'after_loop', to: 'after' },
    ],
    pinData: { start: { items: ['alpha', 'beta'] } },
  };
  const inlineRes = await simulateSingleStep(inlineLoopFlow, 'inner_shape', { strictKernelExpr: true });
  assert.equal(inlineRes.ok, true, inlineRes.error);
  assert.deepEqual(inlineRes.output, { item: 'alpha' });
  assert.equal(inlineRes.upstreamStepsExecuted, 0);
});

test('importN8nWorkflow blocks disabled/orphan execution, URL secrets, dynamic/json queries, legacy date/case-insensitive IF, unsupported schedules, and resolves collisions/aggregates/Postmark keys', async () => {
  const disabledAndOrphan = importN8nWorkflow({
    name: 'Disabled And Orphan Guard',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} },
      { name: 'Disabled Connected Post', type: 'n8n-nodes-base.httpRequest', disabled: true, parameters: { method: 'POST', url: 'https://ops.example.com/a' } },
      { name: 'Disabled Orphan Post', type: 'n8n-nodes-base.httpRequest', disabled: true, parameters: { method: 'POST', url: 'https://ops.example.com/b' } },
    ],
    connections: { Start: { main: [[{ node: 'Disabled Connected Post', type: 'main', index: 0 }]] } },
  });
  assert.equal(disabledAndOrphan.ok, true);
  assert.equal(disabledAndOrphan.definition.nodes.length, 1);
  assert.equal(disabledAndOrphan.definition.nodes[0].type, 'noop');
  assert.ok(disabledAndOrphan.report.warnings.some(w => w.code === 'N8N_DISABLED_NODE'));
  assert.ok(disabledAndOrphan.report.warnings.some(w => w.code === 'N8N_ORPHAN_SKIPPED'));

  const urlCreds = importN8nWorkflow({
    name: 'URL Secret Strip',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} },
      { name: 'Fetch', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'GET', url: 'https://user:pass@ops.example.com/items?api_key=example-value&page=2' } },
    ],
    connections: { Start: { main: [[{ node: 'Fetch', type: 'main', index: 0 }]] } },
  });
  assert.equal(urlCreds.ok, true);
  assert.equal(urlCreds.definition.nodes[0].url, 'https://ops.example.com/items?page=2');
  assert.ok(urlCreds.report.strippedCredentials >= 2);

  const computedQuery = importN8nWorkflow({
    name: 'Computed Dynamic Query',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} },
      {
        name: 'Fetch',
        type: 'n8n-nodes-base.httpRequest',
        parameters: {
          method: 'GET',
          url: 'https://ops.example.com/items',
          sendQuery: true,
          queryParameters: { parameters: [{ name: 'page', value: '={{ $json.page + 1 }}' }] },
        },
      },
    ],
    connections: { Start: { main: [[{ node: 'Fetch', type: 'main', index: 0 }]] } },
  });
  assert.equal(computedQuery.ok, true, JSON.stringify(computedQuery.report.validation.findings));
  assert.equal(computedQuery.definition.nodes.some(n => n.id === 'fetch_expr' && n.type === 'code'), true);
  const fetchUrlExpr = computedQuery.definition.nodes.find(n => n.id === 'fetch')?.url?.$expr;
  assert.equal(typeof fetchUrlExpr, 'string');
  assert.equal(
    evaluateKernelExpr(fetchUrlExpr, { trigger: { page: 2 }, steps: { fetch_expr: { output: { e0: 3 } } } }),
    'https://ops.example.com/items?page=3',
  );

  for (const queryParams of [
    { sendQuery: true, queryParameters: { parameters: [{ name: '={{ $json.key }}', value: '1' }] } },
    { sendQuery: true, specifyQuery: 'json', jsonQuery: '={{ $json }}' },
  ]) {
    const res = importN8nWorkflow({
      name: 'Bad Query',
      nodes: [
        { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} },
        { name: 'Fetch', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'GET', url: 'https://ops.example.com/items', ...queryParams } },
      ],
      connections: { Start: { main: [[{ node: 'Fetch', type: 'main', index: 0 }]] } },
    });
    assert.equal(res.ok, false);
    assert.ok(res.report.validation.findings.some(f => f.rule === 'N8N_HTTP_QUERY_UNSUPPORTED'));
  }

  const legacyDateIf = importN8nWorkflow({
    name: 'Legacy Date IF',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} },
      { name: 'Check Date', type: 'n8n-nodes-base.if', parameters: { conditions: { dateTime: [{ value1: '={{ $json.at }}', value2: '2026-01-01', operation: 'after' }] } } },
    ],
    connections: { Start: { main: [[{ node: 'Check Date', type: 'main', index: 0 }]] } },
  });
  assert.equal(legacyDateIf.ok, false);
  assert.ok(legacyDateIf.report.validation.findings.some(f => f.rule === 'N8N_BRANCH_CONDITION_UNSUPPORTED'));

  const ciEqIf = importN8nWorkflow({
    name: 'CI Eq IF',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} },
      {
        name: 'Check CI',
        type: 'n8n-nodes-base.if',
        parameters: {
          conditions: {
            options: { caseSensitive: false },
            conditions: [{ leftValue: '={{ $json.code }}', rightValue: 'VIP', operator: { type: 'string', operation: 'equals' } }],
          },
        },
      },
    ],
    connections: { Start: { main: [[{ node: 'Check CI', type: 'main', index: 0 }]] } },
  });
  assert.equal(ciEqIf.ok, false);
  assert.ok(ciEqIf.report.validation.findings.some(f => f.rule === 'N8N_BRANCH_CONDITION_UNSUPPORTED'));

  const weeklySchedule = importN8nWorkflow({
    name: 'Weekly Digest',
    nodes: [
      { name: 'Weekly', type: 'n8n-nodes-base.scheduleTrigger', parameters: { rule: { interval: [{ field: 'weeks', triggerAtDay: [1], triggerAtHour: 8, triggerAtMinute: 30 }] } } },
      { name: 'Done', type: 'n8n-nodes-base.noOp', parameters: {} },
    ],
    connections: { Weekly: { main: [[{ node: 'Done', type: 'main', index: 0 }]] } },
  });
  assert.equal(weeklySchedule.ok, true);
  assert.equal(weeklySchedule.definition.trigger.cron, '30 8 * * 1');

  const secondsSchedule = importN8nWorkflow({
    name: 'Subminute Schedule',
    nodes: [
      { name: 'Fast', type: 'n8n-nodes-base.scheduleTrigger', parameters: { rule: { interval: [{ field: 'seconds', secondsInterval: 10 }] } } },
      { name: 'Done', type: 'n8n-nodes-base.noOp', parameters: {} },
    ],
    connections: { Fast: { main: [[{ node: 'Done', type: 'main', index: 0 }]] } },
  });
  assert.equal(secondsSchedule.ok, false);
  assert.ok(secondsSchedule.report.validation.findings.some(f => f.rule === 'N8N_SCHEDULE_UNSUPPORTED'));

  const collisionForm = importN8nWorkflow({
    name: 'Form Metadata Collision',
    nodes: [
      { name: 'Intake', type: 'n8n-nodes-base.formTrigger', parameters: { formFields: { values: [{ fieldLabel: 'metadata', fieldType: 'text' }] } } },
      { name: 'Copy', type: 'n8n-nodes-base.set', parameters: { assignments: { assignments: [{ name: 'val', value: '={{ $json.metadata }}' }] } } },
    ],
    connections: { Intake: { main: [[{ node: 'Copy', type: 'main', index: 0 }]] } },
  });
  assert.equal(collisionForm.ok, true);
  assert.deepEqual(collisionForm.definition.nodes[0].fields.val, { $expr: 'trigger.fields.metadata' });

  const collisionProvider = importN8nWorkflow({
    name: 'Provider Field Collision',
    nodes: [
      { name: 'Postmark In', type: 'n8n-nodes-base.postmarkTrigger', parameters: {} },
      { name: 'Copy', type: 'n8n-nodes-base.set', parameters: { assignments: { assignments: [{ name: 'prov', value: '={{ $json.provider }}' }] } } },
      { name: 'Forward', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'POST', url: 'https://ops.example.com/hook' } },
    ],
    connections: {
      'Postmark In': { main: [[{ node: 'Copy', type: 'main', index: 0 }]] },
      Copy: { main: [[{ node: 'Forward', type: 'main', index: 0 }]] },
    },
  });
  assert.equal(collisionProvider.ok, true);
  assert.deepEqual(collisionProvider.definition.nodes[0].fields.prov, { $expr: 'trigger.payload.provider' });
  assert.ok(collisionProvider.definition.nodes[1].idempotencyKey.$expr.includes('trigger.receivedAt'));

  const sumWorkflow = importN8nWorkflow({
    name: 'Summarize Downstream Ref',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} },
      { name: 'Sum Prices', type: 'n8n-nodes-base.summarize', parameters: { fieldsToSummarize: { values: [{ aggregation: 'sum', field: 'price' }] } } },
      { name: 'Read Sum', type: 'n8n-nodes-base.set', parameters: { assignments: { assignments: [{ name: 'total', value: '={{ $json.sum_price }}' }] } } },
    ],
    connections: {
      Start: { main: [[{ node: 'Sum Prices', type: 'main', index: 0 }]] },
      'Sum Prices': { main: [[{ node: 'Read Sum', type: 'main', index: 0 }]] },
    },
  });
  assert.equal(sumWorkflow.ok, true);
  const sumSim = await simulateFlowDryRun(sumWorkflow.definition, {
    strictKernelExpr: true,
    triggerPayload: [{ price: 2 }, { price: 3 }],
  });
  assert.deepEqual(sumSim.steps.find(s => s.nodeId === 'read_sum')?.output, { total: 5 });

  const fallbackAggPassthrough = importN8nWorkflow({
    name: 'Fallback Aggregate Passthrough',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} },
      { name: 'Avg', type: 'n8n-nodes-base.summarize', parameters: { fieldsToSummarize: { values: [{ aggregation: 'average', field: 'price' }] } } },
      { name: 'After', type: 'n8n-nodes-base.set', parameters: { assignments: { assignments: [{ name: 'val', value: '={{ $("Avg").item.json.amount }}' }] } } },
    ],
    connections: {
      Start: { main: [[{ node: 'Avg', type: 'main', index: 0 }]] },
      Avg: { main: [[{ node: 'After', type: 'main', index: 0 }]] },
    },
  });
  assert.equal(fallbackAggPassthrough.ok, true);
  assert.deepEqual(fallbackAggPassthrough.definition.nodes[1].fields.val, { $expr: 'trigger.amount' });
});

test('simulateSingleStep handles n_of merges cleanly and stops after first inline loop iteration', async () => {
  const nOfFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'single-step-n-of',
    title: 'Single step n_of',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'fork', type: 'parallel', branches: ['a', 'b', 'c'] },
      { id: 'branch_a', type: 'stop_and_error', message: 'a failed' },
      { id: 'branch_b', type: 'transform', input: {}, fields: { v: 'b' } },
      { id: 'branch_c', type: 'transform', input: {}, fields: { v: 'c' } },
      { id: 'join', type: 'merge', mode: 'n_of', n: 2 },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fork' },
      { from: 'fork', port: 'a', to: 'branch_a' },
      { from: 'fork', port: 'b', to: 'branch_b' },
      { from: 'fork', port: 'c', to: 'branch_c' },
      { from: 'branch_a', port: 'out', to: 'join' },
      { from: 'branch_b', port: 'out', to: 'join' },
      { from: 'branch_c', port: 'out', to: 'join' },
    ],
  };
  const cRes = await simulateSingleStep(nOfFlow, 'branch_c', { strictKernelExpr: true });
  assert.equal(cRes.ok, true, cRes.error);
  assert.deepEqual(cRes.output, { v: 'c' });

  const firstIterOnlyFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'inline-first-iter-only',
    title: 'Inline first iter only',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'loop_items',
        type: 'for_each',
        items: { $expr: 'trigger.items' },
        body: {
          nodes: [
            { id: 'gate', type: 'branch', condition: { op: 'eq', path: 'loop.item', value: 'second' } },
            { id: 'hit', type: 'transform', input: {}, fields: { item: { $expr: 'loop.item' } } },
          ],
          edges: [{ from: 'gate', port: 'true', to: 'hit' }],
        },
      },
      { id: 'after', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'loop_items' },
      { from: 'loop_items', port: 'after_loop', to: 'after' },
    ],
    pinData: { start: { items: ['first', 'second'] } },
  };
  const iterRes = await simulateSingleStep(firstIterOnlyFlow, 'hit', { strictKernelExpr: true });
  assert.equal(iterRes.ok, false);
  assert.equal(iterRes.status, 'not_reached');

  const nestedEdgeLoopInInline = {
    schema: 'archway.flows.definition.v1',
    slug: 'nested-edge-in-inline-loop',
    title: 'Nested edge loop inside inline loop',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'outer_loop',
        type: 'for_each',
        items: { $expr: 'trigger.groups' },
        body: {
          nodes: [
            { id: 'inner_loop', type: 'for_each', items: { $expr: 'loop.item' } },
            { id: 'inner_gate', type: 'branch', condition: { op: 'eq', path: 'loop.item', value: 'second' } },
            { id: 'inner_hit', type: 'transform', input: {}, fields: { val: { $expr: 'loop.item' } } },
            { id: 'inner_done', type: 'noop' },
          ],
          edges: [
            { from: 'inner_loop', port: 'item', to: 'inner_gate' },
            { from: 'inner_gate', port: 'true', to: 'inner_hit' },
            { from: 'inner_loop', port: 'after_loop', to: 'inner_done' },
          ],
        },
      },
      { id: 'done', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'outer_loop' },
      { from: 'outer_loop', port: 'after_loop', to: 'done' },
    ],
    pinData: { start: { groups: [['first', 'second']] } },
  };
  const nestedRes = await simulateSingleStep(nestedEdgeLoopInInline, 'inner_hit', { strictKernelExpr: true });
  assert.equal(nestedRes.ok, false);
  assert.equal(nestedRes.status, 'not_reached');
});

test('importN8nWorkflow blocks disabled triggers, inline URL query templates, invalid monthly schedules, redacts untranslated secrets, and maps nested aggregate leaf keys and Sunday midnight defaults', async () => {
  const disabledTrigger = importN8nWorkflow({
    name: 'Disabled Trigger Flow',
    nodes: [
      { name: 'Disabled Weekly', type: 'n8n-nodes-base.scheduleTrigger', disabled: true, parameters: { rule: { interval: [{ field: 'weeks' }] } } },
      { name: 'Post', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'POST', url: 'https://ops.example.com/run' } },
    ],
    connections: { 'Disabled Weekly': { main: [[{ node: 'Post', type: 'main', index: 0 }]] } },
  });
  assert.equal(disabledTrigger.ok, false);
  assert.ok(disabledTrigger.report.validation.findings.some(f => f.rule === 'N8N_DISABLED_TRIGGER'));

  const inlineUrlTemplate = importN8nWorkflow({
    name: 'Inline Query Template',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} },
      { name: 'Fetch', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'GET', url: '=https://example.org/?page={{ $json.page }}&passphrase=secret' } },
    ],
    connections: { Start: { main: [[{ node: 'Fetch', type: 'main', index: 0 }]] } },
  });
  assert.equal(inlineUrlTemplate.ok, false);
  assert.ok(inlineUrlTemplate.report.validation.findings.some(f => f.rule === 'N8N_HTTP_QUERY_UNSUPPORTED'));
  assert.equal(inlineUrlTemplate.report.warnings.some(w => w.message.includes('passphrase=secret')), false);

  const passphraseQuery = importN8nWorkflow({
    name: 'Passphrase Strip',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} },
      {
        name: 'Fetch',
        type: 'n8n-nodes-base.httpRequest',
        parameters: {
          method: 'POST',
          url: '=https://ops.example.com/items?passphrase=topsecret&ok=1',
          sendBody: true,
          jsonBody: '{"access_key":"dummy","kind":"ok"}',
        },
      },
    ],
    connections: { Start: { main: [[{ node: 'Fetch', type: 'main', index: 0 }]] } },
  });
  assert.equal(passphraseQuery.ok, true);
  assert.equal(passphraseQuery.definition.nodes[0].url, 'https://ops.example.com/items?ok=1');
  assert.equal(passphraseQuery.definition.nodes[0].body, undefined);

  let deepBody = { access_key: 'deep-secret' };
  for (let i = 0; i < 66; i++) deepBody = { nested: deepBody };
  const deepSecretRes = importN8nWorkflow({
    name: 'Deep Body Secret',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} },
      { name: 'Post', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'POST', url: 'https://ops.example.com/deep', sendBody: true, jsonBody: JSON.stringify(deepBody) } },
    ],
    connections: { Start: { main: [[{ node: 'Post', type: 'main', index: 0 }]] } },
  });
  assert.equal(deepSecretRes.ok, true);
  assert.equal(deepSecretRes.definition.nodes[0].body, undefined);
  assert.ok(deepSecretRes.report.warnings.some(w => w.code === 'N8N_HTTP_SENSITIVE_FIELD_STRIPPED'));

  const unsupportedExprUrl = importN8nWorkflow({
    name: 'Unsupported Expr URL',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} },
      { name: 'Fetch', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'GET', url: '=$unsupported' } },
    ],
    connections: { Start: { main: [[{ node: 'Fetch', type: 'main', index: 0 }]] } },
  });
  assert.equal(unsupportedExprUrl.ok, false);
  assert.ok(unsupportedExprUrl.report.validation.findings.some(f => f.rule === 'N8N_HTTP_URL_UNSUPPORTED'));

  const badRawCron = importN8nWorkflow({
    name: 'Bad Raw Cron',
    nodes: [
      { name: 'Cron', type: 'n8n-nodes-base.scheduleTrigger', parameters: { cronExpression: '0 0 32 * *' } },
      { name: 'Done', type: 'n8n-nodes-base.noOp', parameters: {} },
    ],
    connections: { Cron: { main: [[{ node: 'Done', type: 'main', index: 0 }]] } },
  });
  assert.equal(badRawCron.ok, false);
  assert.ok(badRawCron.report.validation.findings.some(f => f.rule === 'N8N_SCHEDULE_UNSUPPORTED'));

  const weeklyDefault = importN8nWorkflow({
    name: 'Weekly Default',
    nodes: [
      { name: 'Weekly', type: 'n8n-nodes-base.scheduleTrigger', parameters: { rule: { interval: [{ field: 'weeks' }] } } },
      { name: 'Done', type: 'n8n-nodes-base.noOp', parameters: {} },
    ],
    connections: { Weekly: { main: [[{ node: 'Done', type: 'main', index: 0 }]] } },
  });
  assert.equal(weeklyDefault.ok, true);
  assert.equal(weeklyDefault.definition.trigger.cron, '0 0 * * 0');

  const badMonthDay = importN8nWorkflow({
    name: 'Bad Monthly Day',
    nodes: [
      { name: 'Monthly', type: 'n8n-nodes-base.scheduleTrigger', parameters: { rule: { interval: [{ field: 'months', triggerAtDayOfMonth: 32 }] } } },
      { name: 'Done', type: 'n8n-nodes-base.noOp', parameters: {} },
    ],
    connections: { Monthly: { main: [[{ node: 'Done', type: 'main', index: 0 }]] } },
  });
  assert.equal(badMonthDay.ok, false);
  assert.ok(badMonthDay.report.validation.findings.some(f => f.rule === 'N8N_SCHEDULE_UNSUPPORTED'));

  const nestedAgg = importN8nWorkflow({
    name: 'Nested Field Aggregate',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} },
      {
        name: 'Collect Prices',
        type: 'n8n-nodes-base.aggregate',
        parameters: {
          aggregate: 'aggregateIndividualFields',
          fieldsToAggregate: { fieldToAggregate: [{ fieldToAggregate: 'line.price' }] },
        },
      },
      {
        name: 'Read Prices',
        type: 'n8n-nodes-base.set',
        parameters: { assignments: { assignments: [{ name: 'prices', value: '={{ $json.price }}' }] } },
      },
    ],
    connections: {
      Start: { main: [[{ node: 'Collect Prices', type: 'main', index: 0 }]] },
      'Collect Prices': { main: [[{ node: 'Read Prices', type: 'main', index: 0 }]] },
    },
  });
  assert.equal(nestedAgg.ok, true);
  const aggSim = await simulateFlowDryRun(nestedAgg.definition, {
    strictKernelExpr: true,
    triggerPayload: [{ line: { price: 1 } }, { line: { price: 2 } }],
  });
  assert.deepEqual(aggSim.steps.find(s => s.nodeId === 'read_prices')?.output, { prices: [1, 2] });
});

test('simulateSingleStep stops immediately on parallel forks and first for_each iteration', async () => {
  const parallelFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'single-step-parallel',
    title: 'Parallel single step',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'fork', type: 'parallel', branches: ['a', 'b'] },
      { id: 'branch_a', type: 'transform', input: {}, fields: { branch: 'a' } },
      { id: 'branch_b', type: 'transform', input: {}, fields: { branch: 'b' } },
      { id: 'join', type: 'merge', mode: 'wait_all_reachable' },
      { id: 'after', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fork' },
      { from: 'fork', port: 'a', to: 'branch_a' },
      { from: 'fork', port: 'b', to: 'branch_b' },
      { from: 'branch_a', port: 'out', to: 'join' },
      { from: 'branch_b', port: 'out', to: 'join' },
      { from: 'join', port: 'out', to: 'after' },
    ],
  };
  const forkRes = await simulateSingleStep(parallelFlow, 'fork', { strictKernelExpr: true });
  assert.equal(forkRes.ok, true);
  assert.equal(forkRes.upstreamStepsExecuted, 0);

  const loopFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'single-step-loop',
    title: 'Loop single step',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'each_item', type: 'for_each', items: { $expr: 'trigger.items' } },
      { id: 'body_step', type: 'transform', input: {}, fields: { val: { $expr: 'loop.item' } } },
      { id: 'done', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'each_item' },
      { from: 'each_item', port: 'item', to: 'body_step' },
      { from: 'each_item', port: 'after_loop', to: 'done' },
    ],
    pinData: { start: { items: ['first', 'second', 'third'] } },
  };
  const loopRes = await simulateSingleStep(loopFlow, 'body_step', { strictKernelExpr: true });
  assert.equal(loopRes.ok, true);
  assert.deepEqual(loopRes.output, { val: 'first' });
  assert.equal(loopRes.upstreamStepsExecuted, 0);
});
