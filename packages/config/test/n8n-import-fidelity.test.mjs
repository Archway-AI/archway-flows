import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyN8nCredentialMappings,
  evaluateKernelExpr,
  findUnresolvedMigrationBlockers,
  importN8nWorkflow,
  simulateFlowDryRun,
  validateFlowDefinition,
} from '../dist/index.js';
import { evaluateExpr, validateFlow } from '../../kernel-wasm/dist/index.js';

const main = (...outputs) => ({ main: outputs.map(group => group.map(node => ({ node, type: 'main', index: 0 }))) });
const manual = { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} };
const noop = name => ({ name, type: 'n8n-nodes-base.noOp', parameters: {} });

function runGeneratedHelperCode(node, input) {
  const source = String(node.code ?? '').replace(/export\s+default\s+function\s+run\s*\(/, 'function run(');
  const fn = new Function('input', `${source}\nreturn run(input);`);
  return fn(input);
}

async function assertStrictAndWasmParity(result) {
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const ts = validateFlowDefinition(result.definition, { strict: true });
  assert.deepEqual(
    ts.findings.filter(f => f.severity === 'error'),
    [],
    JSON.stringify(ts.findings),
  );
  const wasm = await validateFlow(result.definition);
  assert.deepEqual(wasm.errors, [], JSON.stringify(wasm.errors));
  assert.equal(wasm.valid, true);
}

test('set node preserves v1/v2 values, v3 assignments, raw JSON mode, and includeOtherFields without dummy output', async () => {
  const v1Preserve = importN8nWorkflow({
    name: 'Set V1 Preserve',
    nodes: [
      manual,
      {
        name: 'Enrich Order',
        type: 'n8n-nodes-base.set',
        typeVersion: 2,
        parameters: {
          keepOnlySet: false,
          values: {
            string: [{ name: 'tag', value: '={{ $json.tier }}' }],
            number: [{ name: 'priority', value: '3' }],
            boolean: [{ name: 'vip', value: 'true' }],
          },
        },
      },
    ],
    connections: { Start: main(['Enrich Order']) },
  });
  await assertStrictAndWasmParity(v1Preserve);
  const simV1 = await simulateFlowDryRun(v1Preserve.definition, {
    strictKernelExpr: true,
    triggerPayload: { orderId: 'ord_1', tier: 'gold' },
  });
  assert.equal(simV1.ok, true, simV1.error);
  assert.deepEqual(simV1.steps[0].output, {
    orderId: 'ord_1',
    tier: 'gold',
    tag: 'gold',
    priority: 3,
    vip: true,
  });

  const v1DropOthers = importN8nWorkflow({
    name: 'Set V1 KeepOnly',
    nodes: [
      manual,
      {
        name: 'Only Tag',
        type: 'n8n-nodes-base.set',
        typeVersion: 2,
        parameters: {
          keepOnlySet: true,
          values: { string: [{ name: 'tag', value: '={{ $json.tier }}' }] },
        },
      },
    ],
    connections: { Start: main(['Only Tag']) },
  });
  await assertStrictAndWasmParity(v1DropOthers);
  const simDrop = await simulateFlowDryRun(v1DropOthers.definition, {
    strictKernelExpr: true,
    triggerPayload: { orderId: 'ord_1', tier: 'gold' },
  });
  assert.deepEqual(simDrop.steps[0].output, { tag: 'gold' });

  const v3Except = importN8nWorkflow({
    name: 'Set V3 Include Except',
    nodes: [
      manual,
      {
        name: 'Shape V3',
        type: 'n8n-nodes-base.set',
        typeVersion: 3,
        parameters: {
          includeOtherFields: true,
          include: 'except',
          excludeFields: 'scratch',
          assignments: {
            assignments: [
              { name: 'status', value: 'ready', type: 'string' },
              { name: 'meta', value: '{"channel":"web"}', type: 'object' },
            ],
          },
        },
      },
    ],
    connections: { Start: main(['Shape V3']) },
  });
  await assertStrictAndWasmParity(v3Except);
  const simV3 = await simulateFlowDryRun(v3Except.definition, {
    strictKernelExpr: true,
    triggerPayload: { orderId: 'ord_9', scratch: 'drop-me' },
  });
  assert.deepEqual(simV3.steps[0].output, {
    orderId: 'ord_9',
    status: 'ready',
    meta: { channel: 'web' },
  });

  const v3Raw = importN8nWorkflow({
    name: 'Set V3 Raw JSON',
    nodes: [
      manual,
      {
        name: 'Raw Payload',
        type: 'n8n-nodes-base.set',
        typeVersion: 3,
        parameters: {
          mode: 'raw',
          jsonOutput: '{"sku":"{{ $json.sku }}","totalCents":{{ $json.total * 100 }}}',
        },
      },
    ],
    connections: { Start: main(['Raw Payload']) },
  });
  await assertStrictAndWasmParity(v3Raw);
  const simRaw = await simulateFlowDryRun(v3Raw.definition, {
    strictKernelExpr: true,
    triggerPayload: { sku: 'SKU-42', total: 19.95 },
    codeEvaluator: runGeneratedHelperCode,
  });
  assert.equal(simRaw.ok, true, simRaw.error);
  const rawStep = simRaw.steps.find(s => s.nodeId === 'raw_payload');
  assert.deepEqual(rawStep?.output, { sku: 'SKU-42', totalCents: 1995 });

  const emptySet = importN8nWorkflow({
    name: 'Empty Set',
    nodes: [manual, { name: 'Blank', type: 'n8n-nodes-base.set', parameters: {} }],
    connections: { Start: main(['Blank']) },
  });
  await assertStrictAndWasmParity(emptySet);
  assert.deepEqual(emptySet.definition.nodes[0].fields, {});
  assert.ok(emptySet.report.warnings.some(w => w.code === 'N8N_SET_EMPTY'));
});

test('sort, removeduplicates, comparedatasets, and merge translate real keys/modes and block unsupported modes honestly', async () => {
  const sortRes = importN8nWorkflow({
    name: 'Multi Key Sort',
    nodes: [
      manual,
      {
        name: 'Sort Orders',
        type: 'n8n-nodes-base.sort',
        parameters: {
          sortFieldsUi: {
            sortField: [
              { fieldName: 'priority', order: 'descending' },
              { fieldName: 'sku', order: 'ascending' },
            ],
          },
        },
      },
    ],
    connections: { Start: main(['Sort Orders']) },
  });
  await assertStrictAndWasmParity(sortRes);
  assert.deepEqual(sortRes.definition.nodes[0].keys, [
    { field: 'priority', direction: 'desc' },
    { field: 'sku', direction: 'asc' },
  ]);
  const simSort = await simulateFlowDryRun(sortRes.definition, {
    strictKernelExpr: true,
    triggerPayload: [
      { priority: 1, sku: 'B' },
      { priority: 2, sku: 'C' },
      { priority: 2, sku: 'A' },
    ],
  });
  assert.deepEqual(simSort.steps[0].output, [
    { priority: 2, sku: 'A' },
    { priority: 2, sku: 'C' },
    { priority: 1, sku: 'B' },
  ]);

  const badSort = importN8nWorkflow({
    name: 'Random Sort',
    nodes: [manual, { name: 'Shuffle', type: 'n8n-nodes-base.sort', parameters: { type: 'random' } }],
    connections: { Start: main(['Shuffle']) },
  });
  assert.equal(badSort.ok, false);
  assert.ok(badSort.report.validation.findings.some(f => f.rule === 'N8N_SORT_UNSUPPORTED'));

  const dedupeAll = importN8nWorkflow({
    name: 'Dedupe All Fields',
    nodes: [
      manual,
      { name: 'Unique Rows', type: 'n8n-nodes-base.removeDuplicates', parameters: { compare: 'allFields' } },
    ],
    connections: { Start: main(['Unique Rows']) },
  });
  await assertStrictAndWasmParity(dedupeAll);
  const simDedupeAll = await simulateFlowDryRun(dedupeAll.definition, {
    strictKernelExpr: true,
    triggerPayload: [
      { a: 1, b: 2 },
      { b: 2, a: 1 },
      { a: 1, b: 3 },
    ],
  });
  assert.equal(simDedupeAll.steps[0].output.length, 2);

  const dedupeSelected = importN8nWorkflow({
    name: 'Dedupe Composite',
    nodes: [
      manual,
      {
        name: 'Unique Pair',
        type: 'n8n-nodes-base.removeDuplicates',
        parameters: { compare: 'selectedFields', fieldsToCompare: 'customer, sku' },
      },
    ],
    connections: { Start: main(['Unique Pair']) },
  });
  await assertStrictAndWasmParity(dedupeSelected);
  const simDedupeComposite = await simulateFlowDryRun(dedupeSelected.definition, {
    strictKernelExpr: true,
    triggerPayload: [
      { customer: 'a', sku: 'bc', n: 1 },
      { customer: 'ab', sku: 'c', n: 2 },
      { customer: 'a', sku: 'bc', n: 3 },
    ],
  });
  assert.deepEqual(
    simDedupeComposite.steps[0].output.map(r => r.n),
    [1, 2],
  );

  const badDedupe = importN8nWorkflow({
    name: 'Dedupe Missing Fields',
    nodes: [
      manual,
      { name: 'Broken Dedupe', type: 'n8n-nodes-base.removeDuplicates', parameters: { compare: 'selectedFields' } },
    ],
    connections: { Start: main(['Broken Dedupe']) },
  });
  assert.equal(badDedupe.ok, false);
  assert.ok(badDedupe.report.validation.findings.some(f => f.rule === 'N8N_DEDUPE_UNSUPPORTED'));

  const cmpRes = importN8nWorkflow({
    name: 'Compare By SKU',
    nodes: [
      manual,
      { name: 'Left', type: 'n8n-nodes-base.set', parameters: { assignments: { assignments: [{ name: 'rows', value: '={{ $json.left }}' }] } } },
      { name: 'Right', type: 'n8n-nodes-base.set', parameters: { assignments: { assignments: [{ name: 'rows', value: '={{ $json.right }}' }] } } },
      {
        name: 'Diff Catalog',
        type: 'n8n-nodes-base.compareDatasets',
        parameters: { mergeByFields: { values: [{ field1: 'sku', field2: 'sku' }] } },
      },
    ],
    connections: {
      Start: main(['Left', 'Right']),
      Left: main(['Diff Catalog']),
      Right: main(['Diff Catalog']),
    },
  });
  const cmpNode = cmpRes.definition.nodes.find(n => n.id === 'diff_catalog');
  assert.equal(cmpNode?.type, 'compare_datasets');
  assert.equal(cmpNode?.keyField, 'sku');

  const mergeCombine = importN8nWorkflow({
    name: 'Merge Combine',
    nodes: [
      manual,
      noop('Branch A'),
      noop('Branch B'),
      {
        name: 'Join Orders',
        type: 'n8n-nodes-base.merge',
        parameters: {
          mode: 'combine',
          combineBy: 'combineByFields',
          mergeByFields: { values: [{ field1: 'order_id', field2: 'order_id' }] },
        },
      },
    ],
    connections: {
      Start: main(['Branch A', 'Branch B']),
      'Branch A': main(['Join Orders']),
      'Branch B': main(['Join Orders']),
    },
  });
  await assertStrictAndWasmParity(mergeCombine);
  const joinNode = mergeCombine.definition.nodes.find(n => n.id === 'join_orders');
  assert.equal(joinNode?.mode, 'join_by_key');
  assert.equal(joinNode?.joinKey, 'order_id');

  const mergeChoose = importN8nWorkflow({
    name: 'Merge Choose Branch',
    nodes: [
      manual,
      noop('Branch A'),
      noop('Branch B'),
      { name: 'Pick First', type: 'n8n-nodes-base.merge', parameters: { mode: 'chooseBranch' } },
    ],
    connections: {
      Start: main(['Branch A', 'Branch B']),
      'Branch A': main(['Pick First']),
      'Branch B': main(['Pick First']),
    },
  });
  await assertStrictAndWasmParity(mergeChoose);
  assert.equal(mergeChoose.definition.nodes.find(n => n.id === 'pick_first')?.mode, 'first_completed');

  const mergeSql = importN8nWorkflow({
    name: 'Merge SQL',
    nodes: [
      manual,
      noop('Branch A'),
      noop('Branch B'),
      { name: 'SQL Join', type: 'n8n-nodes-base.merge', parameters: { mode: 'sqlQuery', query: 'SELECT * FROM input1' } },
    ],
    connections: {
      Start: main(['Branch A', 'Branch B']),
      'Branch A': main(['SQL Join']),
      'Branch B': main(['SQL Join']),
    },
  });
  assert.equal(mergeSql.ok, false);
  assert.ok(mergeSql.report.validation.findings.some(f => f.rule === 'N8N_MERGE_SQL_UNSUPPORTED'));
});

test('itemLists dispatches all five operations to native Flows nodes instead of defaulting to split_out', async () => {
  const cases = [
    {
      name: 'splitOutItems',
      params: { operation: 'splitOutItems', fieldToSplitOut: 'lines' },
      expectedType: 'split_out',
      payload: { lines: [{ sku: 'A' }, { sku: 'B' }] },
      expectedOutput: [{ sku: 'A' }, { sku: 'B' }],
    },
    {
      name: 'sort',
      params: { operation: 'sort', sortFieldsUi: { sortField: [{ fieldName: 'price', order: 'descending' }] } },
      expectedType: 'sort',
      payload: [{ price: 10 }, { price: 30 }, { price: 20 }],
      expectedOutput: [{ price: 30 }, { price: 20 }, { price: 10 }],
    },
    {
      name: 'limit',
      params: { operation: 'limit', maxItems: 2 },
      expectedType: 'limit',
      payload: [1, 2, 3, 4],
      expectedOutput: [1, 2],
    },
    {
      name: 'removeDuplicates',
      params: { operation: 'removeDuplicates', compare: 'selectedFields', fieldsToCompare: 'sku' },
      expectedType: 'dedupe',
      payload: [{ sku: 'A' }, { sku: 'B' }, { sku: 'A' }],
      expectedOutput: [{ sku: 'A' }, { sku: 'B' }],
    },
    {
      name: 'concatenateItems',
      params: { operation: 'concatenateItems', aggregate: 'aggregateAllItemData' },
      expectedType: 'aggregate',
      payload: [{ sku: 'A' }, { sku: 'B' }],
      expectedOutput: [{ sku: 'A' }, { sku: 'B' }],
    },
    {
      name: 'summarize',
      params: { operation: 'summarize', fieldsToSummarize: { values: [{ aggregation: 'sum', field: 'qty' }] } },
      expectedType: 'aggregate',
      payload: [{ qty: 2 }, { qty: 5 }],
      expectedOutput: 7,
    },
  ];
  for (const tc of cases) {
    const imported = importN8nWorkflow({
      name: `ItemLists ${tc.name}`,
      nodes: [manual, { name: 'Items Op', type: 'n8n-nodes-base.itemLists', parameters: tc.params }],
      connections: { Start: main(['Items Op']) },
    });
    await assertStrictAndWasmParity(imported);
    assert.equal(imported.definition.nodes[0].type, tc.expectedType, tc.name);
    const sim = await simulateFlowDryRun(imported.definition, {
      strictKernelExpr: true,
      triggerPayload: tc.payload,
    });
    assert.equal(sim.ok, true, `${tc.name}: ${sim.error}`);
    assert.deepEqual(sim.steps[0].output, tc.expectedOutput, tc.name);
  }
});

test('Python code node blocks with N8N_PYTHON_CODE_UNSUPPORTED and disconnects downstream nodes', () => {
  for (const params of [
    { language: 'python', pythonCode: 'return [{"ok": True}]' },
    { language: 'pythonNative', pythonCode: 'return items' },
    { pythonCode: 'return [{"onlyPython": 1}]' },
  ]) {
    const imported = importN8nWorkflow({
      name: 'Python Code Node',
      nodes: [
        manual,
        { name: 'Py Script', type: 'n8n-nodes-base.code', parameters: params },
        noop('After Py'),
      ],
      connections: { Start: main(['Py Script']), 'Py Script': main(['After Py']) },
    });
    assert.equal(imported.ok, false);
    assert.ok(imported.report.validation.findings.some(f => f.rule === 'N8N_PYTHON_CODE_UNSUPPORTED'));
    assert.equal(imported.definition.nodes.find(n => n.id === 'py_script')?.type, 'noop');
    assert.equal(imported.definition.nodes.some(n => n.id === 'after_py'), false);
  }
});

test('respondToWebhook preserves respondWith modes, dynamic body, status code, and safe response headers', async () => {
  const jsonReply = importN8nWorkflow({
    name: 'Webhook JSON Reply',
    nodes: [
      { name: 'Hook', type: 'n8n-nodes-base.webhook', parameters: {} },
      {
        name: 'Reply JSON',
        type: 'n8n-nodes-base.respondToWebhook',
        parameters: {
          respondWith: 'json',
          responseBody: '{"orderId":"{{ $json.id }}","totalCents":{{ $json.total * 100 }}}',
          options: {
            responseCode: 201,
            responseHeaders: {
              entries: [
                { name: 'X-Correlation-Id', value: '={{ $json.id }}' },
                { name: 'Set-Cookie', value: 'sid=forbidden' },
              ],
            },
          },
        },
      },
    ],
    connections: { Hook: main(['Reply JSON']) },
  });
  await assertStrictAndWasmParity(jsonReply);
  const replyNode = jsonReply.definition.nodes.find(n => n.id === 'reply_json');
  assert.equal(replyNode.status, 201);
  assert.deepEqual(replyNode.headers, { 'X-Correlation-Id': { $expr: 'trigger.id' } });
  assert.ok(jsonReply.report.warnings.some(w => w.code === 'N8N_HTTP_INVALID_HEADER_NAME'));
  const simJson = await simulateFlowDryRun(jsonReply.definition, {
    strictKernelExpr: true,
    triggerPayload: { id: 'ord_77', total: 12.5 },
    codeEvaluator: runGeneratedHelperCode,
  });
  assert.equal(simJson.ok, true, simJson.error);
  assert.equal(simJson.webhookResponse?.status, 201);
  assert.deepEqual(simJson.webhookResponse?.headers, { 'X-Correlation-Id': 'ord_77' });
  assert.deepEqual(simJson.webhookResponse?.body, { orderId: 'ord_77', totalCents: 1250 });

  const textReply = importN8nWorkflow({
    name: 'Webhook Text Reply',
    nodes: [
      { name: 'Hook', type: 'n8n-nodes-base.webhook', parameters: {} },
      {
        name: 'Reply Text',
        type: 'n8n-nodes-base.respondToWebhook',
        parameters: { respondWith: 'text', responseBody: '=Hello {{ $json.name }}' },
      },
    ],
    connections: { Hook: main(['Reply Text']) },
  });
  await assertStrictAndWasmParity(textReply);
  const simText = await simulateFlowDryRun(textReply.definition, {
    strictKernelExpr: true,
    triggerPayload: { name: 'Ada' },
  });
  assert.equal(simText.webhookResponse?.body, 'Hello Ada');

  const noDataReply = importN8nWorkflow({
    name: 'Webhook Empty Reply',
    nodes: [
      { name: 'Hook', type: 'n8n-nodes-base.webhook', parameters: {} },
      {
        name: 'Reply 204',
        type: 'n8n-nodes-base.respondToWebhook',
        parameters: { respondWith: 'noData', options: { responseCode: 204 } },
      },
    ],
    connections: { Hook: main(['Reply 204']) },
  });
  await assertStrictAndWasmParity(noDataReply);
  assert.equal(noDataReply.definition.nodes[0].status, 204);
  assert.equal(noDataReply.definition.nodes[0].body, null);
});

test('scheduleTrigger reads workflow settings.timezone with fallback to options.timezone and UTC', async () => {
  const fromSettings = importN8nWorkflow({
    name: 'Chicago Schedule',
    settings: { timezone: 'America/Chicago' },
    nodes: [
      {
        name: 'Morning Run',
        type: 'n8n-nodes-base.scheduleTrigger',
        parameters: { rule: { interval: [{ field: 'hours', hoursInterval: 1 }] } },
      },
      noop('Done'),
    ],
    connections: { 'Morning Run': main(['Done']) },
  });
  await assertStrictAndWasmParity(fromSettings);
  assert.equal(fromSettings.definition.trigger.timezone, 'America/Chicago');

  const fromOptions = importN8nWorkflow(
    {
      name: 'London Schedule',
      nodes: [
        {
          name: 'Morning Run',
          type: 'n8n-nodes-base.scheduleTrigger',
          parameters: { rule: { interval: [{ field: 'hours', hoursInterval: 1 }] } },
        },
        noop('Done'),
      ],
      connections: { 'Morning Run': main(['Done']) },
    },
    { timezone: 'Europe/London' },
  );
  await assertStrictAndWasmParity(fromOptions);
  assert.equal(fromOptions.definition.trigger.timezone, 'Europe/London');

  const fallbackUtc = importN8nWorkflow({
    name: 'Default UTC Schedule',
    nodes: [
      {
        name: 'Morning Run',
        type: 'n8n-nodes-base.scheduleTrigger',
        parameters: { rule: { interval: [{ field: 'hours', hoursInterval: 1 }] } },
      },
      noop('Done'),
    ],
    connections: { 'Morning Run': main(['Done']) },
  });
  await assertStrictAndWasmParity(fallbackUtc);
  assert.equal(fallbackUtc.definition.trigger.timezone, 'UTC');
});

test('httpRequest preserves custom httpHeaderAuth header names, pagination modes, dynamic query params, and form/raw/JSON bodies', async () => {
  const customHeader = importN8nWorkflow({
    name: 'Shopify Custom Header',
    nodes: [
      manual,
      {
        name: 'Fetch Products',
        type: 'n8n-nodes-base.httpRequest',
        parameters: {
          method: 'GET',
          url: 'https://shop.example.com/admin/api/products.json',
          authentication: 'genericCredentialType',
          genericAuthType: 'httpHeaderAuth',
          options: {
            pagination: {
              parameters: {
                paginationMode: 'responseContainsNextURL',
                nextURL: '={{ $response.headers.link }}',
                maxRequests: 25,
              },
            },
          },
        },
        credentials: {
          httpHeaderAuth: { id: 'hdr_1', name: 'X-Shopify-Access-Token' },
        },
      },
    ],
    connections: { Start: main(['Fetch Products']) },
  });
  await assertStrictAndWasmParity(customHeader);
  const fetchNode = customHeader.definition.nodes[0];
  assert.ok(fetchNode.headers['X-Shopify-Access-Token']?.$secretRef);
  assert.equal(fetchNode.headers.Authorization, undefined);
  assert.deepEqual(fetchNode.pagination, { mode: 'link_header', maxPages: 10 });
  assert.ok(customHeader.report.warnings.some(w => w.code === 'N8N_HTTP_PAGINATION_MAX_PAGES_CLAMPED'));

  const rebound = applyN8nCredentialMappings(customHeader.definition, [
    { ...customHeader.credentialMappings[0], connectProfile: 'store-primary', credentialKey: 'shopify_admin_token' },
  ]);
  assert.equal(rebound.nodes[0].headers['X-Shopify-Access-Token'].$secretRef, 'connect:store-primary/shopify_admin_token');

  const cursorAndOffset = [
    {
      name: 'Cursor Pagination',
      pagination: {
        paginationMode: 'responseContainsNextURL',
        nextURL: 'https://api.example.com/items?cursor={{ $response.body.meta.next_cursor }}',
        maxRequests: 5,
      },
      expected: { mode: 'json_cursor', cursorPath: 'meta.next_cursor', queryParam: 'cursor', maxPages: 5 },
    },
    {
      name: 'Offset Pagination',
      pagination: {
        paginationMode: 'updateParameterInEachRequest',
        parameters: { parameters: [{ type: 'qs', name: 'offset', value: '={{ $pageCount * 50 }}' }] },
        completeExpression: '={{ $response.body.items.length < 50 }}',
        maxRequests: 4,
      },
      queryParameters: { parameters: [{ name: 'limit', value: '50' }] },
      expected: { mode: 'offset', offsetParam: 'offset', limitParam: 'limit', limit: 50, startOffset: 0, itemsPath: 'items', maxPages: 4 },
    },
  ];
  for (const tc of cursorAndOffset) {
    const res = importN8nWorkflow({
      name: tc.name,
      nodes: [
        manual,
        {
          name: 'List',
          type: 'n8n-nodes-base.httpRequest',
          parameters: {
            method: 'GET',
            url: 'https://api.example.com/items',
            ...(tc.queryParameters ? { sendQuery: true, queryParameters: tc.queryParameters } : {}),
            options: { pagination: { parameters: tc.pagination } },
          },
        },
      ],
      connections: { Start: main(['List']) },
    });
    await assertStrictAndWasmParity(res);
    assert.deepEqual(res.definition.nodes[0].pagination, tc.expected, tc.name);
  }

  const dynamicQuerySecretGuard = importN8nWorkflow({
    name: 'Dynamic Query And Secret Strip',
    nodes: [
      manual,
      {
        name: 'Search',
        type: 'n8n-nodes-base.httpRequest',
        parameters: {
          method: 'GET',
          url: 'https://api.example.com/orders',
          sendQuery: true,
          queryParameters: {
            parameters: [
              { name: 'status', value: '={{ $json.status }}' },
              { name: 'api_key', value: '={{ $json.leakedKey }}' },
              { name: 'limit', value: '25' },
            ],
          },
        },
      },
    ],
    connections: { Start: main(['Search']) },
  });
  await assertStrictAndWasmParity(dynamicQuerySecretGuard);
  assert.ok(dynamicQuerySecretGuard.report.warnings.some(w => w.code === 'N8N_HTTP_SENSITIVE_FIELD_STRIPPED'));
  const resolvedUrl = evaluateKernelExpr(dynamicQuerySecretGuard.definition.nodes[0].url.$expr, {
    trigger: { status: 'paid', leakedKey: 'never-emit' },
  });
  assert.equal(resolvedUrl, 'https://api.example.com/orders?limit=25&status=paid');

  const formWf = importN8nWorkflow({
    name: 'HTTP Form Body',
    nodes: [
      manual,
      {
        name: 'Post Form',
        type: 'n8n-nodes-base.httpRequest',
        parameters: {
          method: 'POST',
          url: 'https://api.example.com/form',
          sendBody: true,
          contentType: 'form-urlencoded',
          bodyParameters: {
            parameters: [
              { name: 'customer', value: '={{ $json.email }}' },
              { name: 'source', value: 'checkout' },
            ],
          },
        },
      },
    ],
    connections: { Start: main(['Post Form']) },
  });
  await assertStrictAndWasmParity(formWf);
  const formNode = formWf.definition.nodes.find(n => n.id === 'post_form');
  assert.equal(formNode.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.deepEqual(formNode.body, { customer: { $expr: 'trigger.email' }, source: 'checkout' });

  const rawWf = importN8nWorkflow({
    name: 'HTTP Raw Body',
    nodes: [
      manual,
      {
        name: 'Post Raw',
        type: 'n8n-nodes-base.httpRequest',
        parameters: {
          method: 'POST',
          url: 'https://api.example.com/raw',
          sendBody: true,
          contentType: 'raw',
          rawContentType: 'text/plain',
          body: '=Order {{ $json.id }}',
        },
      },
    ],
    connections: { Start: main(['Post Raw']) },
  });
  await assertStrictAndWasmParity(rawWf);
  const rawNode = rawWf.definition.nodes.find(n => n.id === 'post_raw');
  assert.equal(rawNode.headers['Content-Type'], 'text/plain');
  assert.equal(evaluateKernelExpr(rawNode.body.$expr, { trigger: { id: 'ord_5' } }), 'Order ord_5');

  const jsonWf = importN8nWorkflow({
    name: 'HTTP JSON Expr Body',
    nodes: [
      manual,
      {
        name: 'Post JSON Expr',
        type: 'n8n-nodes-base.httpRequest',
        parameters: {
          method: 'POST',
          url: 'https://api.example.com/orders',
          sendBody: true,
          contentType: 'json',
          jsonBody: '{"id":"{{ $json.id }}","amountCents":{{ $json.total * 100 }}}',
        },
      },
    ],
    connections: { Start: main(['Post JSON Expr']) },
  });
  await assertStrictAndWasmParity(jsonWf);
  const jsonNode = jsonWf.definition.nodes.find(n => n.id === 'post_json_expr');
  assert.deepEqual(jsonNode.body.id, { $expr: 'trigger.id' });
  const jsonHelper = jsonWf.definition.nodes.find(n => n.id === 'post_json_expr_expr');
  assert.equal(jsonHelper?.type, 'code');
  const helperVal = runGeneratedHelperCode(jsonHelper, { v0: 42.5 });
  assert.equal(evaluateKernelExpr(jsonNode.body.amountCents.$expr, { steps: { post_json_expr_expr: { output: helperVal } } }), 4250);
});

test('executeWorkflow maps to subflow, core commerce SaaS nodes map to connect_tool, and multi-trigger workflows warn explicitly', async () => {
  const hash = `sha256:${'a'.repeat(64)}`;
  const toolDescriptors = {
    shopify_get_order: { name: 'shopify_get_order', schemaHash: hash, readOnly: true },
    slack_post_message: { name: 'slack_post_message', schemaHash: hash, nonIdempotent: true },
    stripe_create_charge: { name: 'stripe_create_charge', schemaHash: hash, nonIdempotent: true },
    klaviyo_create_event: { name: 'klaviyo_create_event', schemaHash: hash, nonIdempotent: true },
    gorgias_create_ticket: { name: 'gorgias_create_ticket', schemaHash: hash, nonIdempotent: true },
    zendesk_create_ticket: { name: 'zendesk_create_ticket', schemaHash: hash, nonIdempotent: true },
    hubspot_upsert_contact: { name: 'hubspot_upsert_contact', schemaHash: hash, idempotent: true },
    resend_send_email: { name: 'resend_send_email', schemaHash: hash, nonIdempotent: true },
    google_sheets_append_row: { name: 'google_sheets_append_row', schemaHash: hash, nonIdempotent: true },
  };

  const saasWorkflow = importN8nWorkflow(
    {
      name: 'Commerce Ops Pipeline',
      nodes: [
        { name: 'Primary Hook', type: 'n8n-nodes-base.webhook', parameters: {} },
        { name: 'Backup Schedule', type: 'n8n-nodes-base.scheduleTrigger', parameters: {} },
        { name: 'Get Order', type: 'n8n-nodes-base.shopify', parameters: { resource: 'order', operation: 'get', orderId: '={{ $json.orderId }}' } },
        { name: 'Notify Slack', type: 'n8n-nodes-base.slack', parameters: { resource: 'message', operation: 'post', channel: '#ops', text: '=Order {{ $json.orderId }}' } },
        { name: 'Charge Card', type: 'n8n-nodes-base.stripe', parameters: { resource: 'charge', operation: 'create', amount: 1500, currency: 'usd' } },
        { name: 'Track Klaviyo', type: 'n8n-nodes-base.klaviyo', parameters: { resource: 'event', operation: 'create', metricName: 'Order Placed' } },
        { name: 'Open Gorgias', type: 'n8n-nodes-base.gorgias', parameters: { resource: 'ticket', operation: 'create', subject: 'VIP Check' } },
        { name: 'Open Zendesk', type: 'n8n-nodes-base.zendesk', parameters: { resource: 'ticket', operation: 'create', description: 'Follow up' } },
        { name: 'Sync HubSpot', type: 'n8n-nodes-base.hubspot', parameters: { resource: 'contact', operation: 'upsert', email: '={{ $json.email }}' } },
        { name: 'Send Resend', type: 'n8n-nodes-base.resend', parameters: { resource: 'email', operation: 'send', to: '={{ $json.email }}', subject: 'Receipt' } },
        { name: 'Log Sheet', type: 'n8n-nodes-base.googleSheets', parameters: { resource: 'sheet', operation: 'append', documentId: { __rl: true, value: 'sheet_123', mode: 'id' }, sheetName: 'Orders' } },
        {
          name: 'Run Fulfillment',
          type: 'n8n-nodes-base.executeWorkflow',
          parameters: {
            workflowId: { __rl: true, value: 'fulfill-order', mode: 'id' },
            workflowInputs: { value: { orderId: '={{ $json.orderId }}' } },
          },
        },
      ],
      connections: {
        'Primary Hook': main(['Get Order']),
        'Get Order': main(['Notify Slack']),
        'Notify Slack': main(['Charge Card']),
        'Charge Card': main(['Track Klaviyo']),
        'Track Klaviyo': main(['Open Gorgias']),
        'Open Gorgias': main(['Open Zendesk']),
        'Open Zendesk': main(['Sync HubSpot']),
        'Sync HubSpot': main(['Send Resend']),
        'Send Resend': main(['Log Sheet']),
        'Log Sheet': main(['Run Fulfillment']),
      },
    },
    { toolDescriptors },
  );
  await assertStrictAndWasmParity(saasWorkflow);
  assert.ok(saasWorkflow.report.warnings.some(w => w.code === 'N8N_MULTIPLE_TRIGGERS' && w.message.includes('Backup Schedule')));
  assert.ok(saasWorkflow.report.warnings.some(w => w.code === 'N8N_SUBFLOW_PIN_VERSION'));

  const byId = new Map(saasWorkflow.definition.nodes.map(n => [n.id, n]));
  assert.equal(byId.get('get_order').type, 'connect_tool');
  assert.equal(byId.get('get_order').tool, 'shopify_get_order');
  assert.equal(byId.get('get_order').sideEffects, 'none');
  assert.deepEqual(byId.get('get_order').args, { order_id: { $expr: 'trigger.orderId' } });
  assert.equal(Object.hasOwn(byId.get('get_order').args, 'orderId'), false);
  assert.equal(byId.get('notify_slack').tool, 'slack_post_message');
  assert.equal(byId.get('notify_slack').sideEffects, 'non_idempotent');
  assert.ok(byId.get('notify_slack').idempotencyKey?.$expr);
  assert.equal(byId.get('sync_hubspot').sideEffects, 'idempotent');
  assert.equal(byId.get('log_sheet').args.spreadsheet_id, 'sheet_123');
  assert.equal(byId.get('log_sheet').args.range, 'Orders');
  assert.equal(Object.hasOwn(byId.get('log_sheet').args, 'documentId'), false);
  assert.equal(byId.get('run_fulfillment').type, 'subflow');
  assert.equal(byId.get('run_fulfillment').flowSlug, 'fulfill-order');

  const strictMissing = importN8nWorkflow(
    {
      name: 'Strict Unmapped SaaS',
      nodes: [manual, { name: 'Post Slack', type: 'n8n-nodes-base.slack', parameters: { channel: '#ops', text: 'hi' } }],
      connections: { Start: main(['Post Slack']) },
    },
    { strictUnmappedSaas: true },
  );
  assert.equal(strictMissing.ok, false);
  assert.ok(strictMissing.report.validation.findings.some(f => f.rule === 'N8N_SAAS_DESCRIPTOR_REQUIRED'));
});

test('expression compiler handles string templates, array indexing, arithmetic, ternary, nullish coalescing, string methods, and $now/$today in top-level and loop scopes', async () => {
  const wf = importN8nWorkflow({
    name: 'Expression Fidelity',
    nodes: [
      { name: 'Hook', type: 'n8n-nodes-base.webhook', parameters: {} },
      {
        name: 'Compute',
        type: 'n8n-nodes-base.set',
        typeVersion: 3,
        parameters: {
          assignments: {
            assignments: [
              { name: 'greeting', value: '=Hello {{ $json.name }}' },
              { name: 'orderUrl', value: '=https://api.example.com/orders/{{ $json.id }}' },
              { name: 'firstSku', value: '={{ $json.items[0].sku }}' },
              { name: 'totalCents', value: '={{ Math.round(($json.subtotal + $json.tax) * 100) }}' },
              { name: 'tier', value: "={{ $json.subtotal >= 100 ? 'vip' : 'standard' }}" },
              { name: 'displayName', value: '={{ $json.nickname ?? $json.name }}' },
              { name: 'normalizedEmail', value: '={{ $json.email.trim().toLowerCase() }}' },
              { name: 'eventDate', value: '={{ $now.toISODate() }}' },
              { name: 'dayStart', value: '={{ $today.toISO() }}' },
            ],
          },
        },
      },
    ],
    connections: { Hook: main(['Compute']) },
  });
  await assertStrictAndWasmParity(wf);

  const computeNode = wf.definition.nodes.find(n => n.id === 'compute');
  assert.equal(
    evaluateKernelExpr(computeNode.fields.greeting.$expr, { trigger: { name: 'Grace' } }),
    'Hello Grace',
  );
  assert.equal(
    evaluateKernelExpr(computeNode.fields.orderUrl.$expr, { trigger: { id: 'ord_99' } }),
    'https://api.example.com/orders/ord_99',
  );

  const sim = await simulateFlowDryRun(wf.definition, {
    strictKernelExpr: true,
    triggerPayload: {
      id: 'ord_99',
      name: 'Grace',
      nickname: null,
      email: '  Grace@Example.COM  ',
      subtotal: 120.5,
      tax: 9.75,
      items: [{ sku: 'WIDGET-01' }, { sku: 'WIDGET-02' }],
      receivedAt: '2026-04-15T18:30:00.000Z',
    },
    codeEvaluator: runGeneratedHelperCode,
  });
  assert.equal(sim.ok, true, sim.error);
  const out = sim.steps.find(s => s.nodeId === 'compute')?.output;
  assert.deepEqual(out, {
    greeting: 'Hello Grace',
    orderUrl: 'https://api.example.com/orders/ord_99',
    firstSku: 'WIDGET-01',
    totalCents: 13025,
    tier: 'vip',
    displayName: 'Grace',
    normalizedEmail: 'grace@example.com',
    eventDate: '2026-04-15',
    dayStart: '2026-04-15T00:00:00.000Z',
  });

  const inLoop = importN8nWorkflow({
    name: 'Loop Expression Helper',
    nodes: [
      manual,
      { name: 'Split', type: 'n8n-nodes-base.splitOut', parameters: { fieldToSplitOut: 'items' } },
      { name: 'Cap', type: 'n8n-nodes-base.limit', parameters: { maxItems: 100 } },
      { name: 'Batch', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 1 } },
      {
        name: 'Price Item',
        type: 'n8n-nodes-base.set',
        typeVersion: 3,
        parameters: {
          assignments: {
            assignments: [{ name: 'cents', value: '={{ $json.price * 100 }}' }],
          },
        },
      },
      noop('After'),
    ],
    connections: {
      Start: main(['Split']),
      Split: main(['Cap']),
      Cap: main(['Batch']),
      Batch: main(['After'], ['Price Item']),
      'Price Item': main(['Batch']),
    },
  });
  await assertStrictAndWasmParity(inLoop);
  const loopHelper = inLoop.definition.nodes.find(n => n.id === 'price_item_expr');
  assert.equal(loopHelper?.type, 'code');
  assert.deepEqual(loopHelper?.input, { v0: { $expr: 'loop.item.price' } });
});

test('SAAS_NODE_SPECS emits top25 snake_case tool arguments compatible with additionalProperties: false schemas', async () => {
  const hash = `sha256:${'b'.repeat(64)}`;
  const strictObj = (properties, required) => ({
    type: 'object',
    properties,
    required,
    additionalProperties: false,
  });
  const strSchema = { type: 'string', minLength: 1 };
  const intSchema = { type: 'integer', minimum: 0 };

  const top25ToolSchemas = new Map([
    ['shopify_get_order', { name: 'shopify_get_order', schemaHash: hash, readOnly: true, inputSchema: strictObj({ order_id: strSchema }, ['order_id']) }],
    ['shopify_get_product', { name: 'shopify_get_product', schemaHash: hash, readOnly: true, inputSchema: strictObj({ product_id: strSchema }, ['product_id']) }],
    ['stripe_get_customer', { name: 'stripe_get_customer', schemaHash: hash, readOnly: true, inputSchema: strictObj({ customer_id: strSchema }, ['customer_id']) }],
    ['stripe_create_refund', { name: 'stripe_create_refund', schemaHash: hash, nonIdempotent: true, inputSchema: strictObj({ payment_intent_id: strSchema, amount_cents: intSchema, reason: strSchema }, ['payment_intent_id', 'amount_cents']) }],
    ['klaviyo_track_event', { name: 'klaviyo_track_event', schemaHash: hash, idempotent: true, inputSchema: strictObj({ profile_id: strSchema, metric_name: strSchema, event_id: strSchema }, ['profile_id', 'metric_name', 'event_id']) }],
    ['gorgias_create_ticket', { name: 'gorgias_create_ticket', schemaHash: hash, nonIdempotent: true, inputSchema: strictObj({ customer_email: strSchema, subject: strSchema, body: strSchema, channel: strSchema, priority: strSchema }, ['customer_email', 'subject', 'body']) }],
    ['gorgias_get_ticket', { name: 'gorgias_get_ticket', schemaHash: hash, readOnly: true, inputSchema: strictObj({ ticket_id: strSchema }, ['ticket_id']) }],
    ['zendesk_create_ticket', { name: 'zendesk_create_ticket', schemaHash: hash, nonIdempotent: true, inputSchema: strictObj({ subject: strSchema, comment: strSchema, requester_email: strSchema, priority: strSchema, tags: { type: 'array', items: strSchema } }, ['subject', 'comment']) }],
    ['zendesk_get_ticket', { name: 'zendesk_get_ticket', schemaHash: hash, readOnly: true, inputSchema: strictObj({ ticket_id: strSchema }, ['ticket_id']) }],
    ['hubspot_get_contact', { name: 'hubspot_get_contact', schemaHash: hash, readOnly: true, inputSchema: strictObj({ contact_id: strSchema }, ['contact_id']) }],
    ['resend_send_email', { name: 'resend_send_email', schemaHash: hash, nonIdempotent: true, inputSchema: strictObj({ to: strSchema, from: strSchema, subject: strSchema, text: strSchema }, ['to', 'from', 'subject', 'text']) }],
    ['slack_post_message', { name: 'slack_post_message', schemaHash: hash, idempotent: true, inputSchema: strictObj({ channel: strSchema, text: strSchema, thread_ts: strSchema }, ['channel', 'text']) }],
    ['google_sheets_append_row', { name: 'google_sheets_append_row', schemaHash: hash, nonIdempotent: true, inputSchema: strictObj({ spreadsheet_id: strSchema, range: strSchema, values: { type: 'array', items: strSchema } }, ['spreadsheet_id', 'range', 'values']) }],
    ['google_sheets_read_range', { name: 'google_sheets_read_range', schemaHash: hash, readOnly: true, inputSchema: strictObj({ spreadsheet_id: strSchema, range: strSchema }, ['spreadsheet_id', 'range']) }],
  ]);

  const toolDescriptors = Object.fromEntries(
    [...top25ToolSchemas.entries()].map(([name, desc]) => [name, {
      name: desc.name,
      schemaHash: desc.schemaHash,
      readOnly: desc.readOnly,
      idempotent: desc.idempotent,
      nonIdempotent: desc.nonIdempotent,
    }]),
  );

  const imported = importN8nWorkflow(
    {
      name: 'Top25 Snake Case Parity',
      nodes: [
        { name: 'Hook', type: 'n8n-nodes-base.webhook', parameters: {} },
        { name: 'Shopify Order', type: 'n8n-nodes-base.shopify', parameters: { resource: 'order', operation: 'get', orderId: { __rl: true, value: 'ord_100', mode: 'id' } } },
        { name: 'Shopify Product', type: 'n8n-nodes-base.shopify', parameters: { resource: 'product', operation: 'get', productId: 'prod_200' } },
        { name: 'Stripe Customer', type: 'n8n-nodes-base.stripe', parameters: { resource: 'customer', operation: 'get', customerId: 'cus_300' } },
        { name: 'Stripe Refund', type: 'n8n-nodes-base.stripe', parameters: { resource: 'refund', operation: 'create', paymentIntentId: 'pi_400', amount: 1500, reason: 'requested_by_customer', chargeId: 'ch_ignored' } },
        { name: 'Klaviyo Track', type: 'n8n-nodes-base.klaviyo', parameters: { resource: 'event', operation: 'create', email: 'vip@example.com', metricName: 'Order Refunded', eventId: 'evt_500', properties: { ignored: true } } },
        { name: 'Gorgias Create', type: 'n8n-nodes-base.gorgias', parameters: { resource: 'ticket', operation: 'create', customerEmail: 'vip@example.com', subject: 'Refund review', message: 'Check refund', channel: 'email', tags: ['ignored'] } },
        { name: 'Gorgias Get', type: 'n8n-nodes-base.gorgias', parameters: { resource: 'ticket', operation: 'get', ticketId: 'tkt_600' } },
        { name: 'Zendesk Create', type: 'n8n-nodes-base.zendesk', parameters: { resource: 'ticket', operation: 'create', subject: 'Escalation', description: 'Needs review', additionalFields: { priority: 'high', tags: ['vip'], requesterEmail: 'vip@example.com' } } },
        { name: 'Zendesk Get', type: 'n8n-nodes-base.zendesk', parameters: { resource: 'ticket', operation: 'get', id: 'zd_700' } },
        { name: 'HubSpot Contact', type: 'n8n-nodes-base.hubspot', parameters: { resource: 'contact', operation: 'get', contactId: 'cnt_800' } },
        { name: 'Resend Email', type: 'n8n-nodes-base.resend', parameters: { resource: 'email', operation: 'send', from: 'ops@example.com', to: 'vip@example.com', subject: 'Update', html: '<p>Processed</p>' } },
        { name: 'Slack Post', type: 'n8n-nodes-base.slack', parameters: { resource: 'message', operation: 'post', channel: '#ops', text: 'Done', otherOptions: { thread_ts: '1700000000.000100' }, blocksUi: { blocks: [] } } },
        { name: 'Sheets Append', type: 'n8n-nodes-base.googleSheets', parameters: { resource: 'sheet', operation: 'append', documentId: { __rl: true, value: 'sheet_900', mode: 'id' }, sheetName: 'Audit!A:C', values: ['ord_100', '1500'] } },
        { name: 'Sheets Read', type: 'n8n-nodes-base.googleSheets', parameters: { resource: 'sheet', operation: 'read', documentId: { __rl: true, value: 'sheet_900', mode: 'id' }, sheetName: 'Audit!A1:C10' } },
      ],
      connections: {
        Hook: main(['Shopify Order']),
        'Shopify Order': main(['Shopify Product']),
        'Shopify Product': main(['Stripe Customer']),
        'Stripe Customer': main(['Stripe Refund']),
        'Stripe Refund': main(['Klaviyo Track']),
        'Klaviyo Track': main(['Gorgias Create']),
        'Gorgias Create': main(['Gorgias Get']),
        'Gorgias Get': main(['Zendesk Create']),
        'Zendesk Create': main(['Zendesk Get']),
        'Zendesk Get': main(['HubSpot Contact']),
        'HubSpot Contact': main(['Resend Email']),
        'Resend Email': main(['Slack Post']),
        'Slack Post': main(['Sheets Append']),
        'Sheets Append': main(['Sheets Read']),
      },
    },
    { toolDescriptors },
  );

  await assertStrictAndWasmParity(imported);
  const schemaCheck = validateFlowDefinition(imported.definition, {
    strict: true,
    toolSchemas: top25ToolSchemas,
  });
  assert.deepEqual(
    schemaCheck.findings.filter(f => f.severity === 'error'),
    [],
    JSON.stringify(schemaCheck.findings),
  );

  const byId = new Map(imported.definition.nodes.map(n => [n.id, n]));
  assert.deepEqual(byId.get('shopify_order').args, { order_id: 'ord_100' });
  assert.deepEqual(byId.get('shopify_product').args, { product_id: 'prod_200' });
  assert.deepEqual(byId.get('stripe_customer').args, { customer_id: 'cus_300' });
  assert.deepEqual(byId.get('stripe_refund').args, { payment_intent_id: 'pi_400', amount_cents: 1500, reason: 'requested_by_customer' });
  assert.deepEqual(byId.get('klaviyo_track').args, { profile_id: 'vip@example.com', metric_name: 'Order Refunded', event_id: 'evt_500' });
  assert.deepEqual(byId.get('gorgias_create').args, { customer_email: 'vip@example.com', subject: 'Refund review', body: 'Check refund', channel: 'email' });
  assert.deepEqual(byId.get('gorgias_get').args, { ticket_id: 'tkt_600' });
  assert.deepEqual(byId.get('zendesk_create').args, { subject: 'Escalation', comment: 'Needs review', requester_email: 'vip@example.com', priority: 'high', tags: ['vip'] });
  assert.deepEqual(byId.get('zendesk_get').args, { ticket_id: 'zd_700' });
  assert.deepEqual(byId.get('hubspot_contact').args, { contact_id: 'cnt_800' });
  assert.deepEqual(byId.get('resend_email').args, { from: 'ops@example.com', to: 'vip@example.com', subject: 'Update', text: '<p>Processed</p>' });
  assert.deepEqual(byId.get('slack_post').args, { channel: '#ops', text: 'Done', thread_ts: '1700000000.000100' });
  assert.deepEqual(byId.get('sheets_append').args, { spreadsheet_id: 'sheet_900', range: 'Audit!A:C', values: ['ord_100', '1500'] });
  assert.deepEqual(byId.get('sheets_read').args, { spreadsheet_id: 'sheet_900', range: 'Audit!A1:C10' });
});

test('Manual -> Shopify Get Order -> Slack Post Message imports cleanly with descriptors and stamps explicit migration placeholders without them', async () => {
  const workflow = {
    name: 'Shopify Order Alert',
    nodes: [
      manual,
      {
        name: 'Get Order',
        type: 'n8n-nodes-base.shopify',
        parameters: { resource: 'order', operation: 'get', orderId: '={{ $json.orderId }}' },
      },
      {
        name: 'Post Slack',
        type: 'n8n-nodes-base.slack',
        parameters: {
          resource: 'message',
          operation: 'post',
          channel: '#ops',
          text: '=Order {{ $json.order_number }}',
        },
      },
    ],
    connections: {
      Start: main(['Get Order']),
      'Get Order': main(['Post Slack']),
    },
  };

  const hash = `sha256:${'c'.repeat(64)}`;
  const top25Descriptors = [
    {
      name: 'shopify_get_order',
      schemaHash: hash,
      sideEffects: 'none',
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: { order_id: { type: 'string', minLength: 1 } },
        required: ['order_id'],
        additionalProperties: false,
      },
    },
    {
      name: 'slack_post_message',
      schemaHash: hash,
      sideEffects: 'non_idempotent',
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          channel: { type: 'string', minLength: 1 },
          text: { type: 'string', minLength: 1 },
          thread_ts: { type: 'string', minLength: 1 },
        },
        required: ['channel', 'text'],
        additionalProperties: false,
      },
    },
  ];

  const complete = importN8nWorkflow(workflow, { toolDescriptors: top25Descriptors });
  await assertStrictAndWasmParity(complete);
  const completeTools = complete.definition.nodes.filter(n => n.type === 'connect_tool');
  assert.equal(completeTools.length, 2);
  assert.equal(completeTools[0].id, 'get_order');
  assert.equal(completeTools[0].tool, 'shopify_get_order');
  assert.equal(completeTools[0].sideEffects, 'none');
  assert.equal(completeTools[1].id, 'post_slack');
  assert.equal(completeTools[1].tool, 'slack_post_message');
  assert.equal(completeTools[1].sideEffects, 'non_idempotent');
  assert.ok(completeTools[1].idempotencyKey?.$expr);
  assert.equal(complete.report.migrationStatus, 'complete');
  assert.deepEqual(complete.report.unresolvedPlaceholderIds, []);
  assert.deepEqual(complete.report.manualReviewNodeIds, []);

  const withoutDescriptors = importN8nWorkflow(workflow);
  await assertStrictAndWasmParity(withoutDescriptors);
  assert.equal(withoutDescriptors.report.migrationStatus, 'partial');
  assert.deepEqual(withoutDescriptors.report.unresolvedPlaceholderIds, ['get_order', 'post_slack']);
  assert.deepEqual(withoutDescriptors.report.manualReviewNodeIds, []);

  const getOrderPlaceholder = withoutDescriptors.definition.nodes.find(n => n.id === 'get_order');
  const postSlackPlaceholder = withoutDescriptors.definition.nodes.find(n => n.id === 'post_slack');
  for (const [node, expectedType, expectedTool] of [
    [getOrderPlaceholder, 'n8n-nodes-base.shopify', 'shopify_get_order'],
    [postSlackPlaceholder, 'n8n-nodes-base.slack', 'slack_post_message'],
  ]) {
    assert.equal(node.type, 'noop');
    assert.equal(node.migrationPlaceholder, true);
    assert.equal(node.sourceNodeType, expectedType);
    assert.equal(typeof node.placeholderReason, 'string');
    assert.ok(node.placeholderReason.length > 0);
    assert.equal(node.config?.migrationPlaceholder, true);
    assert.equal(node.config?.sourceNodeType, expectedType);
    assert.equal(node.config?.suggestedConnectTool, expectedTool);
  }

  const strictBlocked = importN8nWorkflow(workflow, { strictUnmappedSaas: true });
  assert.equal(strictBlocked.ok, false);
  assert.equal(strictBlocked.report.migrationStatus, 'blocked');
  assert.deepEqual(strictBlocked.report.unresolvedPlaceholderIds, ['get_order']);

  const genuineNoop = importN8nWorkflow({
    name: 'Genuine NoOp',
    nodes: [manual, noop('Pass Through')],
    connections: { Start: main(['Pass Through']) },
  });
  await assertStrictAndWasmParity(genuineNoop);
  assert.equal(genuineNoop.report.migrationStatus, 'complete');
  assert.deepEqual(genuineNoop.report.unresolvedPlaceholderIds, []);
  assert.equal(genuineNoop.definition.nodes[0].migrationPlaceholder, undefined);
});

test('Code node with unsupported n8n helpers and complex unlooped Split Out fan-out surface explicit manualReviewNodeIds and warnings', async () => {
  const helperCases = [
    ['$input.all()', 'return $input.all().map(i => i.json);'],
    ['$input.first()', 'return $input.first().json;'],
    ['$input.last()', 'return $input.last().json;'],
    ['$input.item', 'return $input.item.json;'],
    ['$node[...]', 'return $node["Start"].json;'],
    ["$('...')", "return $('Start').item.json;"],
  ];

  for (const [label, jsCode] of helperCases) {
    const res = importN8nWorkflow({
      name: `Code Helper ${label}`,
      nodes: [manual, { name: 'Transform Items', type: 'n8n-nodes-base.code', parameters: { jsCode } }],
      connections: { Start: main(['Transform Items']) },
    });
    await assertStrictAndWasmParity(res);
    assert.equal(res.report.migrationStatus, 'partial', label);
    assert.deepEqual(res.report.unresolvedPlaceholderIds, [], label);
    assert.deepEqual(res.report.manualReviewNodeIds, ['transform_items'], label);
    assert.equal(res.report.migrationAssessment.status, 'needs_review', label);
    assert.equal(res.report.migrationAssessment.manualReviewCount, 1, label);
    assert.equal(res.report.migrationAssessment.activationBlocked, true, label);
    const codeNode = res.definition.nodes.find(n => n.id === 'transform_items');
    assert.equal(codeNode.type, 'code', label);
    assert.equal(codeNode.manualReviewRequired, true, label);
    assert.equal(typeof codeNode.manualReviewReason, 'string', label);
    const warning = res.report.warnings.find(w => w.code === 'N8N_CODE_ADAPT_HELPERS' && w.nodeId === 'transform_items');
    assert.ok(warning, `expected N8N_CODE_ADAPT_HELPERS for ${label}`);
    assert.ok(warning.message.includes(label), `expected warning to mention ${label}, got: ${warning.message}`);
  }

  const cleanCode = importN8nWorkflow({
    name: 'Clean Code',
    nodes: [manual, { name: 'Compute Total', type: 'n8n-nodes-base.code', parameters: { jsCode: 'return { total: $json.subtotal + $json.tax };' } }],
    connections: { Start: main(['Compute Total']) },
  });
  await assertStrictAndWasmParity(cleanCode);
  assert.equal(cleanCode.report.migrationStatus, 'complete');
  assert.deepEqual(cleanCode.report.manualReviewNodeIds, []);
  assert.equal(cleanCode.definition.nodes.find(n => n.id === 'compute_total')?.manualReviewRequired, undefined);

  // Complex multi-branch fan-out from Split Out cannot be safely auto-wrapped and must keep manual review guard
  const multiBranchSplitOut = importN8nWorkflow({
    name: 'Multi-Branch Split Out Fanout',
    nodes: [
      manual,
      { name: 'Split Orders', type: 'n8n-nodes-base.splitOut', parameters: { fieldToSplitOut: 'orders' } },
      {
        name: 'Sync CRM',
        type: 'n8n-nodes-base.httpRequest',
        parameters: { method: 'POST', url: 'https://crm.example.com/sync', sendBody: true, jsonBody: '={{ $json }}' },
      },
      {
        name: 'Sync ERP',
        type: 'n8n-nodes-base.httpRequest',
        parameters: { method: 'POST', url: 'https://erp.example.com/sync', sendBody: true, jsonBody: '={{ $json }}' },
      },
    ],
    connections: {
      Start: main(['Split Orders']),
      'Split Orders': main(['Sync CRM', 'Sync ERP']),
    },
  });
  await assertStrictAndWasmParity(multiBranchSplitOut);
  assert.equal(multiBranchSplitOut.definition.nodes.some(n => n.type === 'for_each'), false);
  assert.equal(multiBranchSplitOut.report.migrationStatus, 'partial');
  assert.deepEqual(multiBranchSplitOut.report.unresolvedPlaceholderIds, []);
  assert.deepEqual(multiBranchSplitOut.report.manualReviewNodeIds.sort(), ['sync_crm', 'sync_erp']);
  assert.equal(multiBranchSplitOut.report.migrationAssessment.status, 'needs_review');
  assert.equal(multiBranchSplitOut.report.migrationAssessment.activationBlocked, true);
  for (const id of ['sync_crm', 'sync_erp']) {
    const node = multiBranchSplitOut.definition.nodes.find(n => n.id === id);
    assert.equal(node.manualReviewRequired, true, id);
    const fanoutWarning = multiBranchSplitOut.report.warnings.find(
      w => w.code === 'N8N_SPLIT_OUT_IMPLICIT_FANOUT' && w.nodeId === id,
    );
    assert.ok(fanoutWarning, `expected N8N_SPLIT_OUT_IMPLICIT_FANOUT warning for ${id}`);
    assert.match(fanoutWarning.message, /steps\.split_orders\.output/);
    assert.match(fanoutWarning.message, /for_each/);
  }

  // Branching IF after Split Out also preserves manual review guard
  const branchingSplitOut = importN8nWorkflow({
    name: 'Branching Split Out',
    nodes: [
      manual,
      { name: 'Split Orders', type: 'n8n-nodes-base.splitOut', parameters: { fieldToSplitOut: 'orders' } },
      {
        name: 'Check VIP',
        type: 'n8n-nodes-base.if',
        parameters: {
          conditions: {
            conditions: [{ leftValue: '={{ $json.vip }}', rightValue: true, operator: { type: 'boolean', operation: 'true' } }],
          },
        },
      },
      { name: 'Send VIP', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'GET', url: 'https://api.example.com/vip' } },
      { name: 'Send Std', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'GET', url: 'https://api.example.com/std' } },
    ],
    connections: {
      Start: main(['Split Orders']),
      'Split Orders': main(['Check VIP']),
      'Check VIP': main(['Send VIP'], ['Send Std']),
    },
  });
  await assertStrictAndWasmParity(branchingSplitOut);
  assert.equal(branchingSplitOut.definition.nodes.some(n => n.type === 'for_each'), false);
  assert.equal(branchingSplitOut.report.migrationStatus, 'partial');
  assert.deepEqual(branchingSplitOut.report.manualReviewNodeIds, ['check_vip']);
  assert.ok(branchingSplitOut.report.warnings.some(w => w.code === 'N8N_SPLIT_OUT_IMPLICIT_FANOUT' && w.nodeId === 'check_vip'));

  // Chains longer than 3 steps preserve manual review guard instead of auto-wrapping
  const fourStepSplitOut = importN8nWorkflow({
    name: 'Long Split Out Chain',
    nodes: [
      manual,
      { name: 'Split Orders', type: 'n8n-nodes-base.splitOut', parameters: { fieldToSplitOut: 'orders' } },
      { name: 'Step One', type: 'n8n-nodes-base.set', typeVersion: 3, parameters: { assignments: { assignments: [{ name: 'a', value: '1' }] } } },
      { name: 'Step Two', type: 'n8n-nodes-base.set', typeVersion: 3, parameters: { assignments: { assignments: [{ name: 'b', value: '2' }] } } },
      { name: 'Step Three', type: 'n8n-nodes-base.set', typeVersion: 3, parameters: { assignments: { assignments: [{ name: 'c', value: '3' }] } } },
      { name: 'Step Four', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'GET', url: 'https://api.example.com/4' } },
    ],
    connections: {
      Start: main(['Split Orders']),
      'Split Orders': main(['Step One']),
      'Step One': main(['Step Two']),
      'Step Two': main(['Step Three']),
      'Step Three': main(['Step Four']),
    },
  });
  await assertStrictAndWasmParity(fourStepSplitOut);
  assert.equal(fourStepSplitOut.definition.nodes.some(n => n.type === 'for_each'), false);
  assert.equal(fourStepSplitOut.report.migrationStatus, 'partial');
  assert.deepEqual(fourStepSplitOut.report.manualReviewNodeIds, ['step_one']);
  assert.ok(fourStepSplitOut.report.warnings.some(w => w.code === 'N8N_SPLIT_OUT_IMPLICIT_FANOUT' && w.nodeId === 'step_one'));

  // Per-item code using unsupported $input helper is not auto-wrapped
  const unsupportedInputSplitOut = importN8nWorkflow({
    name: 'Split Out Unsupported $input',
    nodes: [
      manual,
      { name: 'Split Orders', type: 'n8n-nodes-base.splitOut', parameters: { fieldToSplitOut: 'orders' } },
      {
        name: 'Inspect Item',
        type: 'n8n-nodes-base.code',
        parameters: { mode: 'runOnceForEachItem', jsCode: 'return $input.item.json;' },
      },
    ],
    connections: {
      Start: main(['Split Orders']),
      'Split Orders': main(['Inspect Item']),
    },
  });
  await assertStrictAndWasmParity(unsupportedInputSplitOut);
  assert.equal(unsupportedInputSplitOut.definition.nodes.some(n => n.type === 'for_each'), false);
  assert.equal(unsupportedInputSplitOut.report.migrationStatus, 'partial');
  assert.deepEqual(unsupportedInputSplitOut.report.manualReviewNodeIds, ['inspect_item']);

  const loopedSplitOut = importN8nWorkflow({
    name: 'Looped Split Out HTTP',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      { name: 'Split Orders', type: 'n8n-nodes-base.splitOut', parameters: { fieldToSplitOut: 'orders' } },
      { name: 'Batch', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } },
      { name: 'Sync Order', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'POST', url: 'https://api.example.com/sync', sendBody: true, jsonBody: '={{ $json }}' } },
      noop('Done'),
    ],
    connections: {
      Start: main(['Split Orders']),
      'Split Orders': main(['Batch']),
      Batch: main(['Done'], ['Sync Order']),
      'Sync Order': main(['Batch']),
    },
  });
  await assertStrictAndWasmParity(loopedSplitOut);
  assert.equal(loopedSplitOut.report.migrationStatus, 'complete');
  assert.deepEqual(loopedSplitOut.report.manualReviewNodeIds, []);
  assert.equal(loopedSplitOut.report.warnings.some(w => w.code === 'N8N_SPLIT_OUT_IMPLICIT_FANOUT'), false);
});

test('Linear Split Out -> Action chains auto-compile into explicit for_each and simulate once per item', async () => {
  // 1. Canonical Manual -> Split Out (2 orders) -> HTTP Request POST
  const linearHttp = importN8nWorkflow({
    name: 'Linear Split Out HTTP',
    nodes: [
      manual,
      { name: 'Split Orders', type: 'n8n-nodes-base.splitOut', parameters: { fieldToSplitOut: 'orders' } },
      {
        name: 'Sync Order',
        type: 'n8n-nodes-base.httpRequest',
        parameters: {
          method: 'POST',
          url: '=https://api.example.com/orders/{{ $json.id }}',
          sendBody: true,
          jsonBody: '={{ $json }}',
        },
      },
    ],
    connections: {
      Start: main(['Split Orders']),
      'Split Orders': main(['Sync Order']),
    },
  });
  await assertStrictAndWasmParity(linearHttp);
  assert.equal(linearHttp.report.migrationStatus, 'complete');
  assert.deepEqual(linearHttp.report.unresolvedPlaceholderIds, []);
  assert.deepEqual(linearHttp.report.manualReviewNodeIds, []);
  assert.equal(linearHttp.report.migrationAssessment.status, 'ready');
  assert.equal(linearHttp.report.migrationAssessment.activationBlocked, false);
  assert.equal(linearHttp.report.warnings.some(w => w.code === 'N8N_SPLIT_OUT_IMPLICIT_FANOUT'), false);

  const loopNode = linearHttp.definition.nodes.find(n => n.type === 'for_each');
  assert.ok(loopNode, 'expected synthesized for_each node');
  assert.deepEqual(loopNode.items, { $expr: 'steps.split_orders.output' });
  const syncNode = linearHttp.definition.nodes.find(n => n.id === 'sync_order');
  assert.ok(syncNode);
  assert.equal(syncNode.manualReviewRequired, undefined);
  assert.deepEqual(syncNode.url, { $expr: "concat('https://api.example.com/orders/', loop.item.id)" });
  assert.deepEqual(syncNode.body, { $expr: 'loop.item' });
  assert.match(syncNode.idempotencyKey.$expr, /loop\.index\)$/);
  assert.ok(
    linearHttp.definition.edges.some(e => e.from === 'split_orders' && e.port === 'out' && e.to === loopNode.id),
  );
  assert.ok(
    linearHttp.definition.edges.some(e => e.from === loopNode.id && e.port === 'item' && e.to === 'sync_order'),
  );
  const autoNoteWarning = linearHttp.report.warnings.find(w => w.code === 'N8N_SPLIT_OUT_AUTO_LOOPED');
  assert.ok(autoNoteWarning, 'expected N8N_SPLIT_OUT_AUTO_LOOPED informational warning');
  assert.match(autoNoteWarning.message, /for_each/);
  assert.ok(linearHttp.report.notes.some(n => n.includes(loopNode.id) && n.includes('loop.item')));

  // Real dry-run simulation proves HTTP step is visited TWICE (once per order, with loop.item bound accurately)
  const sim = await simulateFlowDryRun(linearHttp.definition, {
    strictKernelExpr: true,
    triggerPayload: {
      orders: [
        { id: 'ord_101', total: 42 },
        { id: 'ord_102', total: 99 },
      ],
    },
    codeEvaluator: runGeneratedHelperCode,
  });
  assert.equal(sim.ok, true, sim.error);
  const syncTraces = sim.steps.filter(s => s.nodeId === 'sync_order');
  assert.equal(syncTraces.length, 2, 'HTTP step must execute once per split order');
  assert.deepEqual(syncTraces[0].output.args, {
    method: 'POST',
    url: 'https://api.example.com/orders/ord_101',
    body: { id: 'ord_101', total: 42 },
  });
  assert.deepEqual(syncTraces[1].output.args, {
    method: 'POST',
    url: 'https://api.example.com/orders/ord_102',
    body: { id: 'ord_102', total: 99 },
  });
  assert.equal(syncTraces[0].executionKind, 'suppressed');
  assert.equal(syncTraces[1].executionKind, 'suppressed');
  assert.equal(sim.steps.find(s => s.nodeId === 'split_orders')?.executionKind, 'executed');
  assert.equal(sim.steps.find(s => s.nodeId === loopNode.id)?.executionKind, 'executed');
  assert.equal(sim.steps.find(s => s.nodeId === loopNode.id)?.output.count, 2);
  assert.ok(sim.provenanceSummary.executed.includes('split_orders'));
  assert.ok(sim.provenanceSummary.executed.includes(loopNode.id));
  assert.deepEqual(sim.provenanceSummary.suppressed, ['sync_order']);
  assert.equal(sim.provenanceSummary.executedExternalWrites, 0);

  // 2. ItemLists(splitOutItems) -> Limit -> HTTP Request GET auto-compiles over steps.cap_lines.output
  const itemListsHttp = importN8nWorkflow({
    name: 'ItemLists Split Limit HTTP',
    nodes: [
      manual,
      { name: 'Split Lines', type: 'n8n-nodes-base.itemLists', parameters: { operation: 'splitOutItems', fieldToSplitOut: 'lines' } },
      { name: 'Cap Lines', type: 'n8n-nodes-base.limit', parameters: { maxItems: 2 } },
      {
        name: 'Send Line',
        type: 'n8n-nodes-base.httpRequest',
        parameters: { method: 'GET', url: '=https://api.example.com/check?sku={{ $json.sku }}' },
      },
    ],
    connections: {
      Start: main(['Split Lines']),
      'Split Lines': main(['Cap Lines']),
      'Cap Lines': main(['Send Line']),
    },
  });
  await assertStrictAndWasmParity(itemListsHttp);
  assert.equal(itemListsHttp.report.migrationStatus, 'complete');
  assert.deepEqual(itemListsHttp.report.manualReviewNodeIds, []);
  const itemLoop = itemListsHttp.definition.nodes.find(n => n.type === 'for_each');
  assert.ok(itemLoop);
  assert.deepEqual(itemLoop.items, { $expr: 'steps.cap_lines.output' });
  assert.equal(itemLoop.maxItems, 2);

  const simLines = await simulateFlowDryRun(itemListsHttp.definition, {
    strictKernelExpr: true,
    triggerPayload: { lines: [{ sku: 'A' }, { sku: 'B' }, { sku: 'C' }] },
  });
  assert.equal(simLines.ok, true, simLines.error);
  const lineTraces = simLines.steps.filter(s => s.nodeId === 'send_line');
  assert.equal(lineTraces.length, 2);
  assert.deepEqual(
    lineTraces.map(t => t.output.args.url),
    ['https://api.example.com/check?sku=A', 'https://api.example.com/check?sku=B'],
  );
  assert.equal(lineTraces[0].executionKind, 'simulated');

  // 3. Multi-step linear chain (Transform -> Connect Tool) inside Split Out auto-compiles into 1 for_each
  const hash = `sha256:${'e'.repeat(64)}`;
  const multiStepChain = importN8nWorkflow(
    {
      name: 'Split Out Transform Slack',
      nodes: [
        manual,
        { name: 'Split Orders', type: 'n8n-nodes-base.splitOut', parameters: { fieldToSplitOut: 'orders' } },
        {
          name: 'Format Label',
          type: 'n8n-nodes-base.set',
          typeVersion: 3,
          parameters: {
            includeOtherFields: true,
            assignments: {
              assignments: [{ name: 'label', value: '=ORDER-{{ $json.id }}' }],
            },
          },
        },
        {
          name: 'Notify Slack',
          type: 'n8n-nodes-base.slack',
          credentials: { slackApi: { name: 'Ops Slack' } },
          parameters: {
            resource: 'message',
            operation: 'post',
            channel: '#orders',
            text: "={{ $json.label }} ({{ $('Split Orders').item.json.total }})",
          },
        },
      ],
      connections: {
        Start: main(['Split Orders']),
        'Split Orders': main(['Format Label']),
        'Format Label': main(['Notify Slack']),
      },
    },
    {
      toolDescriptors: [
        {
          name: 'slack_post_message',
          schemaHash: hash,
          sideEffects: 'non_idempotent',
          inputSchema: {
            type: 'object',
            properties: {
              channel: { type: 'string', minLength: 1 },
              text: { type: 'string', minLength: 1 },
            },
            required: ['channel', 'text'],
            additionalProperties: false,
          },
        },
      ],
    },
  );
  await assertStrictAndWasmParity(multiStepChain);
  assert.equal(multiStepChain.report.migrationStatus, 'complete');
  assert.equal(multiStepChain.report.migrationAssessment.status, 'ready');
  assert.deepEqual(multiStepChain.report.migrationAssessment.accountsRequired, ['slack']);
  const simMulti = await simulateFlowDryRun(multiStepChain.definition, {
    strictKernelExpr: true,
    triggerPayload: {
      orders: [
        { id: '1', total: 50 },
        { id: '2', total: 75 },
      ],
    },
    codeEvaluator: runGeneratedHelperCode,
  });
  assert.equal(simMulti.ok, true, simMulti.error);
  const slackTraces = simMulti.steps.filter(s => s.nodeId === 'notify_slack');
  assert.equal(slackTraces.length, 2);
  assert.deepEqual(
    slackTraces.map(t => t.output.args),
    [
      { channel: '#orders', text: 'ORDER-1 (50)' },
      { channel: '#orders', text: 'ORDER-2 (75)' },
    ],
  );
});

test('N8nImportReport exposes structured migrationAssessment across ready, needs_review, and blocked workflows', async () => {
  const hash = `sha256:${'d'.repeat(64)}`;
  const descriptors = [
    {
      name: 'shopify_get_order',
      schemaHash: hash,
      sideEffects: 'none',
      inputSchema: {
        type: 'object',
        properties: { order_id: { type: 'string', minLength: 1 } },
        required: ['order_id'],
        additionalProperties: false,
      },
    },
    {
      name: 'slack_post_message',
      schemaHash: hash,
      sideEffects: 'non_idempotent',
      inputSchema: {
        type: 'object',
        properties: { channel: { type: 'string', minLength: 1 }, text: { type: 'string', minLength: 1 } },
        required: ['channel', 'text'],
        additionalProperties: false,
      },
    },
  ];

  const baseWorkflow = {
    name: 'Order Escalation',
    nodes: [
      manual,
      {
        name: 'Fetch Order',
        type: 'n8n-nodes-base.shopify',
        credentials: { shopifyApi: { name: 'Main Store' } },
        parameters: { resource: 'order', operation: 'get', orderId: '={{ $json.orderId }}' },
      },
      {
        name: 'Alert Slack',
        type: 'n8n-nodes-base.slack',
        credentials: { slackOAuth2Api: { name: 'Ops Bot' } },
        parameters: { resource: 'message', operation: 'post', channel: '#ops', text: '=Order {{ $json.id }}' },
      },
      { name: 'Notes', type: 'n8n-nodes-base.stickyNote', parameters: { content: 'Not a step' } },
    ],
    connections: {
      Start: main(['Fetch Order']),
      'Fetch Order': main(['Alert Slack']),
    },
  };

  // Ready state
  const readyRes = importN8nWorkflow(baseWorkflow, { toolDescriptors: descriptors });
  await assertStrictAndWasmParity(readyRes);
  const readyAssess = readyRes.report.migrationAssessment;
  assert.equal(readyAssess.status, 'ready');
  assert.equal(readyAssess.totalSteps, 3);
  assert.equal(readyAssess.translatedSteps, 3);
  assert.equal(readyAssess.unresolvedPlaceholderCount, 0);
  assert.equal(readyAssess.manualReviewCount, 0);
  assert.deepEqual(readyAssess.accountsRequired, ['shopify', 'slack']);
  assert.equal(readyAssess.activationBlocked, false);
  assert.deepEqual(
    readyAssess.stepDiffs.map(d => ({
      sourceName: d.sourceName,
      translatedId: d.translatedId,
      translatedType: d.translatedType,
      status: d.status,
    })),
    [
      { sourceName: 'Start', translatedId: 'start', translatedType: 'manual', status: 'translated' },
      { sourceName: 'Fetch Order', translatedId: 'fetch_order', translatedType: 'connect_tool', status: 'translated' },
      { sourceName: 'Alert Slack', translatedId: 'alert_slack', translatedType: 'connect_tool', status: 'translated' },
    ],
  );

  // Needs review state (placeholder + manual_review + dropped orphan)
  const needsReviewWorkflow = {
    name: 'Mixed Migration',
    nodes: [
      manual,
      {
        name: 'Alert Slack',
        type: 'n8n-nodes-base.slack',
        credentials: { slackApi: { name: 'Ops' } },
        parameters: { resource: 'message', operation: 'post', channel: '#ops', text: 'hi' },
      },
      {
        name: 'Legacy Code',
        type: 'n8n-nodes-base.code',
        parameters: { jsCode: 'return $input.all().map(x => x.json);' },
      },
      {
        name: 'Orphan Set',
        type: 'n8n-nodes-base.set',
        parameters: { assignments: { assignments: [{ name: 'x', value: '1' }] } },
      },
    ],
    connections: {
      Start: main(['Alert Slack']),
      'Alert Slack': main(['Legacy Code']),
    },
  };
  const reviewRes = importN8nWorkflow(needsReviewWorkflow);
  await assertStrictAndWasmParity(reviewRes);
  const reviewAssess = reviewRes.report.migrationAssessment;
  assert.equal(reviewAssess.status, 'needs_review');
  assert.equal(reviewAssess.totalSteps, 4);
  assert.equal(reviewAssess.translatedSteps, 1);
  assert.equal(reviewAssess.unresolvedPlaceholderCount, 1);
  assert.equal(reviewAssess.manualReviewCount, 1);
  assert.deepEqual(reviewAssess.accountsRequired, ['slack']);
  assert.equal(reviewAssess.activationBlocked, true);
  assert.deepEqual(
    reviewAssess.stepDiffs.map(d => [d.sourceName, d.status, d.translatedId, d.translatedType]),
    [
      ['Start', 'translated', 'start', 'manual'],
      ['Alert Slack', 'placeholder', 'alert_slack', 'noop'],
      ['Legacy Code', 'manual_review', 'legacy_code', 'code'],
      ['Orphan Set', 'dropped', null, null],
    ],
  );
  assert.ok(reviewAssess.stepDiffs[1].note && reviewAssess.stepDiffs[1].note.includes('slack_post_message'));
  assert.ok(reviewAssess.stepDiffs[2].note && reviewAssess.stepDiffs[2].note.includes('$input.all()'));
  assert.ok(reviewAssess.stepDiffs[3].note);

  // Blocked state (strictUnmappedSaas severs Fetch Order and drops Alert Slack)
  const blockedRes = importN8nWorkflow(baseWorkflow, { strictUnmappedSaas: true });
  assert.equal(blockedRes.ok, false);
  const blockedAssess = blockedRes.report.migrationAssessment;
  assert.equal(blockedAssess.status, 'blocked');
  assert.equal(blockedAssess.totalSteps, 3);
  assert.equal(blockedAssess.translatedSteps, 1);
  assert.equal(blockedAssess.unresolvedPlaceholderCount, 1);
  assert.equal(blockedAssess.manualReviewCount, 0);
  assert.equal(blockedAssess.activationBlocked, true);
  assert.deepEqual(
    blockedAssess.stepDiffs.map(d => [d.sourceName, d.status, d.translatedId]),
    [
      ['Start', 'translated', 'start'],
      ['Fetch Order', 'placeholder', 'fetch_order'],
      ['Alert Slack', 'dropped', null],
    ],
  );
});

test('P0.2: Astra Shopify orders/paid -> Get all paid orders (returnAll: true, financialStatus: paid) -> Slack {{ $json.name }} preserves topic/filters and flags dropped params + cardinality mismatch', async () => {
  const hash = `sha256:${'f'.repeat(64)}`;
  const descriptors = [
    {
      name: 'shopify_list_orders',
      schemaHash: hash,
      sideEffects: 'none',
      inputSchema: {
        type: 'object',
        properties: {
          cursor: { type: 'string' },
          limit: { type: 'integer', minimum: 1 },
          status: { type: 'string' },
          financial_status: { type: 'string' },
          fulfillment_status: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'slack_post_message',
      schemaHash: hash,
      sideEffects: 'non_idempotent',
      inputSchema: {
        type: 'object',
        properties: {
          channel: { type: 'string', minLength: 1 },
          text: { type: 'string', minLength: 1 },
          thread_ts: { type: 'string' },
        },
        required: ['channel', 'text'],
        additionalProperties: false,
      },
    },
  ];

  const astraWorkflow = {
    name: 'Astra Paid Orders Digest',
    nodes: [
      {
        name: 'Shopify Trigger',
        type: 'n8n-nodes-base.shopifyTrigger',
        parameters: { topic: 'orders/paid' },
        credentials: { shopifyApi: { id: '1', name: 'Store' } },
      },
      {
        name: 'Get all paid Shopify orders',
        type: 'n8n-nodes-base.shopify',
        parameters: {
          resource: 'order',
          operation: 'getAll',
          returnAll: true,
          options: { financialStatus: 'paid' },
        },
        credentials: { shopifyApi: { id: '1', name: 'Store' } },
      },
      {
        name: 'Slack Post Message',
        type: 'n8n-nodes-base.slack',
        parameters: {
          resource: 'message',
          operation: 'post',
          channel: '#orders',
          text: '=Paid order {{ $json.name }}',
        },
        credentials: { slackApi: { id: '2', name: 'Ops Slack' } },
      },
    ],
    connections: {
      'Shopify Trigger': main(['Get all paid Shopify orders']),
      'Get all paid Shopify orders': main(['Slack Post Message']),
    },
  };

  const imported = importN8nWorkflow(astraWorkflow, { toolDescriptors: descriptors });
  await assertStrictAndWasmParity(imported);

  // 1. Trigger preserves provider: 'shopify' and eventTypes: ['orders/paid']
  assert.equal(imported.definition.trigger.type, 'webhook');
  assert.equal(imported.definition.trigger.provider, 'shopify');
  assert.deepEqual(imported.definition.trigger.eventTypes, ['orders/paid']);

  // 2. Lookup preserves financialStatus: 'paid' as financial_status: 'paid'
  const lookupNode = imported.definition.nodes.find(n => n.tool === 'shopify_list_orders');
  assert.ok(lookupNode, 'expected shopify_list_orders node');
  assert.equal(lookupNode.args.financial_status, 'paid');
  assert.equal(lookupNode.manualReviewRequired, true);

  const slackNode = imported.definition.nodes.find(n => n.tool === 'slack_post_message');
  assert.ok(slackNode, 'expected slack_post_message node');
  assert.equal(slackNode.manualReviewRequired, true);

  // 3. Explicit N8N_PARAMETER_DROPPED + N8N_COLLECTION_CARDINALITY_MISMATCH warnings, never 'complete' / 'ready'
  const droppedWarn = imported.report.warnings.find(w => w.code === 'N8N_PARAMETER_DROPPED' && w.nodeId === lookupNode.id);
  assert.ok(droppedWarn, JSON.stringify(imported.report.warnings));
  assert.match(droppedWarn.message, /returnAll/);

  const cardWarn = imported.report.warnings.find(
    w => w.code === 'N8N_COLLECTION_CARDINALITY_MISMATCH' && w.nodeId === slackNode.id,
  );
  assert.ok(cardWarn, JSON.stringify(imported.report.warnings));
  assert.match(cardWarn.message, /name/);

  assert.ok(imported.report.manualReviewNodeIds.includes(lookupNode.id));
  assert.ok(imported.report.manualReviewNodeIds.includes(slackNode.id));
  assert.equal(imported.report.migrationStatus, 'partial');
  assert.equal(imported.report.migrationAssessment.status, 'needs_review');
  assert.equal(imported.report.migrationAssessment.activationBlocked, true);

  // Also without descriptors: never claims complete/ready and still warns on dropped params & cardinality mismatch
  const withoutDesc = importN8nWorkflow(astraWorkflow);
  await assertStrictAndWasmParity(withoutDesc);
  assert.deepEqual(withoutDesc.definition.trigger.eventTypes, ['orders/paid']);
  assert.ok(withoutDesc.report.warnings.some(w => w.code === 'N8N_PARAMETER_DROPPED'));
  assert.ok(withoutDesc.report.warnings.some(w => w.code === 'N8N_COLLECTION_CARDINALITY_MISMATCH'));
  assert.equal(withoutDesc.report.migrationStatus, 'partial');
  assert.equal(withoutDesc.report.migrationAssessment.status, 'needs_review');
});

test('P0.2: Shopify trigger topic normalization, unresolved topic flagging, dropped options.* params, and clean filtered Split Out path', async () => {
  const hash = `sha256:${'9'.repeat(64)}`;
  const descriptors = [
    { name: 'shopify_list_orders', schemaHash: hash, sideEffects: 'none' },
    { name: 'shopify_list_products', schemaHash: hash, sideEffects: 'none' },
    { name: 'slack_post_message', schemaHash: hash, sideEffects: 'non_idempotent' },
  ];

  // 1. Static Shopify trigger topics normalize cleanly (string, array, GraphQL enum)
  for (const [rawTopic, expected] of [
    ['orders/create', ['orders/create']],
    ['ORDERS_PAID', ['orders/paid']],
    [['orders/paid', 'orders/cancelled', 'customers/create'], ['orders/paid', 'orders/cancelled', 'customers/create']],
  ]) {
    const res = importN8nWorkflow({
      name: 'Shopify Topic Check',
      nodes: [
        { name: 'Shopify Trigger', type: 'n8n-nodes-base.shopifyTrigger', parameters: { topic: rawTopic } },
        noop('Done'),
      ],
      connections: { 'Shopify Trigger': main(['Done']) },
    });
    await assertStrictAndWasmParity(res);
    assert.equal(res.definition.trigger.provider, 'shopify');
    assert.deepEqual(res.definition.trigger.eventTypes, expected);
    assert.equal(res.report.warnings.some(w => w.code === 'N8N_TRIGGER_TOPIC_UNRESOLVED'), false);
    assert.equal(res.report.migrationStatus, 'complete');
    assert.equal(res.report.migrationAssessment.status, 'ready');
  }

  // 2. Missing, empty, or expression Shopify trigger topic flags 'trigger' in manualReviewNodeIds + N8N_TRIGGER_TOPIC_UNRESOLVED
  for (const [label, params] of [
    ['missing', {}],
    ['empty', { topic: '   ' }],
    ['expression', { topic: '={{ $env.SHOPIFY_TOPIC }}' }],
  ]) {
    const res = importN8nWorkflow({
      name: `Unresolved Topic ${label}`,
      nodes: [
        { name: 'Shopify Trigger', type: 'n8n-nodes-base.shopifyTrigger', parameters: params },
        noop('Done'),
      ],
      connections: { 'Shopify Trigger': main(['Done']) },
    });
    await assertStrictAndWasmParity(res);
    assert.equal(res.definition.trigger.provider, 'shopify');
    assert.equal(res.definition.trigger.eventTypes, undefined, label);
    assert.ok(res.report.warnings.some(w => w.code === 'N8N_TRIGGER_TOPIC_UNRESOLVED'), label);
    assert.ok(res.report.manualReviewNodeIds.includes('trigger'), label);
    assert.equal(res.report.migrationStatus, 'partial', label);
    assert.equal(res.report.migrationAssessment.status, 'needs_review', label);
    assert.equal(res.report.migrationAssessment.activationBlocked, true, label);
    assert.equal(res.report.migrationAssessment.stepDiffs[0].status, 'manual_review', label);
  }

  // 3. Unrecognized Shopify options.* keys (processedAtMin, sinceId, attributionAppId) and multi-page limit > 250 are flagged explicitly
  const droppedOptsRes = importN8nWorkflow(
    {
      name: 'Shopify Options Dropped',
      nodes: [
        { name: 'Shopify Trigger', type: 'n8n-nodes-base.shopifyTrigger', parameters: { topic: 'orders/updated' } },
        {
          name: 'List Orders',
          type: 'n8n-nodes-base.shopify',
          parameters: {
            resource: 'order',
            operation: 'getAll',
            limit: 500,
            options: {
              financialStatus: 'paid',
              fulfillmentStatus: 'unfulfilled',
              status: 'open',
              processedAtMin: '2026-01-01T00:00:00Z',
              sinceId: '987654',
              attributionAppId: '42',
            },
          },
        },
        {
          name: 'List Products',
          type: 'n8n-nodes-base.shopify',
          parameters: {
            resource: 'product',
            operation: 'getAll',
            returnAll: true,
            options: { status: 'active', vendor: 'Archway' },
          },
        },
      ],
      connections: {
        'Shopify Trigger': main(['List Orders']),
        'List Orders': main(['List Products']),
      },
    },
    { toolDescriptors: descriptors },
  );
  await assertStrictAndWasmParity(droppedOptsRes);
  const ordersNode = droppedOptsRes.definition.nodes.find(n => n.id === 'list_orders');
  assert.deepEqual(ordersNode.args, {
    limit: 500,
    status: 'open',
    financial_status: 'paid',
    fulfillment_status: 'unfulfilled',
  });
  const ordersDropWarn = droppedOptsRes.report.warnings.find(w => w.code === 'N8N_PARAMETER_DROPPED' && w.nodeId === 'list_orders');
  assert.ok(ordersDropWarn);
  for (const droppedKey of ['options.processedAtMin', 'options.sinceId', 'options.attributionAppId', 'limit']) {
    assert.ok(ordersDropWarn.message.includes(droppedKey), `expected ${droppedKey} in ${ordersDropWarn.message}`);
  }
  const productsNode = droppedOptsRes.definition.nodes.find(n => n.id === 'list_products');
  assert.deepEqual(productsNode.args, { status: 'active' });
  const productsDropWarn = droppedOptsRes.report.warnings.find(w => w.code === 'N8N_PARAMETER_DROPPED' && w.nodeId === 'list_products');
  assert.ok(productsDropWarn);
  assert.ok(productsDropWarn.message.includes('returnAll'));
  assert.ok(productsDropWarn.message.includes('options.vendor'));
  assert.equal(droppedOptsRes.report.migrationStatus, 'partial');
  assert.equal(droppedOptsRes.report.migrationAssessment.status, 'needs_review');

  // 4. Clean single-page filtered lookup + Split Out over 'orders' -> Slack auto-loops with ZERO dropped params and ZERO cardinality warnings
  const cleanRes = importN8nWorkflow(
    {
      name: 'Shopify Clean Looped Orders',
      nodes: [
        { name: 'Shopify Trigger', type: 'n8n-nodes-base.shopifyTrigger', parameters: { topic: 'orders/paid' } },
        {
          name: 'Get Paid Orders',
          type: 'n8n-nodes-base.shopify',
          parameters: {
            resource: 'order',
            operation: 'getAll',
            returnAll: false,
            limit: 25,
            options: { financialStatus: 'paid', fulfillmentStatus: 'unfulfilled', status: 'open' },
          },
        },
        {
          name: 'Split Orders',
          type: 'n8n-nodes-base.splitOut',
          parameters: { fieldToSplitOut: 'orders' },
        },
        {
          name: 'Notify Slack',
          type: 'n8n-nodes-base.slack',
          parameters: {
            resource: 'message',
            operation: 'post',
            channel: '#orders',
            text: '=Order {{ $json.order_number }}',
          },
        },
      ],
      connections: {
        'Shopify Trigger': main(['Get Paid Orders']),
        'Get Paid Orders': main(['Split Orders']),
        'Split Orders': main(['Notify Slack']),
      },
    },
    { toolDescriptors: descriptors },
  );
  await assertStrictAndWasmParity(cleanRes);
  assert.deepEqual(cleanRes.definition.trigger.eventTypes, ['orders/paid']);
  assert.deepEqual(cleanRes.definition.nodes.find(n => n.id === 'get_paid_orders').args, {
    limit: 25,
    status: 'open',
    financial_status: 'paid',
    fulfillment_status: 'unfulfilled',
  });
  assert.equal(cleanRes.report.warnings.some(w => w.code === 'N8N_PARAMETER_DROPPED'), false);
  assert.equal(cleanRes.report.warnings.some(w => w.code === 'N8N_COLLECTION_CARDINALITY_MISMATCH'), false);
  assert.equal(cleanRes.report.migrationStatus, 'complete');
  assert.equal(cleanRes.report.migrationAssessment.status, 'ready');
  assert.deepEqual(cleanRes.report.manualReviewNodeIds, []);
});

test('P0-3: Astra Shopify orders/paid -> Get Order ($json.id) -> Slack ("Paid order {{ $json.name }}") coerces dynamic ID to string, maps Shopify output fields, and flags unknown downstream fields', async () => {
  const hash = `sha256:${'e'.repeat(64)}`;
  const descriptors = [
    {
      name: 'shopify_get_order',
      schemaHash: hash,
      sideEffects: 'none',
      inputSchema: {
        type: 'object',
        properties: { order_id: { type: 'string', minLength: 1 } },
        required: ['order_id'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          order_id: { type: 'string' },
          order_number: { type: 'string' },
          total_price: { type: 'string' },
          currency: { type: 'string' },
          fulfillment_status: { type: 'string' },
          financial_status: { type: 'string' },
          email: { type: 'string' },
          note: { type: 'string' },
          tags: { type: 'string' },
        },
        required: ['order_id', 'order_number'],
        additionalProperties: false,
      },
    },
    {
      name: 'slack_post_message',
      schemaHash: hash,
      sideEffects: 'non_idempotent',
      inputSchema: {
        type: 'object',
        properties: {
          channel: { type: 'string', minLength: 1 },
          text: { type: 'string', minLength: 1 },
          thread_ts: { type: 'string' },
        },
        required: ['channel', 'text'],
        additionalProperties: false,
      },
    },
  ];

  const astraP03Workflow = {
    name: 'Astra Paid Order Slack Alert',
    nodes: [
      {
        name: 'Shopify Trigger',
        type: 'n8n-nodes-base.shopifyTrigger',
        parameters: { topic: 'orders/paid' },
        credentials: { shopifyApi: { id: '1', name: 'Store' } },
      },
      {
        name: 'Get Order',
        type: 'n8n-nodes-base.shopify',
        parameters: {
          resource: 'order',
          operation: 'get',
          orderId: '={{ $json.id }}',
        },
        credentials: { shopifyApi: { id: '1', name: 'Store' } },
      },
      {
        name: 'Slack Post Message',
        type: 'n8n-nodes-base.slack',
        parameters: {
          resource: 'message',
          operation: 'post',
          channel: '#orders',
          text: '=Paid order {{ $json.name }}',
        },
        credentials: { slackApi: { id: '2', name: 'Ops Slack' } },
      },
    ],
    connections: {
      'Shopify Trigger': main(['Get Order']),
      'Get Order': main(['Slack Post Message']),
    },
  };

  // (a) Import succeeds with complete / ready and passes TS strict + Rust WASM validation
  const imported = importN8nWorkflow(astraP03Workflow, { toolDescriptors: descriptors });
  await assertStrictAndWasmParity(imported);
  assert.equal(imported.report.migrationStatus, 'complete');
  assert.equal(imported.report.migrationAssessment.status, 'ready');
  assert.equal(imported.report.migrationAssessment.activationBlocked, false);
  assert.deepEqual(imported.report.manualReviewNodeIds, []);
  assert.equal(imported.report.warnings.some(w => w.code === 'N8N_UNKNOWN_OUTPUT_FIELD'), false);

  const getOrderNode = imported.definition.nodes.find(n => n.tool === 'shopify_get_order');
  const slackNode = imported.definition.nodes.find(n => n.tool === 'slack_post_message');
  assert.ok(getOrderNode, 'expected shopify_get_order node');
  assert.ok(slackNode, 'expected slack_post_message node');

  // (b) Generated order_id $expr evaluates to a JSON string in both TS and Rust WASM kernels
  const orderIdExpr = getOrderNode.args.order_id?.$expr;
  assert.equal(typeof orderIdExpr, 'string');
  assert.equal(orderIdExpr, 'coalesce(trigger.payload.admin_graphql_api_id, str(trigger.payload.id))');

  const numericPayloadCtx = { trigger: { payload: { id: 123456 } } };
  assert.strictEqual(evaluateKernelExpr(orderIdExpr, numericPayloadCtx), '123456');
  assert.strictEqual(await evaluateExpr(orderIdExpr, numericPayloadCtx), '123456');

  const gidPayloadCtx = {
    trigger: {
      payload: {
        id: 123456,
        admin_graphql_api_id: 'gid://shopify/Order/123456',
      },
    },
  };
  assert.strictEqual(evaluateKernelExpr(orderIdExpr, gidPayloadCtx), 'gid://shopify/Order/123456');
  assert.strictEqual(await evaluateExpr(orderIdExpr, gidPayloadCtx), 'gid://shopify/Order/123456');

  // (c) Generated Slack text $expr maps $json.name -> steps.<id>.output.order_number and renders "Paid order #123"
  const slackTextExpr = slackNode.args.text?.$expr;
  assert.equal(typeof slackTextExpr, 'string');
  assert.equal(slackTextExpr, `concat('Paid order ', steps.${getOrderNode.id}.output.order_number)`);

  const orderOutputCtx = {
    steps: {
      [getOrderNode.id]: {
        output: {
          order_id: '123456',
          order_number: '#123',
          total_price: '49.99',
          currency: 'USD',
          fulfillment_status: 'unfulfilled',
          financial_status: 'paid',
          email: 'buyer@example.com',
          note: 'VIP',
          tags: 'vip',
        },
      },
    },
  };
  assert.strictEqual(evaluateKernelExpr(slackTextExpr, orderOutputCtx), 'Paid order #123');
  assert.strictEqual(await evaluateExpr(slackTextExpr, orderOutputCtx), 'Paid order #123');

  // (d) Unknown downstream property emits N8N_UNKNOWN_OUTPUT_FIELD and marks partial / needs_review
  const unknownPropWorkflow = {
    ...astraP03Workflow,
    name: 'Astra Unknown Shopify Field',
    nodes: astraP03Workflow.nodes.map(node =>
      node.name === 'Slack Post Message'
        ? { ...node, parameters: { ...node.parameters, text: '=Paid order {{ $json.nonexistent_shopify_prop }}' } }
        : node,
    ),
  };
  const unknownRes = importN8nWorkflow(unknownPropWorkflow, { toolDescriptors: descriptors });
  await assertStrictAndWasmParity(unknownRes);
  const unknownSlackNode = unknownRes.definition.nodes.find(n => n.tool === 'slack_post_message');
  assert.ok(unknownSlackNode);
  assert.equal(unknownSlackNode.manualReviewRequired, true);
  assert.ok(
    unknownRes.report.warnings.some(
      w =>
        w.code === 'N8N_UNKNOWN_OUTPUT_FIELD' &&
        w.nodeId === unknownSlackNode.id &&
        w.message.includes('nonexistent_shopify_prop'),
    ),
    JSON.stringify(unknownRes.report.warnings),
  );
  assert.ok(unknownRes.report.manualReviewNodeIds.includes(unknownSlackNode.id));
  assert.equal(unknownRes.report.migrationStatus, 'partial');
  assert.equal(unknownRes.report.migrationAssessment.status, 'needs_review');
  assert.equal(unknownRes.report.migrationAssessment.activationBlocked, true);
});

test('P0-3: Shopify customer/product aliases, email->customer_email fallback on closed top25 schema, and generic string-ID coercion', async () => {
  const hash = `sha256:${'1'.repeat(64)}`;
  const descriptors = [
    {
      name: 'shopify_get_order',
      schemaHash: hash,
      sideEffects: 'none',
      inputSchema: {
        type: 'object',
        properties: { order_id: { type: 'string', minLength: 1 } },
        required: ['order_id'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          order_id: { type: 'string' },
          order_number: { type: 'string' },
          total_cents: { type: 'integer' },
          currency: { type: 'string' },
          fulfillment_status: { type: 'string' },
          customer_email: { type: 'string' },
        },
        required: ['order_id', 'order_number'],
        additionalProperties: false,
      },
    },
    {
      name: 'shopify_get_customer',
      schemaHash: hash,
      sideEffects: 'none',
      inputSchema: {
        type: 'object',
        properties: { customer_id: { type: 'string', minLength: 1 } },
        required: ['customer_id'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: { customer_id: { type: 'string' }, email: { type: 'string' } },
        required: ['customer_id'],
        additionalProperties: false,
      },
    },
    {
      name: 'shopify_get_product',
      schemaHash: hash,
      sideEffects: 'none',
      inputSchema: {
        type: 'object',
        properties: { product_id: { type: 'string', minLength: 1 } },
        required: ['product_id'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: { product_id: { type: 'string' }, title: { type: 'string' } },
        required: ['product_id'],
        additionalProperties: false,
      },
    },
    {
      name: 'zendesk_get_ticket',
      schemaHash: hash,
      sideEffects: 'none',
      inputSchema: {
        type: 'object',
        properties: { ticket_id: { type: 'string', minLength: 1 } },
        required: ['ticket_id'],
        additionalProperties: false,
      },
    },
    {
      name: 'slack_post_message',
      schemaHash: hash,
      sideEffects: 'non_idempotent',
      inputSchema: {
        type: 'object',
        properties: { channel: { type: 'string' }, text: { type: 'string' } },
        required: ['channel', 'text'],
        additionalProperties: false,
      },
    },
  ];

  const wf = importN8nWorkflow(
    {
      name: 'Shopify Customer Product & Ticket Coercion',
      nodes: [
        { name: 'Shopify Trigger', type: 'n8n-nodes-base.shopifyTrigger', parameters: { topic: 'orders/paid' } },
        {
          name: 'Get Order',
          type: 'n8n-nodes-base.shopify',
          parameters: { resource: 'order', operation: 'get', orderId: '={{ $json.id }}' },
        },
        {
          name: 'Get Customer',
          type: 'n8n-nodes-base.shopify',
          parameters: { resource: 'customer', operation: 'get', customerId: "={{ $('Shopify Trigger').item.json.customer.id }}" },
        },
        {
          name: 'Get Product',
          type: 'n8n-nodes-base.shopify',
          parameters: { resource: 'product', operation: 'get', productId: "={{ $('Shopify Trigger').item.json.product_id }}" },
        },
        {
          name: 'Build Ticket Ref',
          type: 'n8n-nodes-base.set',
          typeVersion: 3,
          parameters: {
            assignments: { assignments: [{ name: 'id', value: 9001, type: 'number' }] },
          },
        },
        {
          name: 'Get Ticket',
          type: 'n8n-nodes-base.zendesk',
          parameters: { resource: 'ticket', operation: 'get', ticketId: '={{ $json.id }}' },
        },
        {
          name: 'Notify Slack',
          type: 'n8n-nodes-base.slack',
          parameters: {
            resource: 'message',
            operation: 'post',
            channel: '#ops',
            text: "=Order {{ $('Get Order').item.json.id }} ({{ $('Get Order').item.json.email }}) cust {{ $('Get Customer').item.json.id }} prod {{ $('Get Product').item.json.id }}",
          },
        },
      ],
      connections: {
        'Shopify Trigger': main(['Get Order']),
        'Get Order': main(['Get Customer']),
        'Get Customer': main(['Get Product']),
        'Get Product': main(['Build Ticket Ref']),
        'Build Ticket Ref': main(['Get Ticket']),
        'Get Ticket': main(['Notify Slack']),
      },
    },
    { toolDescriptors: descriptors },
  );

  await assertStrictAndWasmParity(wf);
  assert.equal(wf.report.migrationStatus, 'complete');
  assert.equal(wf.report.migrationAssessment.status, 'ready');
  assert.equal(wf.report.warnings.some(w => w.code === 'N8N_UNKNOWN_OUTPUT_FIELD'), false);

  const byId = new Map(wf.definition.nodes.map(n => [n.id, n]));
  assert.equal(byId.get('get_customer').args.customer_id.$expr, 'str(trigger.payload.customer.id)');
  assert.strictEqual(await evaluateExpr(byId.get('get_customer').args.customer_id.$expr, { trigger: { payload: { customer: { id: 98765 } } } }), '98765');

  assert.equal(byId.get('get_product').args.product_id.$expr, 'str(trigger.payload.product_id)');
  assert.strictEqual(await evaluateExpr(byId.get('get_product').args.product_id.$expr, { trigger: { payload: { product_id: 555 } } }), '555');

  assert.equal(byId.get('get_ticket').args.ticket_id.$expr, 'str(steps.build_ticket_ref.output.id)');
  assert.strictEqual(await evaluateExpr(byId.get('get_ticket').args.ticket_id.$expr, { steps: { build_ticket_ref: { output: { id: 9001 } } } }), '9001');

  const notifyExpr = byId.get('notify_slack').args.text.$expr;
  assert.ok(notifyExpr.includes('steps.get_order.output.order_id'), notifyExpr);
  assert.ok(notifyExpr.includes('steps.get_order.output.customer_email'), notifyExpr);
  assert.ok(notifyExpr.includes('steps.get_customer.output.customer_id'), notifyExpr);
  assert.ok(notifyExpr.includes('steps.get_product.output.product_id'), notifyExpr);
  assert.strictEqual(
    await evaluateExpr(notifyExpr, {
      steps: {
        get_order: { output: { order_id: 'ord_1', customer_email: 'vip@example.com' } },
        get_customer: { output: { customer_id: 'cus_2' } },
        get_product: { output: { product_id: 'prod_3' } },
      },
    }),
    'Order ord_1 (vip@example.com) cust cus_2 prod prod_3',
  );
});

test('Astra 6.3 v4 P0-1: durable migration blocker markers on imported n8n definitions + findUnresolvedMigrationBlockers across n8n, Shopify Flow, for_each bodies, and embedded subflows', async () => {
  const hash = `sha256:${'a'.repeat(64)}`;
  const descriptors = [
    {
      name: 'shopify_list_orders',
      schemaHash: hash,
      sideEffects: 'none',
      inputSchema: {
        type: 'object',
        properties: {
          cursor: { type: 'string' },
          limit: { type: 'integer', minimum: 1 },
          status: { type: 'string' },
          financial_status: { type: 'string' },
          fulfillment_status: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'shopify_get_order',
      schemaHash: hash,
      sideEffects: 'none',
      inputSchema: {
        type: 'object',
        properties: { order_id: { type: 'string', minLength: 1 } },
        required: ['order_id'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          order_id: { type: 'string' },
          order_number: { type: 'string' },
          total_price: { type: 'string' },
          currency: { type: 'string' },
        },
        required: ['order_id', 'order_number'],
        additionalProperties: false,
      },
    },
    {
      name: 'slack_post_message',
      schemaHash: hash,
      sideEffects: 'non_idempotent',
      inputSchema: {
        type: 'object',
        properties: {
          channel: { type: 'string', minLength: 1 },
          text: { type: 'string', minLength: 1 },
        },
        required: ['channel', 'text'],
        additionalProperties: false,
      },
    },
  ];

  // 1. n8n order:getAll -> Slack (N8N_PARAMETER_DROPPED + N8N_COLLECTION_CARDINALITY_MISMATCH)
  const getAllImported = importN8nWorkflow(
    {
      name: 'P0-1 Orders GetAll Slack',
      nodes: [
        { name: 'Shopify Trigger', type: 'n8n-nodes-base.shopifyTrigger', parameters: { topic: 'orders/paid' } },
        {
          name: 'Get All Orders',
          type: 'n8n-nodes-base.shopify',
          parameters: {
            resource: 'order',
            operation: 'getAll',
            returnAll: true,
            options: { financialStatus: 'paid' },
          },
        },
        {
          name: 'Notify Slack',
          type: 'n8n-nodes-base.slack',
          parameters: {
            resource: 'message',
            operation: 'post',
            channel: '#orders',
            text: '=Paid order {{ $json.name }}',
          },
        },
      ],
      connections: {
        'Shopify Trigger': main(['Get All Orders']),
        'Get All Orders': main(['Notify Slack']),
      },
    },
    { toolDescriptors: descriptors },
  );
  await assertStrictAndWasmParity(getAllImported);
  assert.equal(getAllImported.report.migrationAssessment.activationBlocked, true);

  const persistedGetAllDef = JSON.parse(JSON.stringify(getAllImported.definition));
  const listNode = persistedGetAllDef.nodes.find(n => n.tool === 'shopify_list_orders');
  const getAllSlackNode = persistedGetAllDef.nodes.find(n => n.tool === 'slack_post_message');
  assert.equal(listNode.manualReviewRequired, true);
  assert.equal(listNode.config?.manualReviewRequired, true);
  assert.ok(Array.isArray(listNode.config?.manualReviewReasons) && listNode.config.manualReviewReasons.length > 0);
  assert.equal(getAllSlackNode.manualReviewRequired, true);
  assert.equal(getAllSlackNode.config?.manualReviewRequired, true);
  assert.ok(Array.isArray(getAllSlackNode.config?.manualReviewReasons) && getAllSlackNode.config.manualReviewReasons.length > 0);

  const getAllBlockers = findUnresolvedMigrationBlockers(persistedGetAllDef);
  assert.equal(getAllBlockers.length, 2);
  const listBlocker = getAllBlockers.find(b => b.nodeId === listNode.id);
  const slackBlocker = getAllBlockers.find(b => b.nodeId === getAllSlackNode.id);
  assert.ok(listBlocker);
  assert.equal(listBlocker.scope, 'node');
  assert.equal(listBlocker.kind, 'manual_review');
  assert.ok(listBlocker.reasons.some(r => r.includes('returnAll')));
  assert.ok(slackBlocker);
  assert.equal(slackBlocker.scope, 'node');
  assert.equal(slackBlocker.kind, 'manual_review');
  assert.ok(slackBlocker.reasons.some(r => r.includes('name')));

  // 2. n8n order:get -> Slack with unknown output field (N8N_UNKNOWN_OUTPUT_FIELD)
  const unknownFieldImported = importN8nWorkflow(
    {
      name: 'P0-1 Unknown Output Field',
      nodes: [
        { name: 'Shopify Trigger', type: 'n8n-nodes-base.shopifyTrigger', parameters: { topic: 'orders/paid' } },
        {
          name: 'Get Order',
          type: 'n8n-nodes-base.shopify',
          parameters: { resource: 'order', operation: 'get', orderId: '={{ $json.id }}' },
        },
        {
          name: 'Notify Slack',
          type: 'n8n-nodes-base.slack',
          parameters: {
            resource: 'message',
            operation: 'post',
            channel: '#orders',
            text: '=Paid order {{ $json.nonexistent_shopify_prop }}',
          },
        },
      ],
      connections: {
        'Shopify Trigger': main(['Get Order']),
        'Get Order': main(['Notify Slack']),
      },
    },
    { toolDescriptors: descriptors },
  );
  await assertStrictAndWasmParity(unknownFieldImported);
  assert.equal(unknownFieldImported.report.migrationAssessment.activationBlocked, true);
  const persistedUnknownDef = JSON.parse(JSON.stringify(unknownFieldImported.definition));
  const unknownSlack = persistedUnknownDef.nodes.find(n => n.tool === 'slack_post_message');
  assert.equal(unknownSlack.manualReviewRequired, true);
  assert.equal(unknownSlack.config?.manualReviewRequired, true);
  assert.ok(unknownSlack.config?.manualReviewReasons.some(r => r.includes('nonexistent_shopify_prop')));

  const unknownBlockers = findUnresolvedMigrationBlockers(persistedUnknownDef);
  assert.equal(unknownBlockers.length, 1);
  assert.equal(unknownBlockers[0].scope, 'node');
  assert.equal(unknownBlockers[0].nodeId, unknownSlack.id);
  assert.equal(unknownBlockers[0].kind, 'manual_review');
  assert.ok(unknownBlockers[0].reasons.some(r => r.includes('nonexistent_shopify_prop')));

  // 3. Clean n8n order:get -> Slack with known field ($json.name) returns []
  const cleanImported = importN8nWorkflow(
    {
      name: 'P0-1 Clean Order Slack',
      nodes: [
        { name: 'Shopify Trigger', type: 'n8n-nodes-base.shopifyTrigger', parameters: { topic: 'orders/paid' } },
        {
          name: 'Get Order',
          type: 'n8n-nodes-base.shopify',
          parameters: { resource: 'order', operation: 'get', orderId: '={{ $json.id }}' },
        },
        {
          name: 'Notify Slack',
          type: 'n8n-nodes-base.slack',
          parameters: {
            resource: 'message',
            operation: 'post',
            channel: '#orders',
            text: '=Paid order {{ $json.name }}',
          },
        },
      ],
      connections: {
        'Shopify Trigger': main(['Get Order']),
        'Get Order': main(['Notify Slack']),
      },
    },
    { toolDescriptors: descriptors },
  );
  await assertStrictAndWasmParity(cleanImported);
  assert.equal(cleanImported.report.migrationAssessment.activationBlocked, false);
  assert.deepEqual(findUnresolvedMigrationBlockers(cleanImported.definition), []);

  // 4. Trigger-level manual review (unresolved Shopify trigger topic) stamps definition.trigger.manualReviewRequired
  const unresolvedTriggerImported = importN8nWorkflow({
    name: 'P0-1 Unresolved Trigger Topic',
    nodes: [
      { name: 'Shopify Trigger', type: 'n8n-nodes-base.shopifyTrigger', parameters: { topic: '={{ $env.TOPIC }}' } },
      noop('Done'),
    ],
    connections: { 'Shopify Trigger': main(['Done']) },
  });
  await assertStrictAndWasmParity(unresolvedTriggerImported);
  assert.equal(unresolvedTriggerImported.definition.trigger.manualReviewRequired, true);
  assert.ok(Array.isArray(unresolvedTriggerImported.definition.trigger.manualReviewReasons));
  const triggerBlockers = findUnresolvedMigrationBlockers(unresolvedTriggerImported.definition);
  assert.equal(triggerBlockers.length, 1);
  assert.equal(triggerBlockers[0].scope, 'trigger');
  assert.equal(triggerBlockers[0].nodeId, unresolvedTriggerImported.definition.trigger.id);
  assert.equal(triggerBlockers[0].kind, 'manual_review');
  assert.ok(triggerBlockers[0].reasons.length > 0);

  // 5. Shopify Flow definition with trigger: { manualReviewRequired: true } (PR #88 shape) is also caught
  const shopifyTriggerBlockerDef = {
    schema: 'archway.flows.definition.v1',
    slug: 'shopify-trigger-review',
    title: 'Shopify Trigger Review',
    tenant: { connectProfileSlug: 'shopify' },
    trigger: {
      id: 'start',
      type: 'webhook',
      provider: 'shopify',
      manualReviewRequired: true,
      manualReviewReason: 'Shopify Flow trigger requires manual webhook topic mapping.',
    },
    nodes: [{ id: 'placeholder_step', type: 'noop', title: 'Unsupported Action', config: { migrationPlaceholder: true } }],
    edges: [{ from: 'start', port: 'out', to: 'placeholder_step' }],
  };
  const shopifyBlockers = findUnresolvedMigrationBlockers(shopifyTriggerBlockerDef);
  assert.equal(shopifyBlockers.length, 2);
  assert.deepEqual(shopifyBlockers[0], {
    scope: 'trigger',
    nodeId: 'start',
    kind: 'manual_review',
    reasons: ['Shopify Flow trigger requires manual webhook topic mapping.'],
  });
  assert.equal(shopifyBlockers[1].scope, 'node');
  assert.equal(shopifyBlockers[1].nodeId, 'placeholder_step');
  assert.equal(shopifyBlockers[1].kind, 'placeholder');
  assert.ok(shopifyBlockers[1].reasons.length > 0);

  // Minimal PR #88 trigger shape without id or explicit reason
  const minimalTriggerBlockers = findUnresolvedMigrationBlockers({
    trigger: { manualReviewRequired: true },
    nodes: [],
    edges: [],
  });
  assert.equal(minimalTriggerBlockers.length, 1);
  assert.equal(minimalTriggerBlockers[0].scope, 'trigger');
  assert.equal(minimalTriggerBlockers[0].nodeId, 'trigger');
  assert.equal(minimalTriggerBlockers[0].kind, 'manual_review');
  assert.ok(minimalTriggerBlockers[0].reasons.length > 0);

  // 6. Recursive walk across for_each.body.nodes, for_each sequence body, and embedded subflow definitions
  const nestedDef = {
    schema: 'archway.flows.definition.v1',
    slug: 'nested-blockers',
    title: 'Nested Blockers',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'loop_graph',
        type: 'for_each',
        items: { $expr: 'trigger.items' },
        body: {
          nodes: [
            { id: 'inner_placeholder', type: 'noop', config: { migrationPlaceholder: true, placeholderReason: 'Replace inner step.' } },
          ],
          edges: [],
        },
      },
      {
        id: 'loop_seq',
        type: 'for_each',
        items: { $expr: 'trigger.items' },
        body: [
          { id: 'seq_review', type: 'code', config: { manualReviewRequired: true, manualReviewReasons: ['Adapt loop helper'] } },
        ],
      },
      {
        id: 'child_subflow',
        type: 'subflow',
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'child-subflow',
          title: 'Child Subflow',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'sub_start', type: 'subflow', manualReviewRequired: true },
          nodes: [
            { id: 'sub_node', type: 'noop', migrationPlaceholder: true, placeholderReason: 'Subflow placeholder' },
          ],
          edges: [{ from: 'sub_start', port: 'out', to: 'sub_node' }],
        },
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'loop_graph' },
      { from: 'loop_graph', port: 'after_loop', to: 'loop_seq' },
      { from: 'loop_seq', port: 'after_loop', to: 'child_subflow' },
    ],
  };
  const nestedBlockers = findUnresolvedMigrationBlockers(nestedDef);
  assert.deepEqual(
    nestedBlockers.map(b => [b.scope, b.nodeId, b.kind]),
    [
      ['node', 'inner_placeholder', 'placeholder'],
      ['node', 'seq_review', 'manual_review'],
      ['trigger', 'sub_start', 'manual_review'],
      ['node', 'sub_node', 'placeholder'],
    ],
  );
  assert.deepEqual(nestedBlockers[0].reasons, ['Replace inner step.']);
  assert.deepEqual(nestedBlockers[1].reasons, ['Adapt loop helper']);
  assert.deepEqual(nestedBlockers[3].reasons, ['Subflow placeholder']);

  // Defensive checks for null/primitive/cyclic inputs
  assert.deepEqual(findUnresolvedMigrationBlockers(null), []);
  assert.deepEqual(findUnresolvedMigrationBlockers(undefined), []);
  const cyclic = { trigger: { id: 'start', type: 'manual' }, nodes: [], edges: [] };
  cyclic.nodes.push({ id: 'self_subflow', type: 'subflow', definition: cyclic });
  assert.deepEqual(findUnresolvedMigrationBlockers(cyclic), []);
});
