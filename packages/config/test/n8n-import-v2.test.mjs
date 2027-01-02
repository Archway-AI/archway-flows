import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyN8nCredentialMappings, evaluateKernelExpr, importN8nWorkflow, isValidSecretRef, scanRawSecrets, simulateFlowDryRun, validateFlowDefinition } from '../dist/index.js';
import { validateFlow } from '../../kernel-wasm/dist/index.js';

const main = (...outputs) => ({ main: outputs.map(group => group.map(node => ({ node, type: 'main', index: 0 }))) });
const ai = (channel, agent) => ({ [channel]: [[{ node: agent, type: channel, index: 0 }]] });
const manual = { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} };
const splitItems = { name: 'Items', type: 'n8n-nodes-base.splitOut', parameters: { fieldToSplitOut: 'items' } };
const noop = name => ({ name, type: 'n8n-nodes-base.noOp', parameters: {} });
const capItems = maxItems => ({ name: 'Cap', type: 'n8n-nodes-base.limit', parameters: { maxItems } });

async function assertParity(result) {
  const ts = validateFlowDefinition(result.definition, { strict: true });
  assert.deepEqual(
    ts.findings.filter(f => f.severity === 'error'),
    [],
  );
  const wasm = await validateFlow(result.definition);
  assert.deepEqual(wasm.errors, []);
  assert.equal(wasm.valid, true);
}

const warningCodes = result => result.report.warnings.map(w => w.code);

function switchWorkflow(parameters, outputs) {
  return {
    name: 'Switch Routing',
    nodes: [
      manual,
      { name: 'Route', type: 'n8n-nodes-base.switch', typeVersion: 3, parameters },
      noop('Gold'),
      noop('Silver'),
      noop('Other'),
    ],
    connections: { Start: main(['Route']), Route: main(...outputs) },
  };
}

const goldRule = {
  outputKey: 'Gold Tier',
  renameOutput: true,
  conditions: {
    combinator: 'and',
    conditions: [{ leftValue: '={{ $json.tier }}', rightValue: 'gold', operator: { type: 'string', operation: 'equals' } }],
  },
};
const silverRule = {
  conditions: {
    combinator: 'or',
    conditions: [
      { leftValue: '={{ $json.total }}', rightValue: 100, operator: { type: 'number', operation: 'gt' } },
      { leftValue: '={{ $json.vip }}', rightValue: '', operator: { type: 'boolean', operation: 'true' } },
    ],
  },
};

test('switch v3 maps rules, renamed outputs, and the extra fallback output by connection index', async () => {
  const result = importN8nWorkflow(
    switchWorkflow({ rules: { values: [goldRule, silverRule] }, options: { fallbackOutput: 'extra' } }, [['Gold'], ['Silver'], ['Other']]),
  );
  assert.equal(result.ok, true);
  const route = result.definition.nodes.find(n => n.id === 'route');
  assert.equal(route.cases.length, 2);
  assert.equal(route.cases[0].port, 'Gold_Tier');
  assert.deepEqual(route.cases[0].condition, { op: 'eq', path: 'trigger.tier', value: 'gold' });
  assert.equal(route.cases[1].port, 'case_1');
  assert.equal(route.cases[1].condition.op, 'or');
  assert.equal(route.cases[1].condition.children.length, 2);
  const portsByTarget = Object.fromEntries(result.definition.edges.filter(e => e.from === 'route').map(e => [e.to, e.port]));
  assert.deepEqual(portsByTarget, { gold: 'Gold_Tier', silver: 'case_1', other: 'default' });
  assert.equal(warningCodes(result).includes('N8N_SWITCH_CONDITIONS_REVIEW'), false);
  await assertParity(result);
});

test('switch v3 with fallback none drops stray extra connections and keeps rule order', async () => {
  const result = importN8nWorkflow(
    switchWorkflow({ rules: { values: [goldRule, silverRule] }, options: { fallbackOutput: 'none' } }, [['Gold'], ['Silver'], ['Other']]),
  );
  assert.equal(result.ok, true);
  const routeEdges = result.definition.edges.filter(e => e.from === 'route');
  assert.deepEqual(
    routeEdges.map(e => [e.port, e.to]),
    [
      ['Gold_Tier', 'gold'],
      ['case_1', 'silver'],
    ],
  );
  await assertParity(result);
});

test('switch v3 rejects all-matching outputs and numeric fallback outputs instead of silently rerouting', () => {
  const allMatching = importN8nWorkflow(
    switchWorkflow({ rules: { values: [goldRule] }, options: { allMatchingOutputs: true } }, [['Gold']]),
  );
  assert.equal(allMatching.ok, false);
  assert.ok(warningCodes(allMatching).includes('N8N_SWITCH_ALL_MATCHING_UNSUPPORTED'));
  const numeric = importN8nWorkflow(
    switchWorkflow({ rules: { values: [goldRule] }, options: { fallbackOutput: 0 } }, [['Gold']]),
  );
  assert.equal(numeric.ok, false);
  assert.ok(warningCodes(numeric).includes('N8N_SWITCH_FALLBACK_UNSUPPORTED'));
  const many = importN8nWorkflow(
    switchWorkflow({ rules: { values: Array.from({ length: 33 }, () => goldRule) } }, [['Gold']]),
  );
  assert.equal(many.ok, false);
  assert.ok(warningCodes(many).includes('N8N_SWITCH_RULES_UNSUPPORTED'));
  for (const result of [allMatching, numeric, many]) {
    const route = result.definition.nodes.find(n => n.id === 'route');
    assert.equal(route.type, 'noop');
    assert.equal(result.definition.nodes.some(n => n.type === 'switch'), false);
    assert.equal(result.definition.edges.some(e => e.from === 'route'), false);
  }
});

test('switch v3 deduplicates colliding output keys and never emits the reserved default port', async () => {
  const dup = { ...goldRule, outputKey: 'default' };
  const result = importN8nWorkflow(
    switchWorkflow({ rules: { values: [goldRule, { ...goldRule }, dup] } }, [['Gold'], ['Silver'], ['Other']]),
  );
  const route = result.definition.nodes.find(n => n.id === 'route');
  const ports = route.cases.map(c => c.port);
  assert.equal(new Set(ports).size, 3);
  assert.equal(ports.includes('default'), false);
  await assertParity(result);
});

test('a switch without supported rules fails closed with a disconnected placeholder instead of always-true cases', () => {
  const postNode = name => ({ name, type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://hooks.partner.test/route' } });
  for (const parameters of [{ rules: { values: [] } }, { rules: { rules: [{}, {}, {}] } }, {}]) {
    const result = importN8nWorkflow({
      name: 'Empty Switch',
      nodes: [manual, { name: 'Route', type: 'n8n-nodes-base.switch', typeVersion: 3, parameters }, postNode('Notify')],
      connections: { Start: main(['Route']), Route: main(['Notify']) },
    });
    const label = JSON.stringify(parameters);
    assert.equal(result.ok, false, label);
    assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_SWITCH_UNSUPPORTED' && f.severity === 'error'), label);
    assert.equal(result.definition.nodes.find(n => n.id === 'route').type, 'noop', label);
    assert.equal(result.definition.nodes.filter(n => n.type === 'http_request').length, 0, label);
    assert.equal(result.definition.edges.some(e => e.from === 'route'), false, label);
    assert.equal(JSON.stringify(result.definition).includes('"op":"exists","path":"trigger"'), false, label);
    assert.equal(warningCodes(result).includes('N8N_SWITCH_CONDITIONS_REVIEW'), false, label);
  }
});

function loopWorkflow(typeVersion, outputs) {
  return {
    name: 'Batch Loop',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      splitItems,
      { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion, parameters: { batchSize: 5 } },
      { name: 'Notify', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'POST', url: 'https://ops.example.com/notify', sendBody: true, jsonBody: '={{ $json }}' } },
      noop('Finish'),
    ],
    connections: { Start: main(['Items']), Items: main(['Loop']), Loop: main(...outputs), Notify: main(['Loop']) },
  };
}

test('splitInBatches v3 maps to a bounded for_each, flattens the loop-back edge, and scopes body data to loop.item', async () => {
  const result = importN8nWorkflow(loopWorkflow(3, [['Finish'], ['Notify']]));
  assert.equal(result.ok, true);
  const loop = result.definition.nodes.find(n => n.id === 'loop');
  assert.equal(loop.type, 'for_each');
  assert.equal(loop.maxItems, 10000);
  assert.equal(loop.maxConcurrency, 1);
  assert.equal(loop.batchSize, 5);
  assert.deepEqual(loop.items, { $expr: 'steps.items.output' });
  const portsByTarget = Object.fromEntries(result.definition.edges.filter(e => e.from === 'loop').map(e => [e.to, e.port]));
  assert.deepEqual(portsByTarget, { finish: 'after_loop', notify: 'item' });
  assert.equal(result.report.droppedCycles, 1);
  const flattened = result.report.warnings.filter(w => w.code === 'N8N_LOOP_FLATTENED');
  assert.equal(flattened.length, 1);
  assert.equal(flattened[0].nodeId, 'notify');
  const notify = result.definition.nodes.find(n => n.id === 'notify');
  assert.deepEqual(notify.body, { $expr: 'loop.item' });
  assert.match(notify.idempotencyKey.$expr, /loop\.index\)$/);
  await assertParity(result);
});

test('splitInBatches v1 treats output 0 as the loop body and output 1 as done', async () => {
  const result = importN8nWorkflow(loopWorkflow(1, [['Notify'], ['Finish']]));
  const portsByTarget = Object.fromEntries(result.definition.edges.filter(e => e.from === 'loop').map(e => [e.to, e.port]));
  assert.deepEqual(portsByTarget, { notify: 'item', finish: 'after_loop' });
  await assertParity(result);
});

function waitWorkflow(parameters) {
  return {
    name: 'Wait Flow',
    nodes: [{ name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} }, { name: 'Pause', type: 'n8n-nodes-base.wait', parameters }, noop('After')],
    connections: { Start: main(['Pause']), Pause: main(['After']) },
  };
}

test('wait supports timeInterval, specificTime, and webhook/form resume modes', async () => {
  const interval = importN8nWorkflow(waitWorkflow({ resume: 'timeInterval', amount: 2, unit: 'hours' }));
  assert.equal(interval.definition.nodes.find(n => n.id === 'pause').durationSec, 7200);
  await assertParity(interval);

  const absolute = importN8nWorkflow(waitWorkflow({ resume: 'specificTime', dateTime: '2031-02-03T04:05:06+02:00' }));
  const absoluteNode = absolute.definition.nodes.find(n => n.id === 'pause');
  assert.equal(absoluteNode.type, 'wait');
  assert.equal(absoluteNode.waitUntil, '2031-02-03T02:05:06.000Z');
  assert.ok(warningCodes(absolute).includes('N8N_WAIT_SPECIFIC_TIME_ABSOLUTE'));
  await assertParity(absolute);

  const dynamic = importN8nWorkflow(waitWorkflow({ resume: 'specificTime', dateTime: '={{ $json.resumeAt }}' }));
  assert.deepEqual(dynamic.definition.nodes.find(n => n.id === 'pause').waitUntil, { $expr: 'trigger.resumeAt' });
  await assertParity(dynamic);

  const broken = importN8nWorkflow(waitWorkflow({ resume: 'specificTime', dateTime: 'not a date' }));
  assert.equal(broken.ok, false);
  assert.ok(warningCodes(broken).includes('N8N_WAIT_TIME_UNSUPPORTED'));

  for (const resume of ['webhook', 'form']) {
    const held = importN8nWorkflow(waitWorkflow({ resume, limitWaitTime: true, resumeAmount: 30, resumeUnit: 'minutes' }));
    const hold = held.definition.nodes.find(n => n.id === 'pause');
    assert.equal(hold.type, 'hold_until');
    assert.equal(hold.timeoutSec, 1800);
    assert.equal(hold.eventName, `n8n_${resume}_resume_pause`);
    assert.ok(warningCodes(held).includes('N8N_WAIT_RESUME_MIGRATION'));
    assert.deepEqual(
      held.definition.edges.filter(e => e.from === 'pause').map(e => e.port),
      ['matched', 'timeout'],
    );
    assert.deepEqual(
      held.definition.edges.filter(e => e.from === 'pause').map(e => e.to),
      ['after', 'after'],
    );
    await assertParity(held);
  }
  for (const resume of ['webhook', 'form']) {
    const unlimited = importN8nWorkflow(waitWorkflow({ resume }));
    assert.equal(unlimited.ok, false);
    assert.ok(unlimited.report.validation.findings.some(f => f.rule === 'N8N_WAIT_TIMEOUT_REQUIRED' && f.severity === 'error'), JSON.stringify(unlimited.report.validation.findings));
    assert.equal(unlimited.definition.nodes.find(n => n.id === 'pause').type, 'noop');
    assert.equal(unlimited.definition.edges.some(e => e.from === 'pause'), false);
  }
});

function httpWorkflow(parameters, credentials) {
  return {
    name: 'Authed Call',
    nodes: [
      manual,
      {
        name: 'Call',
        type: 'n8n-nodes-base.httpRequest',
        parameters: { method: 'GET', url: 'https://api.example.com/v1/items', ...parameters },
        ...(credentials ? { credentials } : {}),
      },
    ],
    connections: { Start: main(['Call']) },
  };
}

test('httpRequest auth presets become secret-free $secretRef headers and count stripped credentials', async () => {
  const cases = [
    [{ authentication: 'genericCredentialType', genericAuthType: 'httpBearerAuth' }, /^connect:default\/http_bearer_[A-Za-z0-9_]+$/, 'Bearer '],
    [{ authentication: 'genericCredentialType', genericAuthType: 'httpBasicAuth' }, /^connect:default\/http_basic_[A-Za-z0-9_]+$/, 'Basic '],
    [{ authentication: 'genericCredentialType', genericAuthType: 'httpHeaderAuth' }, /^connect:default\/http_header_[A-Za-z0-9_]+$/, undefined],
    [{ authentication: 'genericCredentialType', genericAuthType: 'oAuth2Api' }, /^connect:default\/oauth2_oAuth2Api_[A-Za-z0-9_]+\.access_token$/, 'Bearer '],
    [{ authentication: 'predefinedCredentialType', nodeCredentialType: 'googleSheetsOAuth2Api' }, /^connect:default\/oauth2_googleSheetsOAuth2Api_[A-Za-z0-9_]+\.access_token$/, 'Bearer '],
  ];
  for (const [params, ref, prefix] of cases) {
    const result = importN8nWorkflow(httpWorkflow(params));
    assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
    const call = result.definition.nodes.find(n => n.id === 'call');
    assert.match(call.headers.Authorization.$secretRef, ref);
    assert.equal(call.headers.Authorization.prefix, prefix);
    assert.equal(result.report.strippedCredentials, 0);
    assert.ok(warningCodes(result).includes('N8N_HTTP_AUTH_MAPPED'));
    assert.equal(scanRawSecrets(result.definition).length, 0);
    await assertParity(result);
  }
});

test('credential-less authenticated http nodes scope their fallback secret ref by flow, host and node and fail closed on dynamic hosts', async () => {
  const build = (name, url, extra = {}) => ({
    name,
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      { name: 'Call', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'GET', url, authentication: 'genericCredentialType', genericAuthType: 'httpBearerAuth', ...extra } },
    ],
    connections: { Start: main(['Call']) },
  });
  const secretRef = result => result.definition.nodes.find(n => n.id === 'call').headers.Authorization.$secretRef;
  const first = importN8nWorkflow(build('Billing Sync', 'https://api.alpha.example.com/v1'));
  const second = importN8nWorkflow(build('Support Sync', 'https://api.beta.example.com/v1'));
  const sameHostOtherFlow = importN8nWorkflow(build('Support Sync', 'https://api.alpha.example.com/v1'));
  const repeat = importN8nWorkflow(build('Billing Sync', 'https://api.alpha.example.com/v1'));
  assert.equal(first.ok, true, JSON.stringify(first.report.validation.findings));
  assert.equal(second.ok, true, JSON.stringify(second.report.validation.findings));
  assert.notEqual(secretRef(first), secretRef(second));
  assert.notEqual(secretRef(first), secretRef(sameHostOtherFlow));
  assert.equal(secretRef(first), secretRef(repeat));
  const dynamic = importN8nWorkflow(build('Billing Sync', '={{ $json.target }}'));
  assert.equal(dynamic.ok, false);
  assert.ok(dynamic.report.validation.findings.some(f => f.rule === 'N8N_HTTP_DYNAMIC_HOST_SECRET_FORBIDDEN'));
  const call = dynamic.definition.nodes.find(n => n.id === 'call');
  assert.equal(call.type, 'noop');
  assert.equal(JSON.stringify(dynamic.definition).includes('$secretRef'), false);
  const named = importN8nWorkflow({ ...build('Billing Sync', '={{ $json.target }}'), nodes: [
    { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
    { name: 'Call', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'GET', url: '={{ $json.target }}', authentication: 'genericCredentialType', genericAuthType: 'httpBearerAuth' }, credentials: { httpBearerAuth: { id: '7', name: 'Bearer prod' } } },
  ] });
  assert.equal(named.ok, false);
  assert.equal(named.report.validation.findings.some(f => f.rule === 'N8N_HTTP_CREDENTIAL_AMBIGUOUS'), false);
  assert.ok(named.report.validation.findings.some(f => f.rule === 'N8N_HTTP_DYNAMIC_HOST_SECRET_FORBIDDEN'));
  assert.equal(named.definition.nodes.find(n => n.id === 'call').type, 'noop');
  assert.equal(JSON.stringify(named.definition).includes('$secretRef'), false);
});

test('httpRequest auth does not double count bound credentials, never leaks them, and rejects query auth', async () => {
  const bound = importN8nWorkflow(
    httpWorkflow(
      { authentication: 'genericCredentialType', genericAuthType: 'httpBearerAuth' },
      { httpBearerAuth: { id: '7', name: 'Bearer prod' } },
    ),
  );
  assert.equal(bound.report.strippedCredentials, 1);
  assert.equal(JSON.stringify(bound.definition).includes('Bearer prod'), false);
  const profile = importN8nWorkflow(
    { ...httpWorkflow({ authentication: 'genericCredentialType', genericAuthType: 'oAuth2Api' }) },
    { connectProfileSlug: 'store-primary' },
  );
  assert.match(profile.definition.nodes.find(n => n.id === 'call').headers.Authorization.$secretRef, /^connect:store-primary\/oauth2_oAuth2Api_[A-Za-z0-9_]+\.access_token$/);
  await assertParity(profile);
  const query = importN8nWorkflow(httpWorkflow({ authentication: 'genericCredentialType', genericAuthType: 'httpQueryAuth' }));
  assert.equal(query.ok, false);
  assert.ok(warningCodes(query).includes('N8N_HTTP_AUTH_UNSUPPORTED'));
  const none = importN8nWorkflow(httpWorkflow({ authentication: 'none' }));
  assert.equal(none.definition.nodes.find(n => n.id === 'call').headers, undefined);
  assert.equal(none.report.strippedCredentials, 0);
});

test('httpRequest auth preset replaces an explicit stripped Authorization header without emitting its value', async () => {
  const leaked = ['Bearer', ['tok', 'en', 'value', '123456789012345678'].join('_')].join(' ');
  const result = importN8nWorkflow(
    httpWorkflow({
      authentication: 'genericCredentialType',
      genericAuthType: 'httpBearerAuth',
      sendHeaders: true,
      headerParameters: { parameters: [{ name: 'Authorization', value: leaked }] },
    }),
  );
  const call = result.definition.nodes.find(n => n.id === 'call');
  assert.deepEqual(Object.keys(call.headers), ['Authorization']);
  assert.match(call.headers.Authorization.$secretRef, /^connect:default\/http_bearer_[A-Za-z0-9_]+$/);
  assert.equal(call.headers.Authorization.prefix, 'Bearer ');
  assert.equal(JSON.stringify(result.definition).includes('123456789012345678'), false);
  await assertParity(result);
});

function agentWorkflow(agentParameters, subNodes, connections) {
  return {
    name: 'Support Agent',
    nodes: [
      { name: 'Chat', type: '@n8n/n8n-nodes-langchain.chatTrigger', parameters: {} },
      { name: 'Agent', type: '@n8n/n8n-nodes-langchain.agent', parameters: agentParameters },
      ...subNodes,
    ],
    connections: { Chat: main(['Agent']), ...connections },
  };
}

test('langchain agent wires ai_tool, ai_languageModel, and ai_outputParser sub-nodes without orphan warnings', async () => {
  const result = importN8nWorkflow(
    agentWorkflow(
      { text: 'Triage this ticket', options: { systemMessage: 'You are a careful support triager.', maxIterations: 4 } },
      [
        { name: 'Slack Tool', type: 'n8n-nodes-base.slackTool', parameters: { resource: 'message', operation: 'post' } },
        { name: 'Shopify Tool', type: 'n8n-nodes-base.shopifyTool', parameters: { resource: 'order', operation: 'get' } },
        { name: 'Calculator', type: '@n8n/n8n-nodes-langchain.toolCalculator', parameters: {} },
        { name: 'Model', type: '@n8n/n8n-nodes-langchain.lmChatOpenAi', parameters: { options: { maxTokens: 512, temperature: 0.2 } } },
        {
          name: 'Parser',
          type: '@n8n/n8n-nodes-langchain.outputParserStructured',
          parameters: { schemaType: 'fromJson', jsonSchemaExample: '{"priority":"high","score":1.5,"tags":["a"],"escalate":true}' },
        },
      ],
      {
        'Slack Tool': ai('ai_tool', 'Agent'),
        'Shopify Tool': ai('ai_tool', 'Agent'),
        Calculator: ai('ai_tool', 'Agent'),
        Model: ai('ai_languageModel', 'Agent'),
        Parser: ai('ai_outputParser', 'Agent'),
      },
    ),
  );
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const agent = result.definition.nodes.find(n => n.id === 'agent');
  assert.deepEqual(agent.allowedTools, ['shopify_get_order']);
  assert.ok(warningCodes(result).includes('N8N_AGENT_WRITE_TOOL_REQUIRES_GOVERNANCE'));
  assert.equal(agent.instructions, 'You are a careful support triager.\n\nTriage this ticket');
  assert.equal(agent.maxSteps, 4);
  assert.equal(agent.maxOutputTokens, 512);
  assert.equal(agent.temperature, 0.2);
  assert.deepEqual(agent.outputSchema, {
    type: 'object',
    properties: {
      priority: { type: 'string' },
      score: { type: 'number' },
      tags: { type: 'array', items: { type: 'string' } },
      escalate: { type: 'boolean' },
    },
    required: ['priority', 'score', 'tags', 'escalate'],
    additionalProperties: false,
  });
  const codes = warningCodes(result);
  assert.equal(codes.includes('N8N_ORPHAN_SKIPPED'), false);
  assert.equal(codes.includes('N8N_AGENT_TOOLS_REVIEW'), false);
  assert.equal(codes.filter(c => c === 'N8N_AGENT_TOOL_UNMAPPED').length, 1);
  await assertParity(result);
});

test('langchain agent accepts manual JSON schemas, dynamic prompts, and keeps bounded defaults without sub-nodes', async () => {
  const manualSchema = { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] };
  const withManual = importN8nWorkflow(
    agentWorkflow(
      { text: '={{ $json.message }}' },
      [
        { name: 'Shopify Tool', type: 'n8n-nodes-base.shopifyTool', parameters: { resource: 'order', operation: 'get' } },
        { name: 'Parser', type: '@n8n/n8n-nodes-langchain.outputParserStructured', parameters: { schemaType: 'manual', inputSchema: JSON.stringify(manualSchema) } },
      ],
      { 'Shopify Tool': ai('ai_tool', 'Agent'), Parser: ai('ai_outputParser', 'Agent') },
    ),
  );
  const agent = withManual.definition.nodes.find(n => n.id === 'agent');
  assert.deepEqual(agent.outputSchema, manualSchema);
  assert.deepEqual(agent.input, { $expr: 'trigger.message' });
  assert.deepEqual(agent.allowedTools, ['shopify_get_order']);
  assert.equal(agent.maxSteps, 6);
  assert.equal(warningCodes(withManual).includes('N8N_AGENT_TOOLS_REVIEW'), false);
  await assertParity(withManual);

  const bare = importN8nWorkflow(agentWorkflow({}, [], {}));
  assert.equal(bare.ok, false);
  assert.equal(bare.definition.nodes.find(n => n.id === 'agent').type, 'noop');
  assert.ok(bare.report.validation.findings.some(f => f.rule === 'N8N_AGENT_NO_USABLE_TOOLS'));
});

test('langchain agent does not copy secrets from prompts or schemas into the definition', () => {
  const secret = ['sk', 'live', '123456789012345678901234'].join('_');
  const result = importN8nWorkflow(
    agentWorkflow(
      { text: `Use key ${secret} to call the API`, options: { systemMessage: `Bearer ${secret}` } },
      [{ name: 'Parser', type: '@n8n/n8n-nodes-langchain.outputParserStructured', parameters: { schemaType: 'fromJson', jsonSchemaExample: JSON.stringify({ note: secret }) } }],
      { Parser: ai('ai_outputParser', 'Agent') },
    ),
  );
  assert.equal(JSON.stringify(result.definition).includes(secret), false);
  assert.equal(scanRawSecrets(result.definition).length, 0);
});

test('ai sub-nodes that are not connected to an agent still surface orphan warnings', () => {
  const result = importN8nWorkflow(
    agentWorkflow({}, [{ name: 'Stray Tool', type: 'n8n-nodes-base.slackTool', parameters: {} }], {}),
  );
  assert.ok(warningCodes(result).includes('N8N_ORPHAN_SKIPPED'));
});

test('splitInBatches after a webhook split out simulates in strict mode without INVALID_FOREACH', async () => {
  const result = importN8nWorkflow(loopWorkflow(3, [['Finish'], ['Notify']]));
  const sim = await simulateFlowDryRun(result.definition, {
    strictKernelExpr: true,
    triggerPayload: { items: [{ id: 1 }, { id: 2 }] },
    onReadOnlyTool: async () => ({}),
  });
  assert.equal(sim.error === 'INVALID_FOREACH', false, sim.error);
  assert.equal(sim.ok, true, sim.error);
});

test('disabled agent sub-nodes are not wired into the agent', async () => {
  const result = importN8nWorkflow(
    agentWorkflow(
      { text: 'Triage' },
      [
        { name: 'Slack Tool', type: 'n8n-nodes-base.slackTool', parameters: { resource: 'message', operation: 'post' }, disabled: true },
        { name: 'Shopify Tool', type: 'n8n-nodes-base.shopifyTool', parameters: { resource: 'order', operation: 'get' } },
        { name: 'Model', type: '@n8n/n8n-nodes-langchain.lmChatOpenAi', parameters: { options: { maxTokens: 111 } }, disabled: true },
        { name: 'Parser', type: '@n8n/n8n-nodes-langchain.outputParserStructured', parameters: { schemaType: 'manual', inputSchema: JSON.stringify({ type: 'object', properties: { v: { type: 'string' } }, required: ['v'] }) }, disabled: true },
      ],
      {
        'Slack Tool': ai('ai_tool', 'Agent'),
        'Shopify Tool': ai('ai_tool', 'Agent'),
        Model: ai('ai_languageModel', 'Agent'),
        Parser: ai('ai_outputParser', 'Agent'),
      },
    ),
  );
  const agent = result.definition.nodes.find(n => n.id === 'agent');
  assert.deepEqual(agent.allowedTools, ['shopify_get_order']);
  assert.equal(agent.maxOutputTokens, undefined);
  assert.deepEqual(agent.outputSchema, { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false });
  assert.equal(warningCodes(result).filter(c => c === 'N8N_AGENT_SUBNODE_DISABLED').length, 3);
  await assertParity(result);
});

test('agent tools require an exact resource and operation mapping', async () => {
  const result = importN8nWorkflow(
    agentWorkflow(
      { text: 'Triage' },
      [
        { name: 'Slack Lookup', type: 'n8n-nodes-base.slackTool', parameters: { resource: 'channel', operation: 'getAll' } },
        { name: 'Slack Post', type: 'n8n-nodes-base.slackTool', parameters: { resource: 'message', operation: 'post' } },
      ],
      { 'Slack Lookup': ai('ai_tool', 'Agent'), 'Slack Post': ai('ai_tool', 'Agent') },
    ),
  );
  const agent = result.definition.nodes.find(n => n.id === 'agent');
  assert.equal(agent.type, 'noop');
  assert.equal(result.ok, false);
  assert.ok(warningCodes(result).includes('N8N_AGENT_WRITE_TOOL_REQUIRES_GOVERNANCE'));
  const unmapped = result.report.warnings.filter(w => w.code === 'N8N_AGENT_TOOL_UNMAPPED');
  assert.equal(unmapped.length, 1);
  assert.match(unmapped[0].message, /Slack Lookup/);

  const lookupOnly = importN8nWorkflow(
    agentWorkflow(
      { text: 'Triage' },
      [{ name: 'Slack Lookup', type: 'n8n-nodes-base.slackTool', parameters: { resource: 'channel', operation: 'getAll' } }],
      { 'Slack Lookup': ai('ai_tool', 'Agent') },
    ),
  );
  assert.equal(lookupOnly.definition.nodes.find(n => n.id === 'agent').type, 'noop');
  assert.ok(warningCodes(lookupOnly).includes('N8N_AGENT_TOOL_UNMAPPED'));
});

function runHoldKey(result, holdId, trigger) {
  const hold = result.definition.nodes.find(n => n.id === holdId);
  const keyNodeId = hold.correlationKey.$expr.split('.')[1];
  const keyNode = result.definition.nodes.find(n => n.id === keyNodeId);
  assert.equal(keyNode.type, 'code');
  const run = new Function(`${keyNode.code.replace('export default function run', 'return function run')}`)();
  return run(trigger).key;
}

test('hold_until correlationKey is always a non-empty string', async () => {
  const result = importN8nWorkflow(waitWorkflow({ resume: 'webhook', limitWaitTime: true, resumeAmount: 1, resumeUnit: 'hours' }));
  const hold = result.definition.nodes.find(n => n.id === 'pause');
  assert.equal(hold.type, 'hold_until');
  assert.match(hold.correlationKey.$expr, /^steps\.[a-z_0-9]+\.output\.key$/);
  assert.equal(runHoldKey(result, 'pause', { id: 12345 }), '12345');
  const empty = runHoldKey(result, 'pause', {});
  assert.equal(typeof empty, 'string');
  assert.ok(empty.length > 0);
  assert.equal(runHoldKey(result, 'pause', { deliveryId: 'd-1', id: 9 }), 'd-1');
  await assertParity(result);
});

test('http auth secret refs use the configured connect profile', async () => {
  const wf = {
    name: 'Profile Auth',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      { name: 'Call', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'GET', url: 'https://api.example.com/x', authentication: 'genericCredentialType', genericAuthType: 'httpBearerAuth' } },
    ],
    connections: { Start: main(['Call']) },
  };
  const result = importN8nWorkflow(wf, { connectProfileSlug: 'acme' });
  const call = result.definition.nodes.find(n => n.id === 'call');
  assert.match(call.headers.Authorization.$secretRef, /^connect:acme\/http_bearer_[A-Za-z0-9_]+$/);
  assert.equal(call.headers.Authorization.prefix, 'Bearer ');
  assert.equal(JSON.stringify(result.definition).includes('env:'), false);
  await assertParity(result);
});

test('distinct n8n credentials get distinct secret refs and shared credentials share one', async () => {
  const call = (name, credentials) => ({
    name,
    type: 'n8n-nodes-base.httpRequest',
    parameters: { method: 'GET', url: 'https://api.example.com/x', authentication: 'genericCredentialType', genericAuthType: 'httpBearerAuth' },
    credentials,
  });
  const result = importN8nWorkflow({
    name: 'Two Creds',
    nodes: [
      manual,
      call('A', { httpBearerAuth: { id: '1', name: 'Prod' } }),
      call('B', { httpBearerAuth: { id: '1', name: 'Prod' } }),
      call('C', { httpBearerAuth: { id: '2', name: 'Staging' } }),
    ],
    connections: { Start: main(['A', 'B', 'C']) },
  });
  const ref = id => result.definition.nodes.find(n => n.id === id).headers.Authorization.$secretRef;
  assert.equal(ref('a'), ref('b'));
  assert.notEqual(ref('a'), ref('c'));
  assert.ok(ref('a').length - 'connect:'.length <= 161);
  await assertParity(result);
});

test('agent read-only tools wire into allowedTools while write tools are omitted with a governance warning', async () => {
  const result = importN8nWorkflow(
    agentWorkflow(
      { text: 'Triage' },
      [
        { name: 'Shopify Tool', type: 'n8n-nodes-base.shopifyTool', parameters: { resource: 'order', operation: 'get' } },
        { name: 'Resend Tool', type: 'n8n-nodes-base.resendTool', parameters: { resource: 'email', operation: 'send' } },
      ],
      { 'Shopify Tool': ai('ai_tool', 'Agent'), 'Resend Tool': ai('ai_tool', 'Agent') },
    ),
  );
  const agent = result.definition.nodes.find(n => n.id === 'agent');
  assert.deepEqual(agent.allowedTools, ['shopify_get_order']);
  const governance = result.report.warnings.filter(w => w.code === 'N8N_AGENT_WRITE_TOOL_REQUIRES_GOVERNANCE');
  assert.equal(governance.length, 1);
  assert.match(governance[0].message, /resend_send_email/);
  await assertParity(result);
});

test('expressions downstream of a webhook or form wait read the resumed payload', async () => {
  for (const resume of ['webhook', 'form']) {
    const result = importN8nWorkflow({
      name: 'Resume',
      nodes: [
        manual,
        { name: 'Pause', type: 'n8n-nodes-base.wait', parameters: { resume, limitWaitTime: true, resumeAmount: 1, resumeUnit: 'hours' } },
        { name: 'Check', type: 'n8n-nodes-base.if', typeVersion: 2, parameters: { conditions: { conditions: [{ leftValue: '={{ $json.answer }}', rightValue: 'yes', operator: { type: 'string', operation: 'equals' } }] } } },
        noop('Yes'),
      ],
      connections: { Start: main(['Pause']), Pause: main(['Check']), Check: main(['Yes']) },
    });
    const serialized = JSON.stringify(result.definition);
    assert.ok(/steps\.pause_resolved\.output\.f0/.test(serialized), serialized);
    assert.equal(serialized.includes('output.data'), false);
    assert.equal(serialized.includes('steps.pause.output.answer'), false);
  }
});

test('splitInBatches after an http_request iterates the response body and processes every item', async () => {
  const result = importN8nWorkflow({
    name: 'Fetch Then Batch',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      { name: 'Fetch', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'GET', url: 'https://api.example.com/rows' } },
      { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } },
      noop('Handle'),
    ],
    connections: { Start: main(['Fetch']), Fetch: main(['Loop']), Loop: main([], ['Handle']), Handle: main(['Loop']) },
  });
  const fetchNode = result.definition.nodes.find(n => n.type === 'http_request');
  const loopNode = result.definition.nodes.find(n => n.type === 'for_each');
  const extractNode = result.definition.nodes.find(n => n.type === 'split_out');
  assert.deepEqual(loopNode.items, { $expr: `steps.${extractNode.id}.output` });
  assert.equal(result.definition.nodes.some(n => n.type === 'limit'), false);
  await assertParity(result);
  const sim = await simulateFlowDryRun(result.definition, {
    strictKernelExpr: true,
    triggerPayload: {},
    pinData: { [fetchNode.id]: { status: 200, headers: {}, body: [{ id: 1 }, { id: 2 }] } },
  });
  assert.notEqual(sim.error, 'INVALID_FOREACH', sim.error);
  assert.equal(sim.ok, true, sim.error);
  assert.equal(sim.steps.filter(step => step.nodeId === 'handle').length, 2);
  assert.equal(sim.steps.find(step => step.nodeId === 'loop').output.count, 2);
});

test('agent tools with fixed resource restrictions are never widened into allowedTools', async () => {
  const pinned = importN8nWorkflow(
    agentWorkflow(
      { text: 'Triage' },
      [
        { name: 'Sheets Tool', type: 'n8n-nodes-base.googleSheetsTool', parameters: { resource: 'sheet', operation: 'read', documentId: { __rl: true, mode: 'id', value: 'sheet-123' }, sheetName: { __rl: true, mode: 'name', value: 'Orders' } } },
        { name: 'Shopify Tool', type: 'n8n-nodes-base.shopifyTool', parameters: { resource: 'order', operation: 'get', orderId: '1001' } },
        { name: 'Slack Tool', type: 'n8n-nodes-base.slackTool', parameters: { resource: 'message', operation: 'getAll', channelId: { __rl: true, mode: 'id', value: 'C123' } } },
      ],
      { 'Sheets Tool': ai('ai_tool', 'Agent'), 'Shopify Tool': ai('ai_tool', 'Agent'), 'Slack Tool': ai('ai_tool', 'Agent') },
    ),
  );
  const agent = pinned.definition.nodes.find(n => n.id === 'agent');
  assert.equal(agent.type, 'noop');
  assert.equal(pinned.ok, false);
  assert.equal(JSON.stringify(pinned.definition).includes('commerce_get_order'), false);
  assert.equal(warningCodes(pinned).filter(c => c === 'N8N_AGENT_TOOL_SCOPE_RESTRICTIONS_UNSUPPORTED').length, 3);
  const unrestricted = importN8nWorkflow(
    agentWorkflow(
      { text: 'Triage' },
      [
        { name: 'Sheets Tool', type: 'n8n-nodes-base.googleSheetsTool', parameters: { resource: 'sheet', operation: 'read', documentId: '={{ $fromAI("doc") }}' } },
        { name: 'Shopify Tool', type: 'n8n-nodes-base.shopifyTool', parameters: { resource: 'order', operation: 'get' } },
      ],
      { 'Sheets Tool': ai('ai_tool', 'Agent'), 'Shopify Tool': ai('ai_tool', 'Agent') },
    ),
  );
  assert.deepEqual(unrestricted.definition.nodes.find(n => n.id === 'agent').allowedTools, ['google_sheets_read_range', 'shopify_get_order']);
  assert.equal(warningCodes(unrestricted).includes('N8N_AGENT_TOOL_SCOPE_RESTRICTIONS_UNSUPPORTED'), false);
  await assertParity(unrestricted);
});

test('explicit read bounds on an agent tool are never dropped into an unrestricted list tool', async () => {
  const build = parameters => importN8nWorkflow(
    agentWorkflow(
      { text: 'Triage' },
      [{ name: 'Shopify Tool', type: 'n8n-nodes-base.shopifyTool', parameters: { resource: 'order', operation: 'getAll', ...parameters } }],
      { 'Shopify Tool': ai('ai_tool', 'Agent') },
    ),
  );
  for (const parameters of [{ returnAll: false, limit: 1 }, { returnAll: false }, { limit: 5 }]) {
    const bounded = build(parameters);
    assert.equal(JSON.stringify(bounded.definition).includes('shopify_list_orders'), false, JSON.stringify(parameters));
    assert.ok(warningCodes(bounded).includes('N8N_AGENT_TOOL_SCOPE_RESTRICTIONS_UNSUPPORTED'), JSON.stringify(parameters));
  }
  const unbounded = build({ returnAll: true });
  assert.deepEqual(unbounded.definition.nodes.find(n => n.id === 'agent').allowedTools, ['shopify_list_orders']);
});

test('manual agent output schemas outside the worker subset fail closed', () => {
  for (const schema of [
    { type: 'object', properties: { a: { oneOf: [{ type: 'string' }, { type: 'number' }] } }, required: ['a'] },
    { type: 'object', properties: { a: { $ref: '#/definitions/x' } } },
    { type: 'object', anyOf: [{ type: 'object' }] },
  ]) {
    const result = importN8nWorkflow(
      agentWorkflow(
        { text: 'Triage' },
        [{ name: 'Parser', type: '@n8n/n8n-nodes-langchain.outputParserStructured', parameters: { schemaType: 'manual', inputSchema: JSON.stringify(schema) } }],
        { Parser: ai('ai_outputParser', 'Agent') },
      ),
    );
    assert.equal(result.ok, false);
    assert.ok(warningCodes(result).includes('N8N_AGENT_OUTPUT_SCHEMA_UNSUPPORTED'));
  }
});

test('switch rules containing a malformed entry are rejected instead of shifting output ports', () => {
  const result = importN8nWorkflow(switchWorkflow({ rules: { values: [goldRule, 'not-a-rule', silverRule] } }, [['Gold'], ['Silver'], ['Other']]));
  assert.equal(result.ok, false);
  assert.ok(warningCodes(result).includes('N8N_SWITCH_RULE_MALFORMED'));
});

test('runtime workflow expressions on agent tool scoping parameters are fixed restrictions, not AI-controlled', () => {
  const result = importN8nWorkflow(
    agentWorkflow(
      { text: 'Triage' },
      [{ name: 'Shopify Tool', type: 'n8n-nodes-base.shopifyTool', parameters: { resource: 'order', operation: 'get', orderId: '={{ $json.orderId }}' } }],
      { 'Shopify Tool': ai('ai_tool', 'Agent') },
    ),
  );
  assert.equal(result.definition.nodes.find(n => n.id === 'agent').type, 'noop');
  assert.ok(warningCodes(result).includes('N8N_AGENT_TOOL_SCOPE_RESTRICTIONS_UNSUPPORTED'));
});

test('only a bare $fromAI call is unrestricted; wrapped or constrained expressions pin the tool scope', () => {
  const build = orderId => importN8nWorkflow(
    agentWorkflow(
      { text: 'Triage' },
      [{ name: 'Shopify Tool', type: 'n8n-nodes-base.shopifyTool', parameters: { resource: 'order', operation: 'get', orderId } }],
      { 'Shopify Tool': ai('ai_tool', 'Agent') },
    ),
  );
  for (const expr of [
    "={{ $fromAI('orderId') === '100' ? '100' : '200' }}",
    "={{ $fromAI('id') || 'fixed' }}",
    "={{ 'prefix_' + $fromAI('id') }}",
    "={{ $fromAI('a') + $fromAI('b') }}",
    "={{ $fromAI('id', 'desc', 'string', 'fallback') }}",
    "={{ $fromAI('id').toUpperCase() }}",
  ]) {
    const result = build(expr);
    assert.ok(warningCodes(result).includes('N8N_AGENT_TOOL_SCOPE_RESTRICTIONS_UNSUPPORTED'), expr);
    assert.equal(result.definition.nodes.find(n => n.id === 'agent').type, 'noop', expr);
  }
  for (const expr of ["={{ $fromAI('id') }}", "={{ $fromAI('id', 'The order id', 'string') }}"]) {
    const result = build(expr);
    assert.deepEqual(result.definition.nodes.find(n => n.id === 'agent').allowedTools, ['shopify_get_order'], expr);
  }
});

test('an agent whose tools are all disabled, restricted, write-only or unsupported never receives a fallback tool', () => {
  const result = importN8nWorkflow(
    agentWorkflow(
      { text: 'Triage' },
      [
        { name: 'Off', type: 'n8n-nodes-base.shopifyTool', parameters: { resource: 'order', operation: 'get' }, disabled: true },
        { name: 'Pinned', type: 'n8n-nodes-base.shopifyTool', parameters: { resource: 'order', operation: 'get', orderId: '1001' } },
        { name: 'Write', type: 'n8n-nodes-base.slackTool', parameters: { resource: 'message', operation: 'post' } },
        { name: 'Calc', type: '@n8n/n8n-nodes-langchain.toolCalculator', parameters: {} },
      ],
      { Off: ai('ai_tool', 'Agent'), Pinned: ai('ai_tool', 'Agent'), Write: ai('ai_tool', 'Agent'), Calc: ai('ai_tool', 'Agent') },
    ),
  );
  assert.equal(result.ok, false);
  assert.equal(JSON.stringify(result.definition).includes('commerce_get_order'), false);
  assert.equal(result.definition.nodes.find(n => n.id === 'agent').type, 'noop');
  assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_AGENT_NO_USABLE_TOOLS'));
});

test('split in batches completion branch fails closed for every executable consumer instead of emitting a synthetic summary', () => {
  const build = expr => importN8nWorkflow({
    name: 'Batch Done',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      splitItems,
      { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 5 } },
      noop('Body'),
      { name: 'After', type: 'n8n-nodes-base.set', parameters: { assignments: { assignments: [{ name: 'val', value: expr }] } } },
    ],
    connections: { Start: main(['Items']), Items: main(['Loop']), Loop: main(['After'], ['Body']), Body: main(['Loop']) },
  });
  for (const expr of ['={{ $json.sku }}', '={{ $json.count }}', '={{ $json.batchCount }}', '={{ $json.results }}', '={{ $json }}']) {
    const result = build(expr);
    assert.equal(result.ok, false, expr);
    assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_SPLIT_IN_BATCHES_DONE_UNSUPPORTED' && f.severity === 'error'), expr);
    assert.equal(result.definition.nodes.find(n => n.id === 'after').type, 'noop', expr);
    assert.equal(result.definition.nodes.some(n => n.id === 'loop_summary'), false, expr);
    assert.equal(result.definition.edges.some(e => e.from === 'after'), false, expr);
  }
});

test('manual agent output schema enum and const values must satisfy sibling constraints', () => {
  for (const property of [
    { type: 'string', enum: [1] },
    { type: 'integer', const: 'abc' },
    { type: 'string', maxLength: 2, enum: ['abc'] },
    { type: 'integer', minimum: 5, enum: [1, 7] },
  ]) {
    const result = importN8nWorkflow(
      agentWorkflow(
        { text: 'Triage' },
        [
          { name: 'Shopify Tool', type: 'n8n-nodes-base.shopifyTool', parameters: { resource: 'order', operation: 'get' } },
          { name: 'Parser', type: '@n8n/n8n-nodes-langchain.outputParserStructured', parameters: { schemaType: 'manual', inputSchema: JSON.stringify({ type: 'object', properties: { a: property }, required: ['a'] }) } },
        ],
        { 'Shopify Tool': ai('ai_tool', 'Agent'), Parser: ai('ai_outputParser', 'Agent') },
      ),
    );
    assert.equal(result.ok, false, JSON.stringify(property));
    assert.ok(warningCodes(result).includes('N8N_AGENT_OUTPUT_SCHEMA_UNSUPPORTED') || result.report.validation.findings.some(f => f.rule === 'N8N_AGENT_OUTPUT_SCHEMA_UNSUPPORTED'));
  }
});

test('malformed manual agent output schema JSON fails closed', () => {
  for (const parameters of [
    { schemaType: 'manual', inputSchema: '{"type": "object", ' },
    { schemaType: 'manual', manualSchema: 'not json' },
    { schemaType: 'manual', inputSchema: '[1, 2]' },
    { jsonSchemaExample: '{"a": ' },
  ]) {
    const result = importN8nWorkflow(
      agentWorkflow({ text: 'Triage' }, [{ name: 'Parser', type: '@n8n/n8n-nodes-langchain.outputParserStructured', parameters }], { Parser: ai('ai_outputParser', 'Agent') }),
    );
    assert.equal(result.ok, false);
    assert.ok(warningCodes(result).includes('N8N_AGENT_OUTPUT_SCHEMA_UNSUPPORTED'));
  }
});

test('nested splitInBatches inner loop claims its own body so $json resolves to the inner loop item', async () => {
  const result = importN8nWorkflow({
    name: 'Nested Batches',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      splitItems,
      { name: 'Outer', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } },
      { name: 'Lines', type: 'n8n-nodes-base.splitOut', parameters: { fieldToSplitOut: 'lines' } },
      { name: 'Inner', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } },
      { name: 'Notify', type: 'n8n-nodes-base.set', parameters: { assignments: { assignments: [{ name: 'val', value: '={{ $json.sku }}' }] } } },
      noop('Finish'),
    ],
    connections: { Start: main(['Items']), Items: main(['Outer']), Outer: main(['Finish'], ['Lines']), Lines: main(['Inner']), Inner: main(['Outer'], ['Notify']), Notify: main(['Inner']) },
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  assert.deepEqual(result.definition.nodes.find(n => n.id === 'inner').items, { $expr: 'steps.lines.output' });
  const notify = result.definition.nodes.find(n => n.id === 'notify');
  assert.deepEqual(notify.fields.val, { $expr: 'loop.item.sku' });
  await assertParity(result);
  const sim = await simulateFlowDryRun(result.definition, {
    strictKernelExpr: true,
    triggerPayload: { items: [{ lines: [{ sku: 'a' }] }, { lines: [{ sku: 'b' }] }] },
  });
  assert.equal(sim.ok, true, sim.error);
  assert.deepEqual(sim.steps.filter(step => step.nodeId === 'notify').map(step => step.output.val), ['a', 'b']);
});

test('splitInBatches without a loop-back edge fails closed while a looped one imports', async () => {
  const build = connections => ({
    name: 'Batches',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      splitItems,
      { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } },
      noop('Work'),
      noop('Finish'),
    ],
    connections,
  });
  const looped = importN8nWorkflow(build({ Start: main(['Items']), Items: main(['Loop']), Loop: main(['Finish'], ['Work']), Work: main(['Loop']) }));
  assert.equal(looped.ok, true, JSON.stringify(looped.report.validation.findings));
  assert.equal(looped.definition.nodes.find(n => n.id === 'loop').type, 'for_each');
  assert.ok(warningCodes(looped).includes('N8N_LOOP_FLATTENED'));
  const unlooped = importN8nWorkflow(build({ Start: main(['Items']), Items: main(['Loop']), Loop: main(['Finish'], ['Work']) }));
  assert.equal(unlooped.ok, false);
  assert.ok(unlooped.report.validation.findings.some(f => f.rule === 'N8N_SPLIT_IN_BATCHES_NO_LOOPBACK'));
});

test('switch rules after an http_request read the response body', async () => {
  const result = importN8nWorkflow({
    name: 'Http Switch',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      { name: 'Fetch', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'GET', url: 'https://api.example.com/tier' } },
      {
        name: 'Route',
        type: 'n8n-nodes-base.switch',
        typeVersion: 3,
        parameters: {
          rules: {
            values: [
              {
                conditions: {
                  combinator: 'and',
                  conditions: [{ leftValue: '={{ $json.tier }}', rightValue: 'gold', operator: { type: 'string', operation: 'equals' } }],
                },
              },
            ],
          },
          options: { fallbackOutput: 'extra' },
        },
      },
      noop('Gold Action'),
      noop('Fallback Action'),
    ],
    connections: { Start: main(['Fetch']), Fetch: main(['Route']), Route: main(['Gold Action'], ['Fallback Action']) },
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const route = result.definition.nodes.find(n => n.id === 'route');
  const extract = result.definition.nodes.find(n => n.id === 'fetch_route');
  assert.equal(extract.type, 'transform');
  assert.deepEqual(extract.input, { $expr: 'steps.fetch.output' });
  assert.deepEqual(extract.pick, []);
  assert.deepEqual(extract.fields, { v: { $expr: 'steps.fetch.output.body.tier' } });
  assert.equal(route.cases[0].condition.path, 'steps.fetch_route.output.v');
  assert.deepEqual(result.definition.edges.filter(e => e.from === 'fetch').map(e => e.to), ['fetch_route']);
  assert.deepEqual(result.definition.edges.filter(e => e.to === 'route').map(e => e.from), ['fetch_route']);
  await assertParity(result);
  const sim = await simulateFlowDryRun(result.definition, {
    strictKernelExpr: true,
    triggerPayload: {},
    pinData: { fetch: { status: 200, body: { tier: 'gold' } } },
  });
  assert.equal(sim.ok, true, sim.error);
  const visited = sim.steps.map(step => step.nodeId);
  assert.ok(visited.includes('gold_action'));
  assert.equal(visited.includes('fallback_action'), false);
});

test('agent automatic chat input maps to the trigger and unsupported prompts fail closed', async () => {
  const tool = { name: 'Shopify Tool', type: 'n8n-nodes-base.shopifyTool', parameters: { resource: 'order', operation: 'get' } };
  const wire = { 'Shopify Tool': ai('ai_tool', 'Agent') };
  const auto = importN8nWorkflow(agentWorkflow({ promptType: 'auto' }, [tool], wire));
  assert.equal(auto.ok, true, JSON.stringify(auto.report.validation.findings));
  assert.deepEqual(auto.definition.nodes.find(n => n.id === 'agent').input, { $expr: 'trigger.message' });
  const omitted = importN8nWorkflow(agentWorkflow({}, [tool], wire));
  assert.deepEqual(omitted.definition.nodes.find(n => n.id === 'agent').input, { $expr: 'trigger.message' });
  const unsupported = importN8nWorkflow(agentWorkflow({ promptType: 'define', text: '={{ $json.a.map(x => x.b).join(",") }}' }, [tool], wire));
  assert.equal(unsupported.ok, false);
  assert.ok(unsupported.report.validation.findings.some(f => f.rule === 'N8N_AGENT_PROMPT_UNSUPPORTED'));
});

test('agent manual output schemas with sensitive property defaults fail closed and are stripped', () => {
  const build = schema =>
    importN8nWorkflow(
      agentWorkflow(
        { text: 'Triage' },
        [
          { name: 'Shopify Tool', type: 'n8n-nodes-base.shopifyTool', parameters: { resource: 'order', operation: 'get' } },
          { name: 'Parser', type: '@n8n/n8n-nodes-langchain.outputParserStructured', parameters: { schemaType: 'manual', inputSchema: JSON.stringify(schema) } },
        ],
        { 'Shopify Tool': ai('ai_tool', 'Agent'), Parser: ai('ai_outputParser', 'Agent') },
      ),
    );
  for (const field of ['default', 'const', 'examples']) {
    const value = field === 'examples' ? ['plaintext-pass'] : 'plaintext-pass';
    const result = build({ type: 'object', properties: { password: { type: 'string', [field]: value } } });
    assert.equal(result.ok, false, field);
    assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_AGENT_OUTPUT_SCHEMA_UNSUPPORTED'), field);
    assert.equal(JSON.stringify(result.definition).includes('plaintext-pass'), false, field);
  }
  const clean = build({ type: 'object', properties: { verdict: { type: 'string', default: 'ok' } } });
  assert.equal(clean.ok, true, JSON.stringify(clean.report.validation.findings));
});

test('splitInBatches fails closed when a loop body branch exits without looping back', async () => {
  const ifNode = { name: 'Check', type: 'n8n-nodes-base.if', typeVersion: 2, parameters: { conditions: { conditions: [{ leftValue: '={{ $json.ok }}', rightValue: 'yes', operator: { type: 'string', operation: 'equals' } }] } } };
  const build = connections => ({
    name: 'Conditional Loop',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      splitItems,
      { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } },
      ifNode,
      noop('Retry'),
      noop('Bail'),
      noop('Finish'),
    ],
    connections,
  });
  const conditional = importN8nWorkflow(build({ Start: main(['Items']), Items: main(['Loop']), Loop: main(['Finish'], ['Check']), Check: main(['Retry'], []), Retry: main(['Loop']) }));
  assert.equal(conditional.ok, false);
  assert.ok(conditional.report.validation.findings.some(f => f.rule === 'N8N_SPLIT_IN_BATCHES_CONDITIONAL_LOOPBACK'));
  const exitsWithBranch = importN8nWorkflow(build({ Start: main(['Items']), Items: main(['Loop']), Loop: main(['Finish'], ['Check']), Check: main(['Retry'], ['Bail']), Retry: main(['Loop']) }));
  assert.equal(exitsWithBranch.ok, false);
  assert.ok(exitsWithBranch.report.validation.findings.some(f => f.rule === 'N8N_SPLIT_IN_BATCHES_CONDITIONAL_LOOPBACK'));
  const bothLoop = importN8nWorkflow(build({ Start: main(['Items']), Items: main(['Loop']), Loop: main(['Finish'], ['Check']), Check: main(['Retry'], ['Bail']), Retry: main(['Loop']), Bail: main(['Loop']) }));
  assert.equal(bothLoop.report.validation.findings.some(f => f.rule === 'N8N_SPLIT_IN_BATCHES_CONDITIONAL_LOOPBACK'), false);
  assert.equal(bothLoop.ok, true, JSON.stringify(bothLoop.report.validation.findings));
});

test('httpRequest fullResponse exposes body, headers and statusCode without a double body segment', async () => {
  const build = (parameters, field) => ({
    name: 'Full Response',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      { name: 'Fetch', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'GET', url: 'https://api.example.com/item', ...parameters } },
      { name: 'Route', type: 'n8n-nodes-base.if', typeVersion: 2, parameters: { conditions: { conditions: [{ leftValue: `={{ ${field} }}`, rightValue: 7, operator: { type: 'number', operation: 'equals' } }] } } },
      noop('Yes'),
      noop('No'),
    ],
    connections: { Start: main(['Fetch']), Fetch: main(['Route']), Route: main(['Yes'], ['No']) },
  });
  const variants = [{ options: { response: { response: { fullResponse: true } } } }, { responseFormat: 'full' }, { fullResponse: true }];
  const extractedPath = (result, id) => {
    const extract = result.definition.nodes.find(n => n.id === 'fetch_route');
    const route = result.definition.nodes.find(n => n.id === 'route');
    assert.equal(route.condition.path, 'steps.fetch_route.output.v', id);
    return extract.fields.v.$expr;
  };
  for (const variant of variants) {
    assert.equal(extractedPath(importN8nWorkflow(build(variant, '$json.body.id')), 'body'), 'steps.fetch.output.body.id');
    assert.equal(extractedPath(importN8nWorkflow(build(variant, '$json.statusCode')), 'status'), 'steps.fetch.output.status');
    assert.equal(extractedPath(importN8nWorkflow(build(variant, '$json.headers.etag')), 'header'), 'steps.fetch.output.headers.etag');
  }
  const full = importN8nWorkflow(build(variants[0], '$json.body.id'));
  assert.equal(full.ok, true, JSON.stringify(full.report.validation.findings));
  await assertParity(full);
  const sim = await simulateFlowDryRun(full.definition, { strictKernelExpr: true, triggerPayload: {}, pinData: { fetch: { status: 200, headers: {}, body: { id: 7 } } } });
  assert.equal(sim.ok, true, sim.error);
  assert.ok(sim.steps.map(step => step.nodeId).includes('yes'));
  const statusFlow = importN8nWorkflow(build(variants[1], '$json.statusCode'));
  const statusSim = await simulateFlowDryRun(statusFlow.definition, { strictKernelExpr: true, triggerPayload: {}, pinData: { fetch: { status: 7, headers: {}, body: {} } } });
  assert.equal(statusSim.ok, true, statusSim.error);
  assert.ok(statusSim.steps.map(step => step.nodeId).includes('yes'));
  const plain = importN8nWorkflow(build({}, '$json.id'));
  assert.equal(extractedPath(plain, 'plain'), 'steps.fetch.output.body.id');
});

test('wait specificTime parsing is host timezone independent and fails closed without a timezone', () => {
  const naive = '2026-05-01T09:00:00';
  const original = process.env.TZ;
  const outputs = [];
  try {
    for (const host of ['UTC', 'Asia/Tokyo', 'America/Los_Angeles']) {
      process.env.TZ = host;
      const zoned = importN8nWorkflow({ ...waitWorkflow({ resume: 'specificTime', dateTime: naive }), settings: { timezone: 'America/New_York' } });
      assert.equal(zoned.ok, true, JSON.stringify(zoned.report.validation.findings));
      outputs.push(zoned.definition.nodes.find(n => n.id === 'pause').waitUntil);
      const missing = importN8nWorkflow(waitWorkflow({ resume: 'specificTime', dateTime: naive }));
      assert.equal(missing.ok, false);
      assert.ok(missing.report.validation.findings.some(f => f.rule === 'N8N_WAIT_TIMEZONE_AMBIGUOUS'));
    }
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
  assert.deepEqual(outputs, ['2026-05-01T13:00:00.000Z', '2026-05-01T13:00:00.000Z', '2026-05-01T13:00:00.000Z']);
  const winter = importN8nWorkflow(waitWorkflow({ resume: 'specificTime', dateTime: '2026-01-15 09:00', options: { timezone: 'America/New_York' } }));
  assert.equal(winter.definition.nodes.find(n => n.id === 'pause').waitUntil, '2026-01-15T14:00:00.000Z');
  const explicit = importN8nWorkflow(waitWorkflow({ resume: 'specificTime', dateTime: '2026-05-01T09:00:00Z' }));
  assert.equal(explicit.definition.nodes.find(n => n.id === 'pause').waitUntil, '2026-05-01T09:00:00.000Z');
});

test('http request without a preservable URL becomes a noop placeholder with no credentials attached', async () => {
  for (const url of [undefined, '', 'not a url', 'ftp://files.example.org/x', '={{ $json.base }}/v1/{{ $json.id }}']) {
    const result = importN8nWorkflow({
      name: 'Lost URL',
      nodes: [
        manual,
        {
          name: 'Call',
          type: 'n8n-nodes-base.httpRequest',
          parameters: { method: 'POST', ...(url === undefined ? {} : { url }), authentication: 'genericCredentialType', genericAuthType: 'httpBearerAuth' },
          credentials: { httpBearerAuth: { id: '9', name: 'Prod token' } },
        },
      ],
      connections: { Start: main(['Call']) },
    });
    assert.equal(result.ok, false, String(url));
    const call = result.definition.nodes.find(n => n.id === 'call');
    assert.equal(call.type, 'noop', String(url));
    assert.equal(JSON.stringify(result.definition).includes('$secretRef'), false, String(url));
    assert.equal(JSON.stringify(result.definition).includes('api.example.com'), false, String(url));
    assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_HTTP_URL_UNSUPPORTED' || f.rule === 'N8N_HTTP_QUERY_UNSUPPORTED'), String(url));
    assert.ok(warningCodes(result).includes('N8N_HTTP_URL_PLACEHOLDER'), String(url));
    assert.equal(warningCodes(result).includes('N8N_HTTP_AUTH_MAPPED'), false, String(url));
  }
  const kept = importN8nWorkflow({
    name: 'Kept URL',
    nodes: [manual, { name: 'Call', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'GET', url: 'https://ops.example.org/v1', authentication: 'genericCredentialType', genericAuthType: 'httpBearerAuth' } }],
    connections: { Start: main(['Call']) },
  });
  assert.equal(kept.ok, true, JSON.stringify(kept.report.validation.findings));
  const call = kept.definition.nodes.find(n => n.id === 'call');
  assert.equal(call.type, 'http_request');
  assert.equal(call.url, 'https://ops.example.org/v1');
  assert.equal(call.headers.Authorization.prefix, 'Bearer ');
  await assertParity(kept);
});

test('agent dynamic system message is preserved as an instructions expression or fails closed', async () => {
  const tool = { name: 'Shopify Tool', type: 'n8n-nodes-base.shopifyTool', parameters: { resource: 'order', operation: 'get' } };
  const wire = { 'Shopify Tool': ai('ai_tool', 'Agent') };
  const bare = importN8nWorkflow(agentWorkflow({ promptType: 'auto', options: { systemMessage: '={{ $json.instructions }}' } }, [tool], wire));
  assert.equal(bare.ok, true, JSON.stringify(bare.report.validation.findings));
  const bareAgent = bare.definition.nodes.find(n => n.id === 'agent');
  assert.deepEqual(bareAgent.instructions, { $expr: 'trigger.instructions' });
  assert.deepEqual(bareAgent.allowedTools, ['shopify_get_order']);
  await assertParity(bare);

  const joined = importN8nWorkflow(agentWorkflow({ promptType: 'define', text: "Triage it's urgent", options: { systemMessage: '={{ $json.instructions }}' } }, [tool], wire));
  assert.equal(joined.ok, true, JSON.stringify(joined.report.validation.findings));
  const joinedAgent = joined.definition.nodes.find(n => n.id === 'agent');
  assert.equal(typeof joinedAgent.instructions.$expr, 'string');
  assert.equal(evaluateKernelExpr(joinedAgent.instructions.$expr, { trigger: { instructions: 'Be careful.' } }), "Be careful.\n\nTriage it's urgent");
  assert.equal(JSON.stringify(joined.definition).includes('Analyze the incoming payload'), false);
  await assertParity(joined);

  const untranslatable = importN8nWorkflow(agentWorkflow({ promptType: 'auto', options: { systemMessage: '={{ $json.rules.map(r => r.text).join("\\n") }}' } }, [tool], wire));
  assert.equal(untranslatable.ok, false);
  assert.ok(untranslatable.report.validation.findings.some(f => f.rule === 'N8N_AGENT_INSTRUCTIONS_UNSUPPORTED'));
  const fallback = untranslatable.definition.nodes.find(n => n.id === 'agent');
  assert.equal(fallback.type, 'noop');
  assert.equal(fallback.allowedTools, undefined);
  assert.equal(JSON.stringify(untranslatable.definition).includes('Analyze the incoming payload'), false);
});

test('structured agent output references drop the n8n output wrapper and simulate against the worker shape', async () => {
  const schema = { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] };
  const result = importN8nWorkflow({
    name: 'Structured Verdict',
    nodes: [
      { name: 'Chat', type: '@n8n/n8n-nodes-langchain.chatTrigger', parameters: {} },
      { name: 'Agent', type: '@n8n/n8n-nodes-langchain.agent', parameters: { promptType: 'auto' } },
      { name: 'Shopify Tool', type: 'n8n-nodes-base.shopifyTool', parameters: { resource: 'order', operation: 'get' } },
      { name: 'Parser', type: '@n8n/n8n-nodes-langchain.outputParserStructured', parameters: { schemaType: 'manual', inputSchema: JSON.stringify(schema) } },
      {
        name: 'Approved',
        type: 'n8n-nodes-base.if',
        typeVersion: 2,
        parameters: {
          conditions: {
            combinator: 'and',
            conditions: [{ leftValue: '={{ $json.output.verdict }}', rightValue: 'approve', operator: { type: 'string', operation: 'equals' } }],
          },
        },
      },
      noop('Ship'),
      noop('Hold'),
    ],
    connections: {
      Chat: main(['Agent']),
      Agent: main(['Approved']),
      Approved: main(['Ship'], ['Hold']),
      'Shopify Tool': ai('ai_tool', 'Agent'),
      Parser: ai('ai_outputParser', 'Agent'),
    },
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const branch = result.definition.nodes.find(n => n.id === 'approved');
  assert.equal(JSON.stringify(branch).includes('steps.agent.output.verdict'), true);
  assert.equal(JSON.stringify(result.definition).includes('output.output'), false);
  await assertParity(result);
  const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { message: 'hi' }, pinData: { agent: { verdict: 'approve' } } });
  assert.equal(sim.ok, true, sim.error);
  const visited = sim.steps.map(step => step.nodeId);
  assert.ok(visited.includes('ship'));
  assert.equal(visited.includes('hold'), false);
});

test('wait datetime resolver rejects out-of-range components and nonexistent DST-gap local times', async () => {
  const { resolveWaitDatetime } = await import('../dist/n8n-import.js');
  assert.deepEqual(resolveWaitDatetime('2026-03-08T02:30:00', 'America/New_York'), { ok: false, reason: 'invalid' });
  assert.deepEqual(resolveWaitDatetime('2026-03-08T12:70:00', 'America/New_York'), { ok: false, reason: 'invalid' });
  assert.deepEqual(resolveWaitDatetime('2026-03-08T24:00:00', 'America/New_York'), { ok: false, reason: 'invalid' });
  assert.deepEqual(resolveWaitDatetime('2026-03-08T12:00:60', 'America/New_York'), { ok: false, reason: 'invalid' });
  assert.deepEqual(resolveWaitDatetime('2026-13-01T12:00:00', 'UTC'), { ok: false, reason: 'invalid' });
  assert.deepEqual(resolveWaitDatetime('2027-02-29T12:00:00', 'UTC'), { ok: false, reason: 'invalid' });
  assert.deepEqual(resolveWaitDatetime('2026-04-31T12:00:00', 'UTC'), { ok: false, reason: 'invalid' });
  assert.deepEqual(resolveWaitDatetime('2026-03-08T12:70:00Z', null), { ok: false, reason: 'invalid' });
  assert.deepEqual(resolveWaitDatetime('2026-03-08T12:00:00', 'America/Chicgo'), { ok: false, reason: 'invalid' });
  assert.deepEqual(resolveWaitDatetime('2028-02-29T12:00:00', 'UTC'), { ok: true, iso: '2028-02-29T12:00:00.000Z' });
  assert.deepEqual(resolveWaitDatetime('2026-03-08T03:30:00', 'America/New_York'), { ok: true, iso: '2026-03-08T07:30:00.000Z' });
  assert.deepEqual(resolveWaitDatetime('2026-11-01T01:30:00', 'America/New_York'), { ok: true, iso: '2026-11-01T05:30:00.000Z' });
});

test('a loop-body switch without a routed fallback fails closed because unmatched items end the n8n loop', async () => {
  const build = (fallbackOutput, connections) => ({
    name: 'Switch Loop',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      splitItems,
      { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } },
      {
        name: 'Route',
        type: 'n8n-nodes-base.switch',
        typeVersion: 3,
        parameters: { rules: { values: [goldRule] }, ...(fallbackOutput === undefined ? {} : { options: { fallbackOutput } }) },
      },
      noop('Gold'),
      noop('Other'),
      noop('Finish'),
    ],
    connections,
  });
  const terminating = { Start: main(['Items']), Items: main(['Loop']), Loop: main(['Finish'], ['Route']), Route: main(['Gold']), Gold: main(['Loop']) };
  for (const fallbackOutput of ['none', undefined]) {
    const result = importN8nWorkflow(build(fallbackOutput, terminating));
    assert.equal(result.ok, false, String(fallbackOutput));
    const rules = result.report.validation.findings.map(f => f.rule);
    assert.ok(rules.includes('N8N_SPLIT_IN_BATCHES_SWITCH_FALLBACK_TERMINATES'), String(fallbackOutput));
    assert.ok(rules.includes('N8N_SPLIT_IN_BATCHES_CONDITIONAL_LOOPBACK'), String(fallbackOutput));
  }
  const routed = importN8nWorkflow(build('extra', { Start: main(['Items']), Items: main(['Loop']), Loop: main(['Finish'], ['Route']), Route: main(['Gold'], ['Other']), Gold: main(['Loop']), Other: main(['Loop']) }));
  assert.equal(routed.ok, true, JSON.stringify(routed.report.validation.findings));
  assert.equal(routed.report.validation.findings.some(f => f.rule === 'N8N_SPLIT_IN_BATCHES_SWITCH_FALLBACK_TERMINATES'), false);
  await assertParity(routed);
  const routedExit = importN8nWorkflow(build('extra', { Start: main(['Items']), Items: main(['Loop']), Loop: main(['Finish'], ['Route']), Route: main(['Gold'], []), Gold: main(['Loop']) }));
  assert.equal(routedExit.ok, false);
  assert.ok(routedExit.report.validation.findings.some(f => f.rule === 'N8N_SPLIT_IN_BATCHES_CONDITIONAL_LOOPBACK'));
});

const webhookStart = { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} };
const postNode = name => ({ name, type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://hooks.partner.test/notify', sendBody: true, bodyParameters: { parameters: [{ name: 'item', value: '={{ $json.name }}' }] } } });

function assertLoopReplaced(result) {
  assert.equal(result.ok, false);
  assert.equal(result.report.validation.ok, false);
  const loop = result.definition.nodes.find(n => n.id === 'loop');
  assert.equal(loop.type, 'noop');
  assert.equal(result.definition.nodes.some(n => n.type === 'for_each' || n.type === 'http_request'), false);
  assert.equal(result.definition.edges.some(e => e.from === 'loop' || e.port === 'item' || e.port === 'after_loop'), false);
  const ids = new Set(result.definition.nodes.map(n => n.id));
  assert.ok(result.definition.edges.every(e => (ids.has(e.from) || e.from === result.definition.trigger.id) && ids.has(e.to)));
  assert.ok(warningCodes(result).includes('N8N_SPLIT_IN_BATCHES_REPLACED'));
  assert.deepEqual(validateFlowDefinition(result.definition, { strict: true }).findings.filter(f => f.severity === 'error'), []);
}

test('a rejected splitInBatches loop becomes a noop placeholder without its body or completion branch', async () => {
  const result = importN8nWorkflow({
    name: 'Unlooped Batches',
    nodes: [webhookStart, splitItems, { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } }, postNode('Notify'), postNode('Finish')],
    connections: { Start: main(['Items']), Items: main(['Loop']), Loop: main(['Finish'], ['Notify']) },
  });
  assertLoopReplaced(result);
  assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_SPLIT_IN_BATCHES_NO_LOOPBACK'));
  assert.equal(result.definition.nodes.some(n => n.id === 'notify' || n.id === 'finish'), false);
  assert.ok(warningCodes(result).includes('N8N_SPLIT_IN_BATCHES_BODY_DROPPED'));
  const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { items: [{ name: 'a' }] } });
  assert.equal(sim.steps.some(step => step.nodeId === 'notify' || step.nodeId === 'finish'), false);
});

test('an internal retry cycle inside a splitInBatches body is not treated as a loop-back', async () => {
  const check = { name: 'Check', type: 'n8n-nodes-base.if', typeVersion: 2, parameters: { conditions: { conditions: [{ leftValue: '={{ $json.ok }}', rightValue: 'yes', operator: { type: 'string', operation: 'equals' } }] } } };
  const result = importN8nWorkflow({
    name: 'Retry Loop',
    nodes: [webhookStart, splitItems, { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } }, postNode('Work'), check, noop('Retry'), postNode('Finish')],
    connections: { Start: main(['Items']), Items: main(['Loop']), Loop: main(['Finish'], ['Work']), Work: main(['Check']), Check: main(['Loop'], ['Retry']), Retry: main(['Work']) },
  });
  assertLoopReplaced(result);
  const rules = result.report.validation.findings.map(f => f.rule);
  assert.ok(rules.includes('N8N_SPLIT_IN_BATCHES_INTERNAL_CYCLE'), JSON.stringify(rules));
  assert.equal(result.definition.nodes.some(n => ['work', 'check', 'retry', 'finish'].includes(n.id)), false);
  const clean = importN8nWorkflow({
    name: 'Retry Free Loop',
    nodes: [webhookStart, splitItems, { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } }, postNode('Work'), check, noop('Retry'), noop('Finish')],
    connections: { Start: main(['Items']), Items: main(['Loop']), Loop: main(['Finish'], ['Work']), Work: main(['Check']), Check: main(['Loop'], ['Retry']), Retry: main(['Loop']) },
  });
  assert.equal(clean.ok, true, JSON.stringify(clean.report.validation.findings));
  assert.equal(clean.definition.nodes.find(n => n.id === 'loop').type, 'for_each');
});

test('http writes on a generic webhook keep a resolvable idempotency key when the payload only carries items', async () => {
  const result = importN8nWorkflow({
    name: 'Items Only',
    nodes: [webhookStart, splitItems, { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } }, postNode('Notify'), { name: 'Finish', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://hooks.partner.test/done' } }],
    connections: { Start: main(['Items', 'Finish']), Items: main(['Loop']), Loop: main([], ['Notify']), Notify: main(['Loop']) },
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  await assertParity(result);
  const notifyKey = result.definition.nodes.find(n => n.id === 'notify').idempotencyKey.$expr;
  const finishKey = result.definition.nodes.find(n => n.id === 'finish').idempotencyKey.$expr;
  assert.match(notifyKey, /trigger\.receivedAt\), ':', loop\.index\)$/);
  assert.match(finishKey, /trigger\.receivedAt\)\)$/);
  assert.ok(warningCodes(result).includes('N8N_HTTP_IDEMPOTENCY_CONTENT_KEY'));
  const digest = 'a'.repeat(32);
  const named = evaluateKernelExpr(notifyKey, { trigger: { items: [{ name: 'a' }] }, steps: { idempotency_digest: { output: { digest } } }, loop: { item: { name: 'a' }, index: 0 } });
  assert.equal(named, `items-only:notify:${digest}:0`);
  const delivered = evaluateKernelExpr(notifyKey, { trigger: { deliveryId: 'd1', items: [{ name: 'a' }] }, steps: {}, loop: { item: { name: 'a' }, index: 2 } });
  assert.equal(delivered, 'items-only:notify:d1:2');
  const topLevel = evaluateKernelExpr(finishKey, { trigger: { items: [{ name: 'a' }] }, steps: { idempotency_digest: { output: { digest } } } });
  assert.equal(topLevel, `items-only:finish:${digest}`);
  const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { items: [{ name: 'a' }, { id: '2' }] } });
  assert.equal(sim.ok, true, sim.error);
});

test('unstructured agent output maps to the default summary field and unknown sub-fields fail closed', async () => {
  const build = expression => ({
    name: 'Agent Summary',
    nodes: [
      { name: 'Chat', type: '@n8n/n8n-nodes-langchain.chatTrigger', parameters: {} },
      { name: 'Agent', type: '@n8n/n8n-nodes-langchain.agent', parameters: { promptType: 'auto' } },
      { name: 'Shopify Tool', type: 'n8n-nodes-base.shopifyTool', parameters: { resource: 'order', operation: 'get' } },
      { name: 'Reply', type: 'n8n-nodes-base.set', typeVersion: 3, parameters: { assignments: { assignments: [{ name: 'reply', value: expression, type: 'string' }] } } },
    ],
    connections: { Chat: main(['Agent']), Agent: main(['Reply']), 'Shopify Tool': ai('ai_tool', 'Agent') },
  });
  for (const expression of ['={{ $json.output }}', "={{ $('Agent').item.json.output }}"]) {
    const result = importN8nWorkflow(build(expression));
    assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
    assert.deepEqual(result.definition.nodes.find(n => n.id === 'reply').fields.reply, { $expr: 'steps.agent.output.summary' });
    assert.equal(JSON.stringify(result.definition).includes('output.output'), false);
    await assertParity(result);
    const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { message: 'hi' }, pinData: { agent: { summary: 'done' } } });
    assert.equal(sim.ok, true, sim.error);
    assert.equal(sim.steps.find(step => step.nodeId === 'reply').output.reply, 'done');
  }
  const unknown = importN8nWorkflow(build('={{ $json.output.verdict }}'));
  assert.equal(unknown.ok, false);
  assert.ok(unknown.report.validation.findings.some(f => f.rule === 'N8N_AGENT_OUTPUT_FIELD_UNKNOWN'));
  assert.equal(JSON.stringify(unknown.definition).includes('steps.agent.output.output'), false);
});

async function runDigestCode(code, input) {
  const run = (await import(`data:text/javascript,${encodeURIComponent(code)}`)).default;
  return run(input);
}

test('generated http idempotency keys use a bounded payload digest node instead of serializing the trigger or loop item', async () => {
  const result = importN8nWorkflow({
    name: 'Items Only',
    nodes: [webhookStart, splitItems, { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } }, postNode('Notify'), { name: 'Finish', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://hooks.partner.test/done' } }],
    connections: { Start: main(['Items', 'Finish']), Items: main(['Loop']), Loop: main([], ['Notify']), Notify: main(['Loop']) },
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  await assertParity(result);
  const digestNode = result.definition.nodes.find(n => n.id === 'idempotency_digest');
  assert.equal(digestNode.type, 'code');
  assert.equal(digestNode.sideEffects, 'none');
  assert.deepEqual(digestNode.input, { $expr: 'trigger' });
  assert.deepEqual(result.definition.edges.filter(e => e.from === 'start'), [{ from: 'start', port: 'out', to: 'idempotency_digest' }]);
  assert.deepEqual(result.definition.edges.filter(e => e.from === 'idempotency_digest'), [{ from: 'idempotency_digest', port: 'out', to: 'items' }, { from: 'idempotency_digest', port: 'out', to: 'finish' }]);
  const identity = 'steps.idempotency_digest.output.digest, trigger.deliveryId, trigger.event_id, trigger.eventId, trigger.submissionId, trigger.messageId, trigger.message_id, trigger.executionId, trigger.request_id, trigger.requestId, trigger.payload.MessageID, trigger.receivedAt';
  const notifyKey = result.definition.nodes.find(n => n.id === 'notify').idempotencyKey.$expr;
  const finishKey = result.definition.nodes.find(n => n.id === 'finish').idempotencyKey.$expr;
  assert.equal(notifyKey, `concat('items-only:notify:', coalesce(${identity}), ':', loop.index)`);
  assert.equal(finishKey, `concat('items-only:finish:', coalesce(${identity}))`);
  assert.equal(/coalesce\([^)]*\b(trigger|loop\.item)\)/.test(`${notifyKey} ${finishKey}`), false);
  const payload = { items: [{ name: 'Jane Doe', ssn: '123-45-6789', note: 'x'.repeat(4000) }] };
  const { digest } = await runDigestCode(digestNode.code, payload);
  assert.match(digest, /^[0-9a-f]{32}$/);
  assert.equal((await runDigestCode(digestNode.code, { items: [{ note: 'x'.repeat(4000), ssn: '123-45-6789', name: 'Jane Doe' }] })).digest, digest);
  assert.notEqual((await runDigestCode(digestNode.code, { items: [{ name: 'Jane Doe', ssn: '123-45-6780' }] })).digest, digest);
  const steps = { idempotency_digest: { output: { digest } } };
  const inLoop = evaluateKernelExpr(notifyKey, { trigger: payload, steps, loop: { item: payload.items[0], index: 0 } });
  const topLevel = evaluateKernelExpr(finishKey, { trigger: payload, steps });
  assert.equal(inLoop, `items-only:notify:${digest}:0`);
  assert.equal(topLevel, `items-only:finish:${digest}`);
  for (const key of [inLoop, topLevel]) {
    assert.ok(key.length < 128, key);
    for (const fragment of ['Jane', '123-45', 'xxxx', 'ssn', '{']) assert.equal(key.includes(fragment), false, fragment);
  }
  const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: payload, pinData: { idempotency_digest: { digest } } });
  assert.equal(sim.ok, true, sim.error);
  assert.deepEqual(sim.steps.find(step => step.nodeId === 'idempotency_digest').output, { digest });
  const readOnly = importN8nWorkflow({
    name: 'Reads Only',
    nodes: [webhookStart, { name: 'Fetch', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'GET', url: 'https://api.partner.test/x' } }],
    connections: { Start: main(['Fetch']) },
  });
  assert.equal(readOnly.definition.nodes.some(n => n.type === 'code'), false);
});

test('a splitInBatches loop whose only loop-back comes from the completion branch is rejected as an empty body', async () => {
  const result = importN8nWorkflow({
    name: 'Empty Body',
    nodes: [webhookStart, splitItems, { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } }, postNode('Finish')],
    connections: { Start: main(['Items']), Items: main(['Loop']), Loop: main(['Finish']), Finish: main(['Loop']) },
  });
  assertLoopReplaced(result);
  const rules = result.report.validation.findings.map(f => f.rule);
  assert.ok(rules.includes('N8N_SPLIT_IN_BATCHES_EMPTY_BODY'), JSON.stringify(rules));
  assert.equal(result.definition.nodes.some(n => n.id === 'finish'), false);
  const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { items: [{ name: 'a' }] } });
  assert.equal(sim.steps.some(step => step.nodeId === 'finish'), false);
});

test("$('Loop').first() inside its own batch fails closed instead of reading the current loop item", async () => {
  const build = expression => ({
    name: 'Batch First',
    nodes: [
      webhookStart,
      splitItems,
      { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } },
      { name: 'Copy', type: 'n8n-nodes-base.set', typeVersion: 3, parameters: { assignments: { assignments: [{ name: 'sku', value: expression, type: 'string' }] } } },
      noop('Finish'),
    ],
    connections: { Start: main(['Items']), Items: main(['Loop']), Loop: main(['Finish'], ['Copy']), Copy: main(['Loop']) },
  });
  const payload = { items: [{ sku: 'A' }, { sku: 'B' }] };
  const first = importN8nWorkflow(build("={{ $('Loop').first().json.sku }}"));
  assert.equal(first.ok, false);
  assert.ok(first.report.validation.findings.some(f => f.rule === 'N8N_LOOP_FIRST_UNSUPPORTED'));
  assert.equal(JSON.stringify(first.definition).includes('loop.item.sku'), false);
  const firstSim = await simulateFlowDryRun(first.definition, { strictKernelExpr: true, triggerPayload: payload });
  assert.notDeepEqual(firstSim.steps.filter(step => step.nodeId === 'copy').map(step => step.output?.sku), ['A', 'B']);
  const current = importN8nWorkflow(build("={{ $('Loop').item.json.sku }}"));
  assert.equal(current.ok, true, JSON.stringify(current.report.validation.findings));
  assert.deepEqual(current.definition.nodes.find(n => n.id === 'copy').fields.sku, { $expr: 'loop.item.sku' });
  const currentSim = await simulateFlowDryRun(current.definition, { strictKernelExpr: true, triggerPayload: payload });
  assert.equal(currentSim.ok, true, currentSim.error);
  assert.deepEqual(currentSim.steps.filter(step => step.nodeId === 'copy').map(step => step.output.sku), ['A', 'B']);
});

test('hold_until correlation keys stay within the 128-character human-input limit for a 128-character chat messageId', async () => {
  const result = importN8nWorkflow({
    name: 'Chat Wait',
    nodes: [
      { name: 'Chat', type: '@n8n/n8n-nodes-langchain.chatTrigger', parameters: {} },
      { name: 'Pause', type: 'n8n-nodes-base.wait', parameters: { resume: 'webhook', limitWaitTime: true, resumeAmount: 1, resumeUnit: 'hours' } },
      noop('After'),
    ],
    connections: { Chat: main(['Pause']), Pause: main(['After']) },
  });
  assert.equal(result.definition.trigger.type, 'chat');
  const hold = result.definition.nodes.find(n => n.id === 'pause');
  assert.equal(hold.type, 'hold_until');
  const messageId = 'm'.repeat(128);
  assert.equal(runHoldKey(result, 'pause', { messageId, message: 'hi' }), messageId);
  assert.equal(runHoldKey(result, 'pause', { submissionId: 's'.repeat(128) }).length, 128);
  await assertParity(result);
});

test('the digest node always runs and resolves whitespace-only delivery ids to a valid key', async () => {
  const result = importN8nWorkflow({
    name: 'Gate',
    nodes: [webhookStart, postNode('Notify')],
    connections: { Start: main(['Notify']) },
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  await assertParity(result);
  assert.equal(result.definition.nodes.some(n => n.id === 'has_trigger_id'), false);
  const digestNode = result.definition.nodes.find(n => n.id === 'idempotency_digest');
  assert.deepEqual(await runDigestCode(digestNode.code, { deliveryId: '   ', event_id: 'ev_valid' }), { digest: 'ev_valid' });
  assert.deepEqual(await runDigestCode(digestNode.code, { deliveryId: ' d1 ' }), { digest: 'd1' });
  assert.match((await runDigestCode(digestNode.code, { deliveryId: '   ', items: [1] })).digest, /^[0-9a-f]{32}$/);
  const key = result.definition.nodes.find(n => n.id === 'notify').idempotencyKey.$expr;
  const trigger = { deliveryId: '   ', event_id: 'ev_valid' };
  const { digest } = await runDigestCode(digestNode.code, trigger);
  assert.equal(evaluateKernelExpr(key, { trigger, steps: { idempotency_digest: { output: { digest } } } }), 'gate:notify:ev_valid');
});

test('a structured switch rule with a malformed sibling condition fails closed and prunes downstream nodes', async () => {
  for (const combinator of ['and', 'or']) {
    const malformedRule = {
      conditions: {
        combinator,
        conditions: [{ leftValue: '={{ $json.tier }}', rightValue: 'gold', operator: { type: 'string', operation: 'equals' } }, 'not-a-condition'],
      },
    };
    const result = importN8nWorkflow(switchWorkflow({ rules: { values: [malformedRule] }, options: { fallbackOutput: 'extra' } }, [['Gold'], ['Other']]));
    assert.equal(result.ok, false, combinator);
    assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_SWITCH_CONDITION_INVALID'), combinator);
    assert.equal(result.definition.nodes.find(n => n.id === 'route').type, 'noop', combinator);
    assert.deepEqual(result.definition.edges.filter(e => e.from === 'route'), [], combinator);
    assert.equal(result.definition.nodes.some(n => n.id === 'gold' || n.id === 'other'), false, combinator);
    await assertParity(result);
  }
});

test('a webhook or form wait longer than seven days fails closed instead of clamping', async () => {
  for (const resume of ['webhook', 'form']) {
    const result = importN8nWorkflow(waitWorkflow({ resume, limitWaitTime: true, resumeAmount: 14, resumeUnit: 'days' }));
    assert.equal(result.ok, false, resume);
    assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_WAIT_TIMEOUT_EXCEEDS_MAX'), resume);
    assert.equal(result.definition.nodes.find(n => n.id === 'pause').type, 'noop', resume);
    assert.deepEqual(result.definition.edges.filter(e => e.from === 'pause'), [], resume);
    assert.equal(result.definition.nodes.some(n => n.id === 'after'), false, resume);
    assert.equal(JSON.stringify(result.definition).includes('604800'), false, resume);
    await assertParity(result);
  }
  const exact = importN8nWorkflow(waitWorkflow({ resume: 'webhook', limitWaitTime: true, resumeAmount: 7, resumeUnit: 'days' }));
  assert.equal(exact.definition.nodes.find(n => n.id === 'pause').timeoutSec, 604800);
});

test('a limited webhook or form wait with a dynamic amount or absolute timeout mode fails closed instead of holding seven days', async () => {
  const cases = [
    { limitWaitTime: true, resumeAmount: '={{ $json.hours }}', resumeUnit: 'hours' },
    { limitWaitTime: true, limitType: 'specificTime', maxDateAndTime: '2030-01-01T00:00:00Z' },
    { limitWaitTime: true, resumeAmount: 0, resumeUnit: 'hours' },
    { limitWaitTime: true, resumeAmount: 2, resumeUnit: '={{ $json.unit }}' },
    { limitWaitTime: true, resumeAmount: 2, resumeUnit: 'fortnights' },
  ];
  for (const resume of ['webhook', 'form']) {
    for (const extra of cases) {
      const result = importN8nWorkflow(waitWorkflow({ resume, ...extra }));
      const label = `${resume} ${JSON.stringify(extra)}`;
      assert.equal(result.ok, false, label);
      assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_WAIT_TIMEOUT_UNSUPPORTED'), label);
      assert.equal(result.definition.nodes.find(n => n.id === 'pause').type, 'noop', label);
      assert.deepEqual(result.definition.edges.filter(e => e.from === 'pause'), [], label);
      assert.equal(result.definition.nodes.some(n => n.id === 'after'), false, label);
      assert.equal(JSON.stringify(result.definition).includes('604800'), false, label);
      await assertParity(result);
    }
  }
});

function runCodeNode(result, nodeId, input) {
  const node = result.definition.nodes.find(n => n.id === nodeId);
  assert.equal(node.type, 'code');
  return new Function(node.code.replace('export default function run', 'return function run'))()(input);
}

test('digest gate treats empty-string ids as missing and keys writes on the digest first', async () => {
  const result = importN8nWorkflow({
    name: 'Gate',
    nodes: [webhookStart, postNode('Notify')],
    connections: { Start: main(['Notify']) },
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const key = result.definition.nodes.find(n => n.id === 'notify').idempotencyKey.$expr;
  assert.match(key, /coalesce\(steps\.idempotency_digest\.output\.digest, trigger\.deliveryId/);
  const identity = trigger => {
    const digest = runCodeNode(result, 'idempotency_digest', trigger).digest;
    return { digest, resolved: evaluateKernelExpr(key, { trigger, steps: { idempotency_digest: { output: { digest } } } }) };
  };
  for (const trigger of [{ id: '' }, {}]) {
    const { digest, resolved } = identity(trigger);
    assert.match(digest, /^[0-9a-f]{32}$/);
    assert.equal(resolved, `gate:notify:${digest}`);
    const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: trigger, pinData: { idempotency_digest: { digest } } });
    assert.equal(sim.ok, true, sim.error);
    assert.equal(sim.steps.some(step => step.nodeId === 'idempotency_digest'), true, JSON.stringify(trigger));
  }
  for (const [trigger, expected] of [[{ deliveryId: '', event_id: 'ok_1' }, 'ok_1'], [{ event_id: 'ev_1', id: '' }, 'ev_1'], [{ deliveryId: '', request_id: 'rq_1' }, 'rq_1']]) {
    const { digest, resolved } = identity(trigger);
    assert.equal(digest, expected);
    assert.equal(resolved, `gate:notify:${expected}`);
    const retried = identity({ ...trigger, receivedAt: '2031-01-01T00:00:00Z', attempt: 2 });
    assert.equal(retried.resolved, resolved);
    const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: trigger, pinData: { idempotency_digest: { digest } } });
    assert.equal(sim.steps.some(step => step.nodeId === 'idempotency_digest'), true, JSON.stringify(trigger));
  }
  for (const [trigger, expected] of [[{ deliveryId: 'abc', id: '' }, 'abc'], [{ deliveryId: 'del_1' }, 'del_1'], [{ deliveryId: '   ', event_id: 'ev_valid' }, 'ev_valid']]) {
    const { digest, resolved } = identity(trigger);
    assert.equal(digest, expected);
    assert.equal(resolved, `gate:notify:${expected}`);
  }
});

test('digest code node accepts the full 1 MiB webhook ingress size with explicit sandbox limits', () => {
  const result = importN8nWorkflow({
    name: 'Gate',
    nodes: [webhookStart, postNode('Notify')],
    connections: { Start: main(['Notify']) },
  });
  const digestNode = result.definition.nodes.find(n => n.id === 'idempotency_digest');
  assert.equal(digestNode.limits.maxInputBytes, 1048576);
  assert.ok(digestNode.limits.maxFuel <= 5000000);
  assert.ok(digestNode.limits.maxMemoryBytes <= 16777216);
  const big = { items: Array.from({ length: 4000 }, (_, i) => ({ sku: `S${i}`, note: 'héllo 😀 '.repeat(8) })) };
  assert.ok(JSON.stringify(big).length > 350 * 1024);
  const { digest } = runCodeNode(result, 'idempotency_digest', big);
  const canon = value => Array.isArray(value) ? `[${value.map(canon).join(',')}]` : value !== null && typeof value === 'object' ? `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canon(value[k])}`).join(',')}}` : JSON.stringify(value);
  return import('node:crypto').then(({ createHash }) => {
    assert.equal(digest, createHash('sha256').update(canon(big)).digest('hex').slice(0, 32));
  });
});

test('split in batches after a full-response http request iterates the response body', async () => {
  for (const fullResponse of [true, false]) {
    const result = importN8nWorkflow({
      name: 'Batch Http',
      nodes: [
        manual,
        { name: 'Fetch', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'GET', url: 'https://api.example.com/items', options: { response: { response: { fullResponse } } } } },
        { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } },
        noop('Finish'),
        noop('Body'),
      ],
      connections: { Start: main(['Fetch']), Fetch: main(['Loop']), Loop: main(['Finish'], ['Body']), Body: main(['Loop']) },
    });
    assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
    const loop = result.definition.nodes.find(n => n.id === 'loop');
    assert.equal(loop.items.$expr, 'steps.loop_items.output');
    assert.equal(result.definition.nodes.find(n => n.id === 'loop_items').input.$expr, 'steps.fetch.output');
    await assertParity(result);
    const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: {}, pinData: { fetch: { status: 200, headers: {}, body: [{ id: '1' }, { id: '2' }] } } });
    assert.equal(sim.ok, true, sim.error);
    assert.equal(JSON.stringify(sim).includes('INVALID_FOREACH'), false);
  }
});

test('hold_until correlation keys are normalized to trimmed 1-128 character strings', () => {
  const result = importN8nWorkflow(waitWorkflow({ resume: 'webhook', limitWaitTime: true, resumeAmount: 1, resumeUnit: 'hours' }));
  assert.equal(runHoldKey(result, 'pause', { deliveryId: '', id: 'ok_1' }), 'ok_1');
  assert.equal(runHoldKey(result, 'pause', { deliveryId: '   ', id: 7 }), '7');
  assert.equal(runHoldKey(result, 'pause', { deliveryId: '  padded  ' }), 'padded');
  const long = runHoldKey(result, 'pause', { deliveryId: 'x'.repeat(130) });
  assert.match(long, /^[0-9a-f]{32}$/);
  const dynamicLong = runHoldKey(result, 'pause', { messageId: ` ${'y'.repeat(129)} ` });
  assert.ok(dynamicLong.length >= 1 && dynamicLong.length <= 128);
  assert.equal(dynamicLong, dynamicLong.trim());
  const none = runHoldKey(result, 'pause', {});
  assert.ok(none.length >= 1 && none.length <= 128);
});

test('unsupported http credential types fail closed without inventing bearer secret refs', async () => {
  for (const [params, type] of [
    [{ authentication: 'genericCredentialType', genericAuthType: 'httpDigestAuth' }, 'httpDigestAuth'],
    [{ authentication: 'genericCredentialType', genericAuthType: 'httpCustomAuth' }, 'httpCustomAuth'],
    [{ authentication: 'predefinedCredentialType', nodeCredentialType: 'oAuth1Api' }, 'oAuth1Api'],
  ]) {
    const result = importN8nWorkflow(httpWorkflow(params));
    assert.equal(result.ok, false, type);
    assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_HTTP_AUTH_UNSUPPORTED'), type);
    assert.equal(result.definition.nodes.find(n => n.id === 'call').type, 'noop', type);
    assert.equal(JSON.stringify(result.definition).includes('$secretRef'), false, type);
    assert.equal(JSON.stringify(result.definition).includes('Bearer'), false, type);
  }
});

test('structured switch and if rules without operator.operation fail closed', async () => {
  const missing = [
    { leftValue: '={{ $json.tier }}', rightValue: 'gold', operator: { type: 'string' } },
    { leftValue: '={{ $json.tier }}', rightValue: 'gold' },
    { leftValue: '={{ $json.tier }}', rightValue: 'gold', operator: { type: 'string', operation: '  ' } },
  ];
  for (const condition of missing) {
    const result = importN8nWorkflow(switchWorkflow({ rules: { values: [{ conditions: { combinator: 'and', conditions: [condition] } }] }, options: { fallbackOutput: 'extra' } }, [['Gold'], ['Other']]));
    assert.equal(result.ok, false);
    assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_CONDITION_OPERATOR_INVALID'));
    assert.equal(result.definition.nodes.find(n => n.id === 'route').type, 'noop');
    assert.deepEqual(result.definition.edges.filter(e => e.from === 'route'), []);
    assert.equal(result.definition.nodes.some(n => n.id === 'gold'), false);
    const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { tier: 'silver' } });
    assert.equal(sim.steps.some(step => step.nodeId === 'gold' || step.nodeId === 'other'), false);
    await assertParity(result);
  }
  const branch = importN8nWorkflow({
    name: 'If Missing Op',
    nodes: [manual, { name: 'Check', type: 'n8n-nodes-base.if', typeVersion: 2, parameters: { conditions: { combinator: 'and', conditions: [missing[0]] } } }, noop('Yes')],
    connections: { Start: main(['Check']), Check: main(['Yes']) },
  });
  assert.equal(branch.ok, false);
  assert.equal(branch.definition.nodes.find(n => n.id === 'check').type, 'noop');
  assert.equal(branch.definition.nodes.some(n => n.id === 'yes'), false);
});

test('an IF with a valid condition and a malformed sibling fails closed with a blocking error', async () => {
  for (const combinator of ['and', 'or']) {
    const result = importN8nWorkflow({
      name: 'Malformed Sibling',
      nodes: [
        webhookStart,
        { name: 'Check', type: 'n8n-nodes-base.if', typeVersion: 2, parameters: { conditions: { combinator, conditions: [{ leftValue: '={{ $json.tier }}', rightValue: 'gold', operator: { type: 'string', operation: 'equals' } }, 'not-a-condition'] } } },
        noop('Gold'),
        noop('Other'),
      ],
      connections: { Start: main(['Check']), Check: main(['Gold'], ['Other']) },
    });
    assert.equal(result.ok, false, combinator);
    assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_IF_CONDITION_INVALID' && f.severity === 'error'), combinator);
    assert.equal(result.definition.nodes.find(n => n.id === 'check').type, 'noop', combinator);
    assert.deepEqual(result.definition.edges.filter(e => e.from === 'check'), [], combinator);
  }
  const legacy = importN8nWorkflow({
    name: 'Legacy Malformed Sibling',
    nodes: [
      webhookStart,
      { name: 'Check', type: 'n8n-nodes-base.if', typeVersion: 1, parameters: { conditions: { string: [{ value1: '={{ $json.tier }}', operation: 'equals', value2: 'gold' }, 'bad'] } } },
      noop('Gold'),
    ],
    connections: { Start: main(['Check']), Check: main(['Gold']) },
  });
  assert.equal(legacy.ok, false);
  assert.ok(legacy.report.validation.findings.some(f => f.rule === 'N8N_IF_CONDITION_INVALID'));
});

test('split in batches directly after a webhook, form, chat or schedule trigger fails closed', async () => {
  const triggers = [
    { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
    { name: 'Start', type: 'n8n-nodes-base.formTrigger', parameters: { formTitle: 'Intake', formFields: { values: [{ fieldLabel: 'Name' }] } } },
    { name: 'Start', type: '@n8n/n8n-nodes-langchain.chatTrigger', parameters: {} },
    { name: 'Start', type: 'n8n-nodes-base.scheduleTrigger', parameters: { rule: { interval: [{ field: 'hours', hoursInterval: 1 }] } } },
  ];
  for (const start of triggers) {
    const result = importN8nWorkflow({
      name: 'Non Array Trigger',
      nodes: [start, { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } }, noop('Finish'), noop('Body')],
      connections: { Start: main(['Loop']), Loop: main(['Finish'], ['Body']), Body: main(['Loop']) },
    });
    assert.equal(result.ok, false, start.type);
    assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_SPLIT_IN_BATCHES_SOURCE_NOT_ARRAY'), start.type);
    assert.equal(result.definition.nodes.find(n => n.id === 'loop').type, 'noop', start.type);
    assert.deepEqual(result.definition.edges.filter(e => e.from === 'loop'), [], start.type);
    assert.equal(result.definition.nodes.some(n => n.type === 'for_each'), false, start.type);
    assert.equal(result.definition.nodes.some(n => n.type === 'http_request'), false, start.type);
  }
});

test('split in batches after a set node or other object-producing node fails closed instead of emitting an invalid for_each', async () => {
  const setNode = { name: 'Shape', type: 'n8n-nodes-base.set', parameters: { assignments: { assignments: [{ name: 'items', value: '={{ $json.items }}' }] } } };
  const sources = [setNode, { name: 'Shape', type: '@n8n/n8n-nodes-langchain.agent', parameters: {} }];
  for (const source of sources) {
    const result = importN8nWorkflow({
      name: 'Object Source',
      nodes: [webhookStart, source, { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } }, noop('Finish'), noop('Body')],
      connections: { Start: main(['Shape']), Shape: main(['Loop']), Loop: main(['Finish'], ['Body']), Body: main(['Loop']) },
    });
    assert.equal(result.ok, false, source.type);
    assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_SPLIT_IN_BATCHES_SOURCE_NOT_ARRAY'), source.type);
    assert.equal(result.definition.nodes.find(n => n.id === 'loop').type, 'noop', source.type);
    assert.deepEqual(result.definition.edges.filter(e => e.from === 'loop'), [], source.type);
    assert.equal(result.definition.nodes.some(n => n.type === 'for_each'), false, source.type);
  }
  const split = importN8nWorkflow({
    name: 'Array Source',
    nodes: [webhookStart, { name: 'Split', type: 'n8n-nodes-base.splitOut', parameters: { fieldToSplitOut: 'items' } }, { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } }, noop('Finish'), noop('Body')],
    connections: { Start: main(['Split']), Split: main(['Loop']), Loop: main(['Finish'], ['Body']), Body: main(['Loop']) },
  });
  assert.equal(split.ok, true, JSON.stringify(split.report.validation.findings));
  assert.equal(split.definition.nodes.find(n => n.id === 'loop').items.$expr, 'steps.split.output');
  const sim = await simulateFlowDryRun(split.definition, { strictKernelExpr: true, triggerPayload: { items: [{ a: 1 }, { a: 2 }] } });
  assert.equal(sim.ok, true, sim.error);
});

test('payload digest keys on the per-event delivery id and ignores a shared webhook subscription id', () => {
  const result = importN8nWorkflow({
    name: 'Gate',
    nodes: [webhookStart, postNode('Notify')],
    connections: { Start: main(['Notify']) },
  });
  const first = runCodeNode(result, 'idempotency_digest', { webhook_id: 'wh_sub_1', event_id: 'evt_1' });
  const second = runCodeNode(result, 'idempotency_digest', { webhook_id: 'wh_sub_1', event_id: 'evt_2' });
  assert.equal(first.digest, 'evt_1');
  assert.equal(second.digest, 'evt_2');
  const bare1 = runCodeNode(result, 'idempotency_digest', { webhook_id: 'wh_sub_1', amount: 1 });
  const bare2 = runCodeNode(result, 'idempotency_digest', { webhook_id: 'wh_sub_1', amount: 2 });
  assert.notEqual(bare1.digest, bare2.digest);
  assert.match(bare1.digest, /^[0-9a-f]{32}$/);
});

test('an unlimited webhook or form wait is rejected while a limited wait wires matched and timeout', async () => {
  for (const resume of ['webhook', 'form']) {
    const limited = importN8nWorkflow(waitWorkflow({ resume, limitWaitTime: true, resumeAmount: 30, resumeUnit: 'minutes' }));
    assert.deepEqual(limited.definition.edges.filter(e => e.from === 'pause').map(e => [e.port, e.to]), [['matched', 'after'], ['timeout', 'after']]);
    for (const params of [{ resume }, { resume, limitWaitTime: false }]) {
      const unlimited = importN8nWorkflow(waitWorkflow(params));
      assert.equal(unlimited.ok, false);
      assert.ok(unlimited.report.validation.findings.some(f => f.rule === 'N8N_WAIT_TIMEOUT_REQUIRED'));
      assert.equal(unlimited.definition.edges.some(e => e.from === 'pause'), false);
    }
  }
});

test('idempotency digest prefers per-message identifiers over a generic id', async () => {
  const result = importN8nWorkflow({
    name: 'Digest Order',
    nodes: [webhookStart, postNode('Notify')],
    connections: { Start: main(['Notify']) },
  });
  const first = runCodeNode(result, 'idempotency_digest', { id: 'acct_1', messageId: 'msg_1' });
  const second = runCodeNode(result, 'idempotency_digest', { id: 'acct_1', messageId: 'msg_2' });
  assert.equal(first.digest, 'msg_1');
  assert.equal(second.digest, 'msg_2');
  assert.notEqual(first.digest, second.digest);
  assert.equal(runCodeNode(result, 'idempotency_digest', { id: 'acct_1', request_id: 'req_9' }).digest, 'req_9');
  assert.match(runCodeNode(result, 'idempotency_digest', { id: 'acct_1' }).digest, /^[0-9a-f]{32}$/);
});

test('a generic entity id never collapses distinct deliveries and verified delivery headers still win', () => {
  const result = importN8nWorkflow({
    name: 'Orders',
    nodes: [webhookStart, postNode('Notify')],
    connections: { Start: main(['Notify']) },
  });
  const paid = runCodeNode(result, 'idempotency_digest', { id: 'ord_1', status: 'paid' });
  const refunded = runCodeNode(result, 'idempotency_digest', { id: 'ord_1', status: 'refunded' });
  assert.notEqual(paid.digest, refunded.digest);
  assert.match(paid.digest, /^[0-9a-f]{32}$/);
  const nestedPaid = runCodeNode(result, 'idempotency_digest', { payload: { id: 'ord_1', status: 'paid' } });
  const nestedRefunded = runCodeNode(result, 'idempotency_digest', { payload: { id: 'ord_1', status: 'refunded' } });
  assert.notEqual(nestedPaid.digest, nestedRefunded.digest);
  assert.equal(runCodeNode(result, 'idempotency_digest', { id: 'ord_1', headers: { 'X-Shopify-Webhook-Id': 'wh_9' } }).digest, 'wh_9');
  assert.equal(runCodeNode(result, 'idempotency_digest', { id: 'ord_1', headers: { 'x-github-delivery': 'gh_1' } }).digest, 'gh_1');
  assert.equal(runCodeNode(result, 'idempotency_digest', { id: 'ord_1', headers: { 'svix-id': 'msg_s' } }).digest, 'msg_s');
  assert.equal(runCodeNode(result, 'idempotency_digest', { id: 'ord_1', stripe_event_id: 'evt_s' }).digest, 'evt_s');
});

test('an expression-mode switch fails closed and drops every outgoing edge', async () => {
  const result = importN8nWorkflow(
    switchWorkflow({ mode: 'expression', output: '={{ 1 }}', rules: { values: [] } }, [['Gold'], ['Silver']]),
  );
  assert.equal(result.ok, false);
  assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_SWITCH_EXPRESSION_UNSUPPORTED' && f.severity === 'error'));
  const route = result.definition.nodes.find(n => n.id === 'route');
  assert.equal(route.type, 'noop');
  assert.equal(result.definition.edges.some(e => e.from === 'route'), false);
});

test('an agent output example with more than 32 properties fails closed instead of truncating', async () => {
  const example = {};
  for (let i = 0; i < 32; i += 1) example[`field_${i}`] = 'x';
  example.verdict = 'approve';
  const result = importN8nWorkflow(
    agentWorkflow(
      { text: 'Triage this ticket' },
      [
        { name: 'Slack Tool', type: 'n8n-nodes-base.slackTool', parameters: { resource: 'message', operation: 'post' } },
        { name: 'Model', type: '@n8n/n8n-nodes-langchain.lmChatOpenAi', parameters: {} },
        { name: 'Parser', type: '@n8n/n8n-nodes-langchain.outputParserStructured', parameters: { schemaType: 'fromJson', jsonSchemaExample: JSON.stringify(example) } },
      ],
      { 'Slack Tool': ai('ai_tool', 'Agent'), Model: ai('ai_languageModel', 'Agent'), Parser: ai('ai_outputParser', 'Agent') },
    ),
  );
  assert.equal(result.ok, false);
  assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_AGENT_SCHEMA_TOO_LARGE' && f.severity === 'error'));
  assert.equal(result.definition.nodes.find(n => n.id === 'agent').type, 'noop');
});

test('split in batches over an http_request hydrates the response through split_out before for_each', async () => {
  const result = importN8nWorkflow({
    name: 'Batch Http Hydrate',
    nodes: [
      manual,
      { name: 'Fetch', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'GET', url: 'https://api.example.com/items' } },
      { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } },
      noop('Finish'),
      noop('Body'),
    ],
    connections: { Start: main(['Fetch']), Fetch: main(['Loop']), Loop: main(['Finish'], ['Body']), Body: main(['Loop']) },
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const extract = result.definition.nodes.find(n => n.type === 'split_out');
  assert.equal(extract.input.$expr, 'steps.fetch.output');
  assert.equal(extract.path, 'body');
  const loop = result.definition.nodes.find(n => n.id === 'loop');
  assert.equal(loop.items.$expr, `steps.${extract.id}.output`);
  assert.deepEqual(result.definition.edges.filter(e => e.to === loop.id && e.from !== 'body').map(e => e.from), [extract.id]);
  assert.deepEqual(result.definition.edges.filter(e => e.to === extract.id).map(e => e.from), ['fetch']);
  await assertParity(result);
  const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: {}, pinData: { fetch: { status: 200, headers: {}, body: [{ id: '1' }, { id: '2' }] } } });
  assert.equal(sim.ok, true, sim.error);
  assert.equal(JSON.stringify(sim).includes('INVALID_FOREACH'), false);
  assert.equal(JSON.stringify(sim).includes('MissingPath'), false);
});

test('webhook and form waits inside a split in batches loop fail closed whether limited or not', async () => {
  for (const [resume, limit] of [['webhook', {}], ['form', {}], ['webhook', { limitWaitTime: true, resumeAmount: 30, resumeUnit: 'minutes' }], ['form', { limitWaitTime: true, resumeAmount: 1, resumeUnit: 'hours' }]]) {
    const result = importN8nWorkflow({
      name: 'Loop Wait',
      nodes: [
        { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
        splitItems,
        { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } },
        noop('Finish'),
        { name: 'Pause', type: 'n8n-nodes-base.wait', parameters: { resume, ...limit } },
        noop('After'),
      ],
      connections: { Start: main(['Items']), Items: main(['Loop']), Loop: main(['Finish'], ['Pause']), Pause: main(['After']), After: main(['Loop']) },
    });
    assert.equal(result.ok, false, resume);
    assert.ok(result.report.validation.findings.some(f => f.rule === (limit.limitWaitTime === true ? 'N8N_LOOP_HOLD_WAIT_UNSUPPORTED' : 'N8N_WAIT_TIMEOUT_REQUIRED')), resume);
    const pause = result.definition.nodes.find(n => n.id === 'pause');
    assert.equal(pause.type, 'noop');
    assert.equal(result.definition.edges.some(e => e.from === 'pause'), false);
    assert.equal(result.definition.nodes.some(n => n.type === 'hold_until'), false);
  }
});

test('limited waits fall back to the pre-wait payload on timeout and use the resumed payload on match', async () => {
  for (const resume of ['webhook', 'form']) {
    const result = importN8nWorkflow({
      name: 'Limited Wait',
      nodes: [
        { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
        { name: 'Pause', type: 'n8n-nodes-base.wait', parameters: { resume, limitWaitTime: true, resumeAmount: 30, resumeUnit: 'minutes' } },
        { name: 'Notify', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://api.example.com/notify', sendBody: true, bodyParameters: { parameters: [{ name: 'who', value: '={{ $json.who }}' }] } } },
      ],
      connections: { Start: main(['Pause']), Pause: main(['Notify'], ['Notify']) },
    });
    const serialized = JSON.stringify(result.definition);
    assert.equal(serialized.includes('coalesce(steps.pause.output.payload.who'), false);
    assert.ok(serialized.includes('steps.pause_resolved.output.f0'), serialized);
    await assertParity(result);
    const matched = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { who: 'original' }, pinData: { pause: { matched: true, payload: { who: 'resumed' } } } });
    assert.equal(matched.ok, true, matched.error);
    assert.ok(JSON.stringify(matched).includes('resumed'));
    const timeout = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { who: 'original' }, pinData: { pause: { timeout: true, matched: false } } });
    assert.equal(timeout.ok, true, timeout.error);
    assert.ok(JSON.stringify(timeout).includes('original'));
    assert.equal(JSON.stringify(timeout).includes('"who":null'), false);
  }
});

test('a limited wait that matches with a null field never leaks the pre-wait value, while a timeout restores it', async () => {
  const result = importN8nWorkflow({
    name: 'Null Decision',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      { name: 'Pause', type: 'n8n-nodes-base.wait', parameters: { resume: 'webhook', limitWaitTime: true, resumeAmount: 30, resumeUnit: 'minutes' } },
      { name: 'Notify', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://api.example.com/notify', sendBody: true, bodyParameters: { parameters: [{ name: 'decision', value: '={{ $json.decision }}' }] } } },
    ],
    connections: { Start: main(['Pause']), Pause: main(['Notify'], ['Notify']) },
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const byId = id => result.definition.nodes.find(n => n.id === id);
  assert.equal(byId('pause_matched_payload').type, 'transform');
  assert.equal(byId('pause_timeout_payload').type, 'transform');
  assert.deepEqual(byId('pause_resolved').input, { $expr: 'coalesce(steps.pause_matched_payload.output, steps.pause_timeout_payload.output)' });
  assert.deepEqual(result.definition.edges.filter(e => e.from === 'pause').map(e => `${e.port}>${e.to}`).sort(), ['matched>pause_matched_payload', 'timeout>pause_timeout_payload']);
  assert.deepEqual(result.definition.edges.filter(e => e.to === 'notify').map(e => e.from), ['pause_resolved']);
  assert.equal(JSON.stringify(result.definition).includes('coalesce(steps.pause.output.payload'), false);
  await assertParity(result);
  const resolvedData = sim => sim.steps.find(step => step.nodeId === 'pause_resolved').output;
  const matched = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { decision: 'approve' }, pinData: { pause: { matched: true, payload: { decision: null } } } });
  assert.equal(matched.ok, true, matched.error);
  assert.equal(resolvedData(matched).matched, true);
  assert.equal(resolvedData(matched).f0, null);
  assert.ok(matched.steps.some(step => step.nodeId === 'notify'));
  const timeout = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { decision: 'approve' }, pinData: { pause: { timeout: true, matched: false } } });
  assert.equal(timeout.ok, true, timeout.error);
  assert.equal(resolvedData(timeout).matched, false);
  assert.equal(resolvedData(timeout).f0, 'approve');
  assert.ok(timeout.steps.some(step => step.nodeId === 'notify'));
});

test('a limited wait extracts only the referenced fields so a large payload never lands in the resolved output', async () => {
  const result = importN8nWorkflow({
    name: 'Compact Wait',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      { name: 'Pause', type: 'n8n-nodes-base.wait', parameters: { resume: 'webhook', limitWaitTime: true, resumeAmount: 30, resumeUnit: 'minutes' } },
      { name: 'Notify', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://api.example.com/notify', sendBody: true, bodyParameters: { parameters: [{ name: 'decision', value: '={{ $json.decision }}' }, { name: 'amount', value: '={{ $json.amount }}' }] } } },
    ],
    connections: { Start: main(['Pause']), Pause: main(['Notify'], ['Notify']) },
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const byId = id => result.definition.nodes.find(n => n.id === id);
  assert.deepEqual(byId('pause_matched_payload').fields, {
    matched: true,
    f0: { $expr: 'steps.pause.output.payload.decision' },
    f1: { $expr: 'steps.pause.output.payload.amount' },
  });
  assert.deepEqual(byId('pause_matched_payload').input, { $expr: 'steps.pause.output' });
  assert.equal(byId('pause_timeout_payload').fields.matched, false);
  assert.equal(JSON.stringify(byId('pause_timeout_payload').fields).includes('"$expr":"trigger"'), false);
  assert.deepEqual(byId('pause_timeout_payload').input, { $expr: 'trigger' });
  assert.deepEqual(byId('pause_resolved').input, { $expr: 'coalesce(steps.pause_matched_payload.output, steps.pause_timeout_payload.output)' });
  await assertParity(result);
  const big = 'x'.repeat(100 * 1024);
  const matched = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { decision: 'approve', amount: 3, filler: big }, pinData: { pause: { matched: true, payload: { decision: null, amount: 7, filler: big } } } });
  assert.equal(matched.ok, true, matched.error);
  const resolvedMatched = matched.steps.find(step => step.nodeId === 'pause_resolved').output;
  assert.deepEqual(resolvedMatched, { matched: true, f0: null, f1: 7 });
  const timeout = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: { decision: 'approve', amount: 3, filler: big }, pinData: { pause: { timeout: true, matched: false } } });
  assert.equal(timeout.ok, true, timeout.error);
  const resolvedTimeout = timeout.steps.find(step => step.nodeId === 'pause_resolved').output;
  assert.deepEqual(resolvedTimeout, { matched: false, f0: 'approve', f1: 3 });
  assert.ok(Buffer.byteLength(JSON.stringify(resolvedTimeout)) < 1024);
});

test('a limited wait whose whole payload is forwarded uses 1 MiB code nodes that return the payload at the root', async () => {
  const result = importN8nWorkflow({
    name: 'Whole Wait',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      { name: 'Pause', type: 'n8n-nodes-base.wait', parameters: { resume: 'webhook', limitWaitTime: true, resumeAmount: 30, resumeUnit: 'minutes' } },
      { name: 'Notify', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://api.example.com/notify', sendBody: true, specifyBody: 'json', jsonBody: '={{ $json }}' } },
    ],
    connections: { Start: main(['Pause']), Pause: main(['Notify'], ['Notify']) },
  });
  const byId = id => result.definition.nodes.find(n => n.id === id);
  for (const id of ['pause_matched_payload', 'pause_timeout_payload', 'pause_resolved']) {
    assert.equal(byId(id).type, 'code', id);
    assert.equal(byId(id).limits.maxInputBytes, 1_048_576, id);
    assert.equal(byId(id).limits.maxOutputBytes, 1_048_576, id);
  }
  assert.equal(JSON.stringify(result.definition).includes('output.data'), false);
  await assertParity(result);
});

test('the http body extractor is a native transform that passes the wasm validator without a sandbox limit', async () => {
  const result = importN8nWorkflow({
    name: 'Body Extract',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      { name: 'Fetch', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'GET', url: 'https://api.example.com/items', options: { response: { response: { fullResponse: true } } } } },
      { name: 'Notify', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://api.example.com/notify', sendBody: true, specifyBody: 'json', jsonBody: '={{ $node["Fetch"].json.body }}' } },
    ],
    connections: { Start: main(['Fetch']), Fetch: main(['Notify']) },
  });
  const body = result.definition.nodes.find(n => n.id === 'fetch_body');
  assert.ok(body, JSON.stringify(result.definition.nodes.map(n => n.id)));
  assert.equal(body.type, 'transform');
  assert.deepEqual(body.merge, [{ $expr: 'steps.fetch.output.body' }]);
  assert.equal(body.limits, undefined);
  assert.equal(result.definition.nodes.some(n => n.type === 'code' && JSON.stringify(n.input ?? {}).includes('steps.fetch.output')), false);
  await assertParity(result);
});

test('Split In Batches rejects an array node fed through a pass-through noop from the loop item', () => {
  const result = importN8nWorkflow({
    name: 'Loop Noop Sort',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      splitItems,
      { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } },
      { name: 'Done', type: 'n8n-nodes-base.noOp', parameters: {} },
      { name: 'Pass', type: 'n8n-nodes-base.noOp', parameters: {} },
      { name: 'Order', type: 'n8n-nodes-base.sort', parameters: { sortFieldsUi: { sortField: [{ fieldName: 'id' }] } } },
    ],
    connections: { Start: main(['Items']), Items: main(['Loop']), Loop: main(['Done'], ['Pass']), Pass: main(['Order']), Order: main(['Loop']) },
  });
  assert.equal(result.ok, false);
  assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_SPLIT_IN_BATCHES_BODY_UNSUPPORTED' && f.severity === 'error'), JSON.stringify(result.report.validation.findings));
});

function agentExampleResult(example) {
  return importN8nWorkflow(
    agentWorkflow(
      { text: 'Triage this ticket' },
      [
        { name: 'Shopify Tool', type: 'n8n-nodes-base.shopifyTool', parameters: { resource: 'order', operation: 'get' } },
        { name: 'Model', type: '@n8n/n8n-nodes-langchain.lmChatOpenAi', parameters: {} },
        { name: 'Parser', type: '@n8n/n8n-nodes-langchain.outputParserStructured', parameters: { schemaType: 'fromJson', jsonSchemaExample: JSON.stringify(example) } },
      ],
      { 'Shopify Tool': ai('ai_tool', 'Agent'), Model: ai('ai_languageModel', 'Agent'), Parser: ai('ai_outputParser', 'Agent') },
    ),
  );
}

test('agent example schemas keep spaced property names and model null values as null', async () => {
  const result = agentExampleResult({ 'risk score': 5, note: null, nested: { 'a b': 'x', gone: null } });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const schema = result.definition.nodes.find(n => n.id === 'agent').outputSchema;
  assert.deepEqual(schema.properties['risk score'], { type: 'integer' });
  assert.deepEqual(schema.properties.note, { type: 'null' });
  assert.deepEqual(schema.properties.nested.properties.gone, { type: 'null' });
  assert.deepEqual(schema.required, ['risk score', 'note', 'nested']);
  assert.equal(schema.additionalProperties, false);
  await assertParity(result);
});

test('agent example schemas with an unrepresentable property name fail closed', async () => {
  const result = agentExampleResult({ ok: 1, constructor: 3 });
  assert.equal(result.ok, false);
  assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_AGENT_SCHEMA_KEY_UNSUPPORTED' && f.severity === 'error'));
  assert.equal(result.definition.nodes.find(n => n.id === 'agent').type, 'noop');
});

test('a limited wait with an explicit expired branch wires only output 0 to matched and only output 1 to timeout', async () => {
  const http = (name, path) => ({ name, type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: `https://hooks.partner.test/${path}` } });
  const result = importN8nWorkflow({
    name: 'Limited Wait Branches',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      { name: 'Pause', type: 'n8n-nodes-base.wait', parameters: { resume: 'webhook', limitWaitTime: true, resumeAmount: 30, resumeUnit: 'minutes' } },
      http('Accepted', 'accepted'),
      http('Expired', 'expired'),
    ],
    connections: { Start: main(['Pause']), Pause: main(['Accepted'], ['Expired']) },
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  assert.deepEqual(
    result.definition.edges.filter(e => e.from === 'pause').map(e => `${e.port}>${e.to}`).sort(),
    ['matched>accepted', 'timeout>expired'],
  );
  await assertParity(result);
  const timedOut = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: {}, pinData: { pause: { matched: false, timeout: true } } });
  assert.equal(timedOut.ok, true, timedOut.error);
  const executed = timedOut.steps.map(step => step.nodeId);
  assert.ok(executed.includes('expired'));
  assert.equal(executed.includes('accepted'), false);
  const matched = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: {}, pinData: { pause: { matched: true } } });
  assert.equal(matched.ok, true, matched.error);
  assert.ok(matched.steps.some(step => step.nodeId === 'accepted'));
  assert.equal(matched.steps.some(step => step.nodeId === 'expired'), false);
});

test('a whole-response $json forwarded from an http_request reads the hydrated root body step', async () => {
  const result = importN8nWorkflow({
    name: 'Forward Body',
    nodes: [
      manual,
      { name: 'Fetch', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'GET', url: 'https://api.example.com/big' } },
      { name: 'Send', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://hooks.partner.test/forward', sendBody: true, specifyBody: 'json', jsonBody: '={{ $json }}' } },
    ],
    connections: { Start: main(['Fetch']), Fetch: main(['Send']) },
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const extract = result.definition.nodes.find(n => n.id === 'fetch_body');
  assert.equal(extract.type, 'transform');
  assert.deepEqual(extract.merge, [{ $expr: 'steps.fetch.output.body' }]);
  const send = result.definition.nodes.find(n => n.id === 'send');
  const serialized = JSON.stringify(send);
  assert.ok(serialized.includes('steps.fetch_body.output'));
  assert.equal(serialized.includes('steps.fetch.output.body'), false);
  assert.deepEqual(result.definition.edges.filter(e => e.to === 'send').map(e => e.from), ['fetch_body']);
  await assertParity(result);
  const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: {}, pinData: { fetch: { status: 200, headers: {}, body: { id: 7 } } } });
  assert.equal(sim.ok, true, sim.error);
  const large = { id: 7, blob: 'x'.repeat(1_300_000) };
  const bigSim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: {}, pinData: { fetch: { status: 200, headers: {}, body: large } } });
  assert.equal(bigSim.ok, true, bigSim.error);
  const forwarded = bigSim.steps.find(step => step.nodeId === 'fetch_body');
  assert.equal(forwarded.output.blob.length, 1_300_000);
  assert.equal(result.definition.nodes.some(n => n.type === 'code' && JSON.stringify(n.input ?? {}).includes('steps.fetch.output')), false);
});

test('an agent output schema with a non-integer enum value fails closed at import time', () => {
  for (const schema of [
    { type: 'object', properties: { score: { type: 'number', enum: [0.5, 1] } }, required: ['score'] },
    { type: 'object', properties: { score: { type: 'number', minimum: 0.5 } }, required: ['score'] },
  ]) {
    const result = importN8nWorkflow(
      agentWorkflow(
        { text: 'Triage' },
        [{ name: 'Parser', type: '@n8n/n8n-nodes-langchain.outputParserStructured', parameters: { schemaType: 'manual', inputSchema: JSON.stringify(schema) } }],
        { Parser: ai('ai_outputParser', 'Agent') },
      ),
    );
    assert.equal(result.ok, false);
    assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_AGENT_SCHEMA_INVALID' && f.severity === 'error'), JSON.stringify(result.report.validation.findings));
    const agent = result.definition.nodes.find(n => n.id === 'agent');
    assert.equal(agent.type, 'noop');
    assert.equal(result.definition.edges.some(e => e.from === 'agent'), false);
  }
});

function batchBodyWorkflow(bodyNode, batchSize = 5) {
  return {
    name: 'Batch Body',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      splitItems,
      { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize } },
      bodyNode,
      noop('Finish'),
    ],
    connections: { Start: main(['Items']), Items: main(['Loop']), Loop: main(['Finish'], ['Body']), Body: main(['Loop']) },
  };
}

test('splitInBatches rejects array-expecting Limit and Sort bodies fed by loop.item', () => {
  for (const type of ['n8n-nodes-base.limit', 'n8n-nodes-base.sort']) {
    const result = importN8nWorkflow(batchBodyWorkflow({ name: 'Body', type, parameters: type.endsWith('limit') ? { maxItems: 1 } : { sortFieldsUi: { sortField: [{ fieldName: 'a' }] } } }));
    assert.equal(result.ok, false, type);
    assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_SPLIT_IN_BATCHES_BODY_UNSUPPORTED' && f.severity === 'error'), JSON.stringify(result.report.validation.findings));
    assert.equal(result.definition.nodes.find(n => n.id === 'loop').type, 'noop');
    assert.equal(result.definition.edges.some(e => e.from === 'loop'), false);
  }
});

test('splitInBatches with batchSize above one rejects a Wait body that would multiply delays per item', () => {
  const wait = { name: 'Body', type: 'n8n-nodes-base.wait', parameters: { amount: 1, unit: 'hours' } };
  const result = importN8nWorkflow(batchBodyWorkflow(wait, 5));
  assert.equal(result.ok, false);
  assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_SPLIT_IN_BATCHES_BODY_UNSUPPORTED' && f.severity === 'error'));
  assert.equal(result.definition.nodes.find(n => n.id === 'loop').type, 'noop');
  assert.equal(result.definition.edges.some(e => e.from === 'loop'), false);
  const single = importN8nWorkflow(batchBodyWorkflow(wait, 1));
  assert.equal(single.report.validation.findings.some(f => f.rule === 'N8N_SPLIT_IN_BATCHES_BODY_UNSUPPORTED'), false);
});

test('a whole http body forwarded from an http_request uses the root hydrated transform output instead of a field of an externalizable envelope', async () => {
  const result = importN8nWorkflow({
    name: 'Forward Body Root',
    nodes: [
      manual,
      { name: 'Fetch', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'GET', url: 'https://api.example.com/big' } },
      { name: 'Send', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://hooks.partner.test/forward', sendBody: true, specifyBody: 'json', jsonBody: '={{ $json }}' } },
    ],
    connections: { Start: main(['Fetch']), Fetch: main(['Send']) },
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const body = result.definition.nodes.find(n => n.id === 'fetch_body');
  assert.equal(body.type, 'transform');
  assert.deepEqual(body.merge, [{ $expr: 'steps.fetch.output.body' }]);
  assert.ok(warningCodes(result).includes('N8N_HTTP_BODY_OBJECT_REQUIRED'));
  const send = result.definition.nodes.find(n => n.id === 'send');
  assert.deepEqual(send.body, { $expr: 'steps.fetch_body.output' });
  assert.equal(JSON.stringify(send).includes('.output.f0'), false);
  assert.deepEqual(result.definition.edges.filter(e => e.to === 'send').map(e => e.from), ['fetch_body']);
  await assertParity(result);
  const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: {}, pinData: { fetch: { status: 200, headers: {}, body: { id: 7 } } } });
  assert.equal(sim.ok, true, sim.error);
});

test('a whole-payload wait read mixed with an if condition rewrites both expressions and filter paths', async () => {
  const result = importN8nWorkflow({
    name: 'Whole And Field',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      { name: 'Pause', type: 'n8n-nodes-base.wait', parameters: { resume: 'webhook', limitWaitTime: true, resumeAmount: 30, resumeUnit: 'minutes' } },
      { name: 'Send', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://api.example.com/notify', sendBody: true, specifyBody: 'json', jsonBody: '={{ $json }}' } },
      { name: 'Check', type: 'n8n-nodes-base.if', typeVersion: 2, parameters: { conditions: { conditions: [{ leftValue: '={{ $json.answer }}', rightValue: 'yes', operator: { type: 'string', operation: 'equals' } }] } } },
      noop('Yes'),
      noop('No'),
    ],
    connections: { Start: main(['Pause']), Pause: main(['Send', 'Check'], ['Send', 'Check']), Check: main(['Yes'], ['No']) },
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const send = result.definition.nodes.find(n => n.id === 'send');
  assert.deepEqual(send.body, { $expr: 'steps.pause_resolved.output' });
  assert.equal(result.definition.nodes.find(n => n.id === 'check').condition.path, 'steps.pause_resolved_2.output.f0');
  assert.deepEqual(result.definition.nodes.find(n => n.id === 'pause_matched_payload_2').fields, { matched: true, f0: { $expr: 'steps.pause.output.payload.answer' } });
  await assertParity(result);
  const run = async answer => simulateFlowDryRun(result.definition, {
    strictKernelExpr: true,
    triggerPayload: {},
    pinData: { pause: { matched: true, payload: { answer } }, pause_resolved: { answer }, pause_resolved_2: { f0: answer } },
  });
  const yes = await run('yes');
  assert.equal(yes.ok, true, yes.error);
  assert.ok(yes.steps.some(step => step.nodeId === 'yes'));
  assert.equal(yes.steps.some(step => step.nodeId === 'no'), false);
  const no = await run('no');
  assert.equal(no.ok, true, no.error);
  assert.ok(no.steps.some(step => step.nodeId === 'no'));
  assert.equal(no.steps.some(step => step.nodeId === 'yes'), false);
});

test('a webhook feeding split in batches directly fails closed instead of inferring an item stream', () => {
  const result = importN8nWorkflow({
    name: 'Direct Webhook Loop',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 2 } },
      { name: 'Notify', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://hooks.partner.test/notify', sendBody: true, specifyBody: 'json', jsonBody: '={{ $json }}' } },
      noop('Finish'),
    ],
    connections: { Start: main(['Loop']), Loop: main(['Finish'], ['Notify']), Notify: main(['Loop']) },
  });
  assert.equal(result.ok, false);
  assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_SPLIT_IN_BATCHES_SOURCE_NOT_ARRAY' && f.severity === 'error'));
  assert.equal(result.definition.nodes.filter(n => n.type === 'http_request').length, 0);
  assert.equal(result.definition.nodes.some(n => n.type === 'for_each'), false);
  assert.equal(JSON.stringify(result.definition).includes('trigger.items'), false);
  assert.deepEqual(result.definition.edges.filter(e => e.from === 'loop'), []);
});

test('loop completion branches never read a synthetic count summary: a done consumer of count or a static write fails closed', async () => {
  const build = (doneNodes, doneConnections, extra = {}) => importN8nWorkflow({
    name: 'Large Loop Done',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      splitItems,
      { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } },
      { name: 'Body', type: 'n8n-nodes-base.set', parameters: { assignments: { assignments: [{ name: 'data', value: '={{ $json.count }}' }] } } },
      ...doneNodes,
    ],
    connections: { Start: main(['Items']), Items: main(['Loop']), Loop: main(...doneConnections, ['Body']), Body: main(['Loop']), ...extra },
  });
  const countReader = build(
    [{ name: 'Report', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://hooks.partner.test/count', sendBody: true, bodyParameters: { parameters: [{ name: 'n', value: '={{ $json.count }}' }] } } }],
    [['Report']],
  );
  const staticWrite = build(
    [{ name: 'Ping', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://hooks.partner.test/ping' } }],
    [['Ping']],
  );
  for (const result of [countReader, staticWrite]) {
    assert.equal(result.ok, false);
    assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_SPLIT_IN_BATCHES_DONE_UNSUPPORTED' && f.severity === 'error'));
    assert.equal(result.definition.nodes.filter(n => n.type === 'http_request').length, 0);
    assert.equal(result.definition.nodes.some(n => n.id === 'loop_summary'), false);
  }
  assert.equal(countReader.definition.nodes.find(n => n.id === 'report').type, 'noop');
  assert.equal(staticWrite.definition.nodes.find(n => n.id === 'ping').type, 'noop');
  assert.equal(countReader.definition.edges.some(e => e.from === 'report'), false);
  assert.equal(staticWrite.definition.edges.some(e => e.from === 'ping'), false);
  const logging = build([noop('Log')], [['Log']]);
  assert.equal(logging.ok, true, JSON.stringify(logging.report.validation.findings));
  assert.equal(logging.definition.nodes.find(n => n.id === 'log').type, 'noop');
  const throughNoop = build([noop('Log'), { name: 'Ping', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://hooks.partner.test/ping' } }], [['Log']], { Log: main(['Ping']) });
  const items = Array.from({ length: 2 }, (_, index) => ({ id: index, count: index === 0 ? 42 : 58 }));
  const sim = await simulateFlowDryRun(logging.definition, { strictKernelExpr: true, triggerPayload: { items } });
  assert.equal(sim.ok, true, sim.error);
  assert.equal(throughNoop.ok, false);
  assert.equal(throughNoop.definition.nodes.filter(n => n.type === 'http_request').length, 0);
});

test('waits that can reach the 360 day idempotency window block every http write after them', async () => {
  const build = parameters => importN8nWorkflow({
    name: 'Wait Window',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      { name: 'Pause', type: 'n8n-nodes-base.wait', parameters },
      { name: 'Notify', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://hooks.partner.test/notify', sendBody: true, specifyBody: 'json', jsonBody: '={{ $json }}' } },
    ],
    connections: { Start: main(['Pause']), Pause: main(['Notify']) },
  });
  const rule = result => result.report.validation.findings.filter(f => f.rule === 'N8N_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW');
  const absolute = build({ resume: 'specificTime', dateTime: '2031-01-01T00:00:00Z' });
  assert.equal(absolute.ok, false);
  assert.equal(rule(absolute).length, 1);
  assert.equal(absolute.definition.nodes.some(n => n.type === 'http_request'), false);
  const exact = build({ resume: 'timeInterval', amount: 360, unit: 'days' });
  assert.equal(exact.ok, false);
  assert.equal(rule(exact).length, 1);
  assert.equal(exact.definition.nodes.some(n => n.type === 'http_request'), false);
  const dynamic = build({ resume: 'specificTime', dateTime: '={{ $json.resumeAt }}' });
  assert.equal(rule(dynamic).length, 1);
  const within = build({ resume: 'timeInterval', amount: 30, unit: 'days' });
  assert.equal(rule(within).length, 0);
  assert.equal(within.definition.nodes.some(n => n.type === 'http_request'), true);
  await assertParity(within);
});

test('a loop whose per-batch wait multiplies past the 360 day window blocks http writes behind the wait', () => {
  const build = (amount, unit) => importN8nWorkflow({
    name: 'Loop Wait Window',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      splitItems,
      capItems(1000),
      { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 1 } },
      { name: 'Pause', type: 'n8n-nodes-base.wait', parameters: { resume: 'timeInterval', amount, unit } },
      { name: 'Notify', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://hooks.partner.test/done' } },
    ],
    connections: { Start: main(['Items']), Items: main(['Cap']), Cap: main(['Loop']), Loop: main([], ['Pause']), Pause: main(['Notify']), Notify: main(['Loop']) },
  });
  const heavy = build(1, 'days');
  assert.ok(heavy.report.validation.findings.some(f => f.rule === 'N8N_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'), JSON.stringify(heavy.report.validation.findings));
  assert.equal(heavy.definition.nodes.some(n => n.type === 'http_request'), false);
  const light = build(1, 'seconds');
  assert.equal(light.report.validation.findings.some(f => f.rule === 'N8N_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'), false, JSON.stringify(light.report.validation.findings));
  assert.equal(light.definition.nodes.some(n => n.type === 'http_request'), true);
});

const limitedHold = { resume: 'webhook', limitWaitTime: true, resumeAmount: 30, resumeUnit: 'minutes' };
const setAnswer = { name: 'Capture', type: 'n8n-nodes-base.set', parameters: { assignments: { assignments: [{ name: 'got', value: '={{ $json.answer }}' }] } } };

test('an agent list tool with a dynamic returnAll or a deeply nested restriction fails closed instead of granting unrestricted access', () => {
  const build = parameters => importN8nWorkflow(
    agentWorkflow(
      { text: 'Triage' },
      [{ name: 'Shopify Tool', type: 'n8n-nodes-base.shopifyTool', parameters: { resource: 'order', operation: 'getAll', ...parameters } }],
      { 'Shopify Tool': ai('ai_tool', 'Agent') },
    ),
  );
  const deep = { a: { b: { c: { d: { e: { f: 'C123' } } } } } };
  for (const parameters of [{ returnAll: '={{ $json.all }}' }, { returnAll: 'true' }, { returnAll: 1 }, { returnAll: true, filters: deep }]) {
    const result = build(parameters);
    assert.equal(result.ok, false, JSON.stringify(parameters));
    assert.equal(JSON.stringify(result.definition).includes('shopify_list_orders'), false, JSON.stringify(parameters));
    assert.ok(warningCodes(result).includes('N8N_AGENT_TOOL_SCOPE_RESTRICTIONS_UNSUPPORTED'), JSON.stringify(parameters));
  }
  assert.deepEqual(build({ returnAll: true }).definition.nodes.find(n => n.id === 'agent').allowedTools, ['shopify_list_orders']);
});

test('http routing reads are extracted independently so a sibling field above 64 KiB cannot externalize them', async () => {
  const result = importN8nWorkflow({
    name: 'Route And Forward',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      { name: 'Fetch', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'GET', url: 'https://api.example.com/tier' } },
      { name: 'Check', type: 'n8n-nodes-base.if', typeVersion: 2, parameters: { conditions: { conditions: [{ leftValue: '={{ $json.tier }}', rightValue: 'gold', operator: { type: 'string', operation: 'equals' } }] } } },
      { name: 'Send', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://hooks.partner.test/forward', sendBody: true, bodyParameters: { parameters: [{ name: 'big', value: '={{ $json.big }}' }] } } },
      noop('Gold'),
      noop('Other'),
    ],
    connections: { Start: main(['Fetch']), Fetch: main(['Check', 'Send']), Check: main(['Gold'], ['Other']) },
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const byId = id => result.definition.nodes.find(n => n.id === id);
  assert.equal(byId('check').condition.path, 'steps.fetch_route.output.v');
  assert.deepEqual(byId('fetch_route').fields, { v: { $expr: 'steps.fetch.output.body.tier' } });
  assert.deepEqual(byId('fetch_f0').fields, { v: { $expr: 'steps.fetch.output.body.big' } });
  assert.equal(JSON.stringify(byId('fetch_f0').fields).includes('tier'), false);
  await assertParity(result);
  const big = 'x'.repeat(100 * 1024);
  const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: {}, pinData: { fetch: { status: 200, headers: {}, body: { tier: 'gold', big } } } });
  assert.equal(sim.ok, true, sim.error);
  const route = sim.steps.find(step => step.nodeId === 'fetch_route').output;
  assert.deepEqual(route, { v: 'gold' });
  assert.ok(sim.steps.some(step => step.nodeId === 'gold'));
  assert.equal(sim.steps.some(step => step.nodeId === 'other'), false);
});

test('a whole-payload wait with a condition reader keeps a compact routing extractor that survives a payload above 64 KiB', async () => {
  const result = importN8nWorkflow({
    name: 'Whole And Route',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      { name: 'Pause', type: 'n8n-nodes-base.wait', parameters: limitedHold },
      { name: 'Send', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://api.example.com/notify', sendBody: true, specifyBody: 'json', jsonBody: '={{ $json }}' } },
      { name: 'Check', type: 'n8n-nodes-base.if', typeVersion: 2, parameters: { conditions: { conditions: [{ leftValue: '={{ $json.answer }}', rightValue: 'yes', operator: { type: 'string', operation: 'equals' } }] } } },
      noop('Yes'),
      noop('No'),
    ],
    connections: { Start: main(['Pause']), Pause: main(['Send', 'Check'], ['Send', 'Check']), Check: main(['Yes'], ['No']) },
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  await assertParity(result);
  const wasm = await validateFlow(result.definition);
  assert.equal(wasm.valid, true);
  const big = 'y'.repeat(100 * 1024);
  const matched = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: {}, pinData: { pause: { matched: true, payload: { answer: 'yes', filler: big } } } });
  assert.equal(matched.ok, true, matched.error);
  assert.ok(matched.steps.some(step => step.nodeId === 'yes'));
  assert.equal(matched.steps.some(step => step.nodeId === 'no'), false);
});

test('chained waits keep the first resumed payload when the second wait times out', async () => {
  const result = importN8nWorkflow({
    name: 'Chained Waits',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      { name: 'Wait A', type: 'n8n-nodes-base.wait', parameters: limitedHold },
      { name: 'Wait B', type: 'n8n-nodes-base.wait', parameters: limitedHold },
      setAnswer,
    ],
    connections: { Start: main(['Wait A']), 'Wait A': main(['Wait B'], ['Wait B']), 'Wait B': main(['Capture'], ['Capture']) },
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  await assertParity(result);
  const sim = await simulateFlowDryRun(result.definition, {
    strictKernelExpr: true,
    triggerPayload: {},
    pinData: { wait_a: { matched: true, payload: { answer: 'yes' } }, wait_a_resolved: { answer: 'yes' }, wait_b: { timeout: true, matched: false } },
  });
  assert.equal(sim.ok, true, sim.error);
  assert.deepEqual(result.definition.nodes.find(n => n.id === 'wait_b_timeout_payload').fields, { matched: false, f0: { $expr: 'steps.wait_a_resolved.output.answer' } });
  const captured = sim.steps.find(step => step.nodeId === 'capture').output;
  assert.equal(captured.got, 'yes');
});

test('a whole-payload wait rewrite resolves each generated alias once and never touches real f0 keys or string literals', async () => {
  const result = importN8nWorkflow({
    name: 'Alias Safety',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      { name: 'Pause', type: 'n8n-nodes-base.wait', parameters: limitedHold },
      { name: 'Send', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://api.example.com/notify', sendBody: true, specifyBody: 'json', jsonBody: '={{ $json }}' } },
      { name: 'Answer', type: 'n8n-nodes-base.if', typeVersion: 2, parameters: { conditions: { conditions: [{ leftValue: '={{ $json.answer }}', rightValue: 'steps.pause_resolved.output.f1', operator: { type: 'string', operation: 'equals' } }] } } },
      { name: 'Real', type: 'n8n-nodes-base.set', parameters: { assignments: { assignments: [{ name: 'a', value: '={{ $json.answer }}' }, { name: 'b', value: '={{ $json.f0 }}' }, { name: 'c', value: 'f0' }] } } },
      noop('Yes'),
      noop('No'),
    ],
    connections: { Start: main(['Pause']), Pause: main(['Send', 'Answer', 'Real'], ['Send', 'Answer', 'Real']), Answer: main(['Yes'], ['No']) },
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  await assertParity(result);
  const real = result.definition.nodes.find(n => n.id === 'real');
  const text = JSON.stringify(real);
  assert.deepEqual(real.fields ?? real.set ?? real.merge, { a: { $expr: 'steps.pause_resolved.output.answer' }, b: { $expr: 'steps.pause_resolved.output.f0' }, c: 'f0' });
  const check = JSON.stringify(result.definition.nodes.find(n => n.id === 'answer').condition);
  assert.ok(check.includes('steps.pause_resolved.output.f1'), check);
});

test('a wait with a dynamic interval, a non-finite amount or an unknown resume mode fails closed with no executable wait or write', () => {
  const cases = [
    { resume: 'timeInterval', amount: '={{ $json.delay }}', unit: 'days' },
    { amount: '={{ $json.delay }}', unit: 'days' },
    { resume: 'timeInterval', amount: 5, unit: '={{ $json.unit }}' },
    { resume: 'timeInterval', amount: -5, unit: 'days' },
    { resume: 'timeInterval', amount: Number.POSITIVE_INFINITY, unit: 'days' },
    { resume: 'timeInterval', amount: 5, unit: 'fortnights' },
    { resume: 'afterMidnight' },
    { resume: '={{ $json.mode }}' },
  ];
  for (const parameters of cases) {
    const result = importN8nWorkflow({
      name: 'Bad Wait',
      nodes: [
        { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
        { name: 'Pause', type: 'n8n-nodes-base.wait', parameters },
        postNode('Notify'),
      ],
      connections: { Start: main(['Pause']), Pause: main(['Notify']) },
    });
    const label = JSON.stringify(parameters);
    assert.equal(result.ok, false, label);
    assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_WAIT_UNSUPPORTED' && f.severity === 'error'), label);
    assert.equal(result.definition.nodes.filter(n => n.type === 'wait' || n.type === 'hold_until').length, 0, label);
    assert.equal(result.definition.nodes.filter(n => n.type === 'http_request').length, 0, label);
    assert.equal(result.definition.nodes.find(n => n.id === 'pause').type, 'noop', label);
    assert.equal(result.definition.edges.some(e => e.from === 'pause'), false, label);
  }
});

test('a node consuming the whole item stream after the completion branch of a loop fails closed', async () => {
  const result = importN8nWorkflow({
    name: 'Done Forward',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      splitItems,
      { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 5 } },
      { name: 'Body', type: 'n8n-nodes-base.set', parameters: { assignments: { assignments: [{ name: 'x', value: '={{ $json.a }}' }] } } },
      { name: 'Forward', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://hooks.partner.test/all', sendBody: true, specifyBody: 'json', jsonBody: '={{ $json }}' } },
    ],
    connections: { Start: main(['Items']), Items: main(['Loop']), Loop: main(['Forward'], ['Body']), Body: main(['Loop']) },
  });
  assert.equal(result.ok, false);
  assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_SPLIT_IN_BATCHES_DONE_UNSUPPORTED' && f.severity === 'error'));
  assert.equal(result.definition.nodes.filter(n => n.type === 'http_request').length, 0);
  assert.equal(result.definition.nodes.find(n => n.id === 'forward').type, 'noop');
  assert.equal(result.definition.edges.some(e => e.from === 'forward'), false);
  const summary = importN8nWorkflow({
    name: 'Done Count',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      splitItems,
      { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 5 } },
      { name: 'Body', type: 'n8n-nodes-base.set', parameters: { assignments: { assignments: [{ name: 'x', value: '={{ $json.a }}' }] } } },
      { name: 'Report', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://hooks.partner.test/count', sendBody: true, bodyParameters: { parameters: [{ name: 'n', value: '={{ $json.count }}' }] } } },
    ],
    connections: { Start: main(['Items']), Items: main(['Loop']), Loop: main(['Report'], ['Body']), Body: main(['Loop']) },
  });
  assert.equal(summary.ok, false);
  assert.ok(summary.report.validation.findings.some(f => f.rule === 'N8N_SPLIT_IN_BATCHES_DONE_UNSUPPORTED' && f.severity === 'error'));
  assert.equal(summary.definition.nodes.filter(n => n.type === 'http_request').length, 0);
});

test('an http array response feeding Limit is extracted with a split_out array instead of an object-only merge', async () => {
  const result = importN8nWorkflow({
    name: 'Http Limit',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      { name: 'Fetch', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'GET', url: 'https://api.example.com/list' } },
      { name: 'Top', type: 'n8n-nodes-base.limit', parameters: { maxItems: 2 } },
    ],
    connections: { Start: main(['Fetch']), Fetch: main(['Top']) },
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const top = result.definition.nodes.find(n => n.id === 'top');
  assert.deepEqual(top.input, { $expr: 'steps.top_items.output' });
  const extract = result.definition.nodes.find(n => n.id === 'top_items');
  assert.equal(extract.type, 'split_out');
  assert.equal(extract.path, 'body');
  assert.deepEqual(extract.input, { $expr: 'steps.fetch.output' });
  assert.equal(result.definition.nodes.some(n => n.type === 'transform' && Array.isArray(n.merge)), false);
  assert.deepEqual(result.definition.edges.filter(e => e.from === 'fetch').map(e => e.to), ['top_items']);
  assert.deepEqual(result.definition.edges.filter(e => e.to === 'top').map(e => e.from), ['top_items']);
  await assertParity(result);
  const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: {}, pinData: { fetch: { status: 200, headers: {}, body: [{ a: 1 }, { a: 2 }, { a: 3 }] } } });
  assert.equal(sim.ok, true, sim.error);
  assert.deepEqual(sim.steps.find(step => step.nodeId === 'top').output, [{ a: 1 }, { a: 2 }]);
});

test('a small batchSize caps the loop below the worker partition envelope and an oversized loop body is rejected', async () => {
  const build = (batchSize, bodyValue, bounded = false) => importN8nWorkflow({
    name: 'Loop Caps',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      splitItems,
      ...(bounded ? [capItems(100)] : []),
      { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize } },
      { name: 'Body', type: 'n8n-nodes-base.set', parameters: { assignments: { assignments: [{ name: 'x', value: bodyValue }] } } },
      noop('Finish'),
    ],
    connections: { Start: main(['Items']), Items: main([bounded ? 'Cap' : 'Loop']), Cap: main(['Loop']), Loop: main(['Finish'], ['Body']), Body: main(['Loop']) },
  });
  for (const size of [1, 2, 3]) {
    const unbounded = build(size, 'ok');
    assert.equal(unbounded.ok, false, String(size));
    assert.ok(unbounded.report.validation.findings.some(f => f.rule === 'N8N_SPLIT_IN_BATCHES_BATCH_SIZE_TOO_SMALL' && f.severity === 'error'), String(size));
    assert.equal(unbounded.definition.nodes.find(n => n.id === 'loop').type, 'noop', String(size));
  }
  const one = build(1, 'ok', true);
  assert.equal(one.ok, true, JSON.stringify(one.report.validation.findings));
  const loop = one.definition.nodes.find(n => n.id === 'loop');
  assert.equal(loop.maxItems, 2500);
  assert.equal(Math.ceil(loop.maxItems / loop.batchSize) <= 2500, true);
  assert.ok(warningCodes(one).includes('N8N_LOOP_ITEMS_CAPPED'));
  await assertParity(one);
  const four = build(4, 'ok');
  assert.equal(four.definition.nodes.find(n => n.id === 'loop').maxItems, 10000);
  assert.equal(warningCodes(four).includes('N8N_LOOP_ITEMS_CAPPED'), false);
  const oversized = build(5, 'z'.repeat(600 * 1024));
  assert.equal(oversized.ok, false);
  assert.ok(oversized.report.validation.findings.some(f => f.rule === 'N8N_SPLIT_IN_BATCHES_BODY_TOO_LARGE' && f.severity === 'error'));
  assert.equal(oversized.definition.nodes.some(n => n.type === 'for_each'), false);
  assert.equal(oversized.definition.nodes.find(n => n.id === 'loop').type, 'noop');
});

test('consecutive absolute waits take the later deadline instead of summing toward the idempotency window', async () => {
  const day = 86_400_000;
  const iso = days => new Date(Date.now() + days * day).toISOString();
  const build = (first, second) => importN8nWorkflow({
    name: 'Absolute Waits',
    nodes: [
      { name: 'Start', type: 'n8n-nodes-base.webhook', parameters: {} },
      { name: 'First', type: 'n8n-nodes-base.wait', parameters: { resume: 'specificTime', dateTime: iso(first) } },
      { name: 'Second', type: 'n8n-nodes-base.wait', parameters: { resume: 'specificTime', dateTime: iso(second) } },
      postNode('Notify'),
    ],
    connections: { Start: main(['First']), First: main(['Second']), Second: main(['Notify']) },
  });
  const within = build(190, 191);
  assert.equal(within.ok, true, JSON.stringify(within.report.validation.findings));
  assert.equal(within.definition.nodes.filter(n => n.type === 'http_request').length, 1);
  await assertParity(within);
  const beyond = build(190, 361);
  assert.equal(beyond.ok, false);
  assert.ok(beyond.report.validation.findings.some(f => f.rule === 'N8N_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'));
  assert.equal(beyond.definition.nodes.filter(n => n.type === 'http_request').length, 0);
});

test('a switch with a malformed rule becomes a disconnected placeholder with no executable downstream write', () => {
  const result = importN8nWorkflow({
    name: 'Bad Switch',
    nodes: [
      manual,
      { name: 'Route', type: 'n8n-nodes-base.switch', typeVersion: 3, parameters: { rules: { values: [goldRule, 'not-a-rule'] } } },
      postNode('Notify'),
    ],
    connections: { Start: main(['Route']), Route: main(['Notify'], ['Notify']) },
  });
  assert.equal(result.ok, false);
  assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_SWITCH_RULE_MALFORMED' && f.severity === 'error'));
  assert.equal(result.definition.nodes.find(n => n.id === 'route').type, 'noop');
  assert.equal(result.definition.nodes.filter(n => n.type === 'http_request').length, 0);
  assert.equal(result.definition.edges.some(e => e.from === 'route'), false);
});

test('the digest code hashes near-limit multi-byte UTF-8 and high object-count payloads exactly like SHA-256 of the canonical form', async () => {
  const result = importN8nWorkflow({
    name: 'Digest Limits',
    nodes: [webhookStart, postNode('Notify')],
    connections: { Start: main(['Notify']) },
  });
  const digestNode = result.definition.nodes.find(n => n.id === 'idempotency_digest');
  const { createHash } = await import('node:crypto');
  const canon = value => Array.isArray(value) ? `[${value.map(canon).join(',')}]` : value !== null && typeof value === 'object' ? `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canon(value[k])}`).join(',')}}` : JSON.stringify(value);
  const expected = input => createHash('sha256').update(canon(input)).digest('hex').slice(0, 32);
  const limit = digestNode.limits.maxInputBytes;
  const multibyte = { note: '😀é€'.repeat(Math.floor((limit - 1024) / 9)) };
  assert.ok(Buffer.byteLength(JSON.stringify(multibyte)) > limit - 4096);
  assert.ok(Buffer.byteLength(JSON.stringify(multibyte)) < limit);
  assert.equal((await runDigestCode(digestNode.code, multibyte)).digest, expected(multibyte));
  const manyObjects = { rows: Array.from({ length: 20_000 }, (_, i) => ({ i, k: `v${i}`, nested: { ok: i % 2 === 0 } })) };
  assert.ok(Buffer.byteLength(JSON.stringify(manyObjects)) < limit);
  assert.equal((await runDigestCode(digestNode.code, manyObjects)).digest, expected(manyObjects));
  const surrogateEdge = { s: `${'a'.repeat(63)}😀`, t: '\ud800', u: '\udc00x' };
  assert.equal((await runDigestCode(digestNode.code, surrogateEdge)).digest, expected(surrogateEdge));
});

const shopifyOrderTool = parameters => ({ name: 'Shopify Tool', type: 'n8n-nodes-base.shopifyTool', parameters: { resource: 'order', operation: 'getAll', ...parameters } });
const manualParser = schema => ({ name: 'Parser', type: '@n8n/n8n-nodes-langchain.outputParserStructured', parameters: { schemaType: 'manual', inputSchema: JSON.stringify(schema) } });
const batchLoopWorkflow = (loopParameters, bodyNodes = [noop('Body')]) => ({
  name: 'Batch Findings',
  nodes: [webhookStart, splitItems, { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: loopParameters }, ...bodyNodes],
  connections: { Start: main(['Items']), Items: main(['Loop']), Loop: main([], [bodyNodes[0].name]), ...(bodyNodes.length === 1 ? { [bodyNodes[0].name]: main(['Loop']) } : {}) },
});

test('a tool parameter object that holds a value next to sibling properties is not treated as a resource locator', () => {
  const build = parameters => importN8nWorkflow(
    agentWorkflow({ text: 'Triage' }, [shopifyOrderTool({ returnAll: true, ...parameters })], { 'Shopify Tool': ai('ai_tool', 'Agent') }),
  );
  const mixed = build({ filters: { value: '={{ $fromAI("q") }}', status: 'paid' } });
  assert.equal(mixed.ok, false);
  assert.equal(JSON.stringify(mixed.definition).includes('shopify_list_orders'), false);
  assert.ok(warningCodes(mixed).includes('N8N_AGENT_TOOL_SCOPE_RESTRICTIONS_UNSUPPORTED'));
  const locator = build({ filters: { __rl: true, mode: 'id', value: '={{ $fromAI("q") }}' } });
  assert.equal(locator.ok, true, JSON.stringify(locator.report.validation.findings));
  assert.deepEqual(locator.definition.nodes.find(n => n.id === 'agent').allowedTools, ['shopify_list_orders']);
  const pinnedLocator = build({ filters: { __rl: true, mode: 'id', value: 'order-1' } });
  assert.equal(pinnedLocator.ok, false);
});

test('each extracted http field gets its own single-field transform so a field above 64 KiB never externalizes a small sibling', async () => {
  const result = importN8nWorkflow({
    name: 'Split Extraction',
    nodes: [
      webhookStart,
      { name: 'Fetch', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'GET', url: 'https://api.example.com/doc' } },
      { name: 'Send', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://hooks.partner.test/forward', sendBody: true, bodyParameters: { parameters: [{ name: 'big', value: '={{ $json.big }}' }, { name: 'small', value: '={{ $json.small }}' }] } } },
    ],
    connections: { Start: main(['Fetch']), Fetch: main(['Send']) },
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const byId = id => result.definition.nodes.find(n => n.id === id);
  assert.deepEqual(byId('fetch_f0').fields, { v: { $expr: 'steps.fetch.output.body.big' } });
  assert.deepEqual(byId('fetch_f1').fields, { v: { $expr: 'steps.fetch.output.body.small' } });
  assert.deepEqual(byId('send').body, { big: { $expr: 'steps.fetch_f0.output.v' }, small: { $expr: 'steps.fetch_f1.output.v' } });
  assert.equal(result.definition.nodes.some(n => isRecordWithKeys(n.fields, ['f0', 'f1'])), false);
  await assertParity(result);
  const big = 'x'.repeat(70 * 1024);
  const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: {}, pinData: { fetch: { status: 200, headers: {}, body: { big, small: 'ok' } } } });
  assert.equal(sim.ok, true, sim.error);
  assert.deepEqual(sim.steps.find(step => step.nodeId === 'fetch_f1').output, { v: 'ok' });
  assert.equal(JSON.stringify(sim.steps.find(step => step.nodeId === 'fetch_f1').output).includes('blobRef'), false);
});

function isRecordWithKeys(value, keys) {
  return value !== null && typeof value === 'object' && keys.every(key => Object.hasOwn(value, key));
}

test('a forwarded http field becomes the root output of its own transform instead of a wrapped envelope', async () => {
  const result = importN8nWorkflow({
    name: 'Forward Field',
    nodes: [
      webhookStart,
      { name: 'Fetch', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'GET', url: 'https://api.example.com/doc' } },
      { name: 'Send', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://hooks.partner.test/forward', sendBody: true, specifyBody: 'json', jsonBody: '={{ $json.document }}' } },
    ],
    connections: { Start: main(['Fetch']), Fetch: main(['Send']) },
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const send = result.definition.nodes.find(n => n.id === 'send');
  assert.deepEqual(send.body, { $expr: 'steps.fetch_f0.output' });
  assert.deepEqual(result.definition.nodes.find(n => n.id === 'fetch_f0').merge, [{ $expr: 'steps.fetch.output.body.document' }]);
  await assertParity(result);
  const document = { text: 'y'.repeat(100 * 1024) };
  const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: {}, pinData: { fetch: { status: 200, headers: {}, body: { document } } } });
  assert.equal(sim.ok, true, sim.error);
  assert.deepEqual(sim.steps.find(step => step.nodeId === 'fetch_f0').output, document);
});

test('an unbounded batchSize below four fails closed instead of truncating while an explicit upstream Limit keeps the loop importable', async () => {
  const unbounded = importN8nWorkflow(batchLoopWorkflow({ batchSize: 1 }, [postNode('Body')]));
  assert.equal(unbounded.ok, false);
  assert.equal(unbounded.report.validation.ok, false);
  assert.ok(unbounded.report.validation.findings.some(f => f.rule === 'N8N_SPLIT_IN_BATCHES_BATCH_SIZE_TOO_SMALL' && f.severity === 'error'));
  assert.equal(unbounded.definition.nodes.find(n => n.id === 'loop').type, 'noop');
  assert.equal(unbounded.definition.nodes.some(n => n.type === 'for_each' || n.type === 'limit' || n.type === 'http_request'), false);
  assert.equal(unbounded.definition.edges.some(e => e.from === 'loop' || e.port === 'item'), false);
  const bounded = importN8nWorkflow({
    name: 'Bounded Single Batches',
    nodes: [webhookStart, splitItems, capItems(100), { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 1 } }, noop('Body')],
    connections: { Start: main(['Items']), Items: main(['Cap']), Cap: main(['Loop']), Loop: main([], ['Body']), Body: main(['Loop']) },
  });
  assert.equal(bounded.ok, true, JSON.stringify(bounded.report.validation.findings));
  const loop = bounded.definition.nodes.find(n => n.id === 'loop');
  assert.equal(loop.type, 'for_each');
  assert.equal(loop.batchSize, 1);
  assert.equal(loop.maxItems, 2500);
  assert.deepEqual(loop.items, { $expr: 'steps.cap.output' });
  assert.deepEqual(bounded.definition.nodes.filter(n => n.type === 'limit').map(n => [n.id, n.limit]), [['cap', 100]]);
  await assertParity(bounded);
  const items = Array.from({ length: 150 }, (_, index) => ({ id: index }));
  const sim = await simulateFlowDryRun(bounded.definition, { strictKernelExpr: true, triggerPayload: { items } });
  assert.equal(sim.ok, true, sim.error);
  assert.equal(sim.steps.filter(step => step.nodeId === 'body').length, 100);
  const sorted = importN8nWorkflow({
    name: 'Bounded Then Sorted',
    nodes: [webhookStart, splitItems, capItems(100), { name: 'Order', type: 'n8n-nodes-base.sort', parameters: {} }, { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 1 } }, noop('Body')],
    connections: { Start: main(['Items']), Items: main(['Cap']), Cap: main(['Order']), Order: main(['Loop']), Loop: main([], ['Body']), Body: main(['Loop']) },
  });
  assert.equal(sorted.ok, true, JSON.stringify(sorted.report.validation.findings));
  const uncapped = importN8nWorkflow(batchLoopWorkflow({ batchSize: 4 }));
  assert.equal(uncapped.ok, true, JSON.stringify(uncapped.report.validation.findings));
  assert.equal(uncapped.definition.nodes.some(n => n.type === 'limit'), false);
});

test('regular expressions in a manual agent schema are screened by a linear-time grammar before any RegExp is built', () => {
  const longEnum = 'a'.repeat(4096);
  for (const pattern of ['(a?){25}a{25}', '((a{1,3})+)+$', '(a|aa)+$', '(?=a)a', '(a)\\1', 'a*b*', 'a'.repeat(300), '[a-z]+x+', 'a{1,3}b{1,3}c{1,3}']) {
    const started = performance.now();
    const result = importN8nWorkflow(
      agentWorkflow(
        { text: 'Triage' },
        [shopifyOrderTool({ returnAll: true }), manualParser({ type: 'object', properties: { a: { type: 'string', pattern, enum: [longEnum] } }, required: ['a'] })],
        { 'Shopify Tool': ai('ai_tool', 'Agent'), Parser: ai('ai_outputParser', 'Agent') },
      ),
    );
    assert.ok(performance.now() - started < 250, pattern);
    assert.equal(result.ok, false, pattern);
    assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_AGENT_SCHEMA_PATTERN_UNSAFE' && f.severity === 'error'), pattern);
    assert.equal(result.definition.nodes.find(n => n.id === 'agent').type, 'noop', pattern);
  }
  const safe = importN8nWorkflow(
    agentWorkflow(
      { text: 'Triage' },
      [shopifyOrderTool({ returnAll: true }), manualParser({ type: 'object', properties: { sku: { type: 'string', pattern: '^[A-Z]{2,3}-\\d+$', enum: ['AB-12'] } }, required: ['sku'] })],
      { 'Shopify Tool': ai('ai_tool', 'Agent'), Parser: ai('ai_outputParser', 'Agent') },
    ),
  );
  assert.equal(safe.ok, true, JSON.stringify(safe.report.validation.findings));
  assert.equal(safe.definition.nodes.find(n => n.id === 'agent').type, 'agent');
});

test('a loop body is measured in UTF-8 bytes after helper nodes are attached', () => {
  const multibyte = '€'.repeat(200_000);
  assert.ok(multibyte.length < 512 * 1024);
  assert.ok(new TextEncoder().encode(multibyte).byteLength > 512 * 1024);
  const result = importN8nWorkflow(batchLoopWorkflow({ batchSize: 5 }, [{ name: 'Body', type: 'n8n-nodes-base.set', parameters: { assignments: { assignments: [{ name: 'x', value: multibyte }] } } }]));
  assert.equal(result.ok, false);
  assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_SPLIT_IN_BATCHES_BODY_TOO_LARGE' && f.severity === 'error'));
  assert.equal(result.definition.nodes.some(n => n.type === 'for_each'), false);
  assert.equal(result.definition.nodes.find(n => n.id === 'loop').type, 'noop');
  const ascii = importN8nWorkflow(batchLoopWorkflow({ batchSize: 5 }, [{ name: 'Body', type: 'n8n-nodes-base.set', parameters: { assignments: { assignments: [{ name: 'x', value: 'a'.repeat(200_000) }] } } }]));
  assert.equal(ascii.ok, true, JSON.stringify(ascii.report.validation.findings));
});

test('split in batches rejects dynamic or out-of-range batchSize and the reset option instead of defaulting', () => {
  for (const parameters of [
    { batchSize: '={{ $json.size }}' },
    { batchSize: 0 },
    { batchSize: 101 },
    { batchSize: 2.5 },
    { batchSize: '5' },
    { batchSize: 5, options: { reset: true } },
    { batchSize: 5, options: { reset: '={{ $json.reset }}' } },
  ]) {
    const result = importN8nWorkflow(batchLoopWorkflow(parameters));
    const label = JSON.stringify(parameters);
    assert.equal(result.ok, false, label);
    assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_SPLIT_IN_BATCHES_OPTIONS_UNSUPPORTED' && f.severity === 'error'), label);
    assert.equal(result.definition.nodes.some(n => n.type === 'for_each'), false, label);
    assert.equal(result.definition.nodes.find(n => n.id === 'loop').type, 'noop', label);
    assert.equal(result.definition.edges.some(e => e.from === 'loop'), false, label);
  }
  const omitted = importN8nWorkflow(batchLoopWorkflow({}));
  assert.equal(omitted.ok, true, JSON.stringify(omitted.report.validation.findings));
  assert.equal(omitted.definition.nodes.find(n => n.id === 'loop').batchSize, 10);
  const resetOff = importN8nWorkflow(batchLoopWorkflow({ batchSize: 7, options: { reset: false } }));
  assert.equal(resetOff.ok, true, JSON.stringify(resetOff.report.validation.findings));
  assert.equal(resetOff.definition.nodes.find(n => n.id === 'loop').batchSize, 7);
});

test('an absolute wait inside a loop is combined once with the elapsed time instead of multiplied by every iteration', async () => {
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
  const looped = importN8nWorkflow({
    name: 'Absolute In Loop',
    nodes: [webhookStart, splitItems, capItems(1000), { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 1 } }, { name: 'Pause', type: 'n8n-nodes-base.wait', parameters: { resume: 'specificTime', dateTime: tomorrow } }, postNode('Notify')],
    connections: { Start: main(['Items']), Items: main(['Cap']), Cap: main(['Loop']), Loop: main([], ['Pause']), Pause: main(['Notify']), Notify: main(['Loop']) },
  });
  assert.equal(looped.ok, true, JSON.stringify(looped.report.validation.findings));
  assert.equal(looped.definition.nodes.filter(n => n.type === 'http_request').length, 1);
  await assertParity(looped);
  const relative = importN8nWorkflow({
    name: 'Relative In Loop',
    nodes: [webhookStart, splitItems, capItems(1000), { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 1 } }, { name: 'Pause', type: 'n8n-nodes-base.wait', parameters: { resume: 'timeInterval', amount: 1, unit: 'days' } }, postNode('Notify')],
    connections: { Start: main(['Items']), Items: main(['Cap']), Cap: main(['Loop']), Loop: main([], ['Pause']), Pause: main(['Notify']), Notify: main(['Loop']) },
  });
  assert.equal(relative.definition.nodes.filter(n => n.type === 'http_request').length, 0);
});

test('wait units accept singular and plural forms and a duration beyond the worker maximum is rejected instead of clamped', async () => {
  const wait = parameters => importN8nWorkflow({
    name: 'Wait Units',
    nodes: [webhookStart, { name: 'Pause', type: 'n8n-nodes-base.wait', parameters: { resume: 'timeInterval', ...parameters } }, noop('Next')],
    connections: { Start: main(['Pause']), Pause: main(['Next']) },
  });
  const seconds = parameters => wait(parameters).definition.nodes.find(n => n.id === 'pause').durationSec;
  assert.equal(seconds({ amount: 2, unit: 'hour' }), 7200);
  assert.equal(seconds({ amount: 2, unit: 'hours' }), 7200);
  assert.equal(seconds({ amount: 3, unit: 'minute' }), 180);
  assert.equal(seconds({ amount: 1, unit: 'day' }), 86_400);
  assert.equal(seconds({ amount: 5, unit: 'second' }), 5);
  assert.equal(seconds({ amount: 1, unit: 'week' }), 604_800);
  assert.equal(seconds({ amount: 365, unit: 'days' }), 31_536_000);
  const tooLong = wait({ amount: 400, unit: 'days' });
  assert.equal(tooLong.ok, false);
  assert.ok(tooLong.report.validation.findings.some(f => f.rule === 'N8N_WAIT_DURATION_EXCEEDS_MAX' && f.severity === 'error'));
  assert.equal(tooLong.definition.nodes.find(n => n.id === 'pause').type, 'noop');
  assert.equal(tooLong.definition.edges.some(e => e.from === 'pause'), false);
  assert.equal(wait({ amount: 53, unit: 'weeks' }).ok, false);
  await assertParity(wait({ amount: 2, unit: 'hour' }));
});

test('a whole json read of a full-response http node is shaped as statusCode, headers and body without the worker trace', async () => {
  const result = importN8nWorkflow({
    name: 'Full Response Whole',
    nodes: [
      webhookStart,
      { name: 'Fetch', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'GET', url: 'https://api.example.com/doc', options: { response: { response: { fullResponse: true } } } } },
      { name: 'Reply', type: 'n8n-nodes-base.respondToWebhook', parameters: {} },
    ],
    connections: { Start: main(['Fetch']), Fetch: main(['Reply']) },
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const shape = result.definition.nodes.find(n => n.id === 'fetch_full');
  assert.equal(shape.type, 'transform');
  assert.deepEqual(shape.fields, {
    statusCode: { $expr: 'steps.fetch.output.status' },
    headers: { $expr: 'steps.fetch.output.headers' },
    body: { $expr: 'steps.fetch.output.body' },
  });
  assert.deepEqual(result.definition.nodes.find(n => n.id === 'reply').body, { $expr: 'steps.fetch_full.output' });
  await assertParity(result);
  const sim = await simulateFlowDryRun(result.definition, { strictKernelExpr: true, triggerPayload: {}, pinData: { fetch: { status: 201, headers: { etag: 'x' }, body: { id: 7 }, trace: { attempts: 1 } } } });
  assert.equal(sim.ok, true, sim.error);
  assert.deepEqual(sim.steps.find(step => step.nodeId === 'fetch_full').output, { statusCode: 201, headers: { etag: 'x' }, body: { id: 7 } });
});

test('static agent instructions are preserved in full up to the limit and rejected beyond it', () => {
  const build = text => importN8nWorkflow(
    agentWorkflow({ text: 'Triage', options: { systemMessage: text } }, [shopifyOrderTool({ returnAll: true })], { 'Shopify Tool': ai('ai_tool', 'Agent') }),
  );
  const within = 'Follow the escalation policy. '.repeat(50).trim();
  assert.ok(within.length > 1000);
  const ok = build(within);
  assert.equal(ok.ok, true, JSON.stringify(ok.report.validation.findings));
  assert.equal(ok.definition.nodes.find(n => n.id === 'agent').instructions, `${within}\n\nTriage`);
  const tooLong = build('p'.repeat(40_000));
  assert.equal(tooLong.ok, false);
  assert.ok(tooLong.report.validation.findings.some(f => f.rule === 'N8N_AGENT_INSTRUCTIONS_TOO_LONG' && f.severity === 'error'));
  assert.equal(tooLong.definition.nodes.find(n => n.id === 'agent').type, 'noop');
});

test('a named credential never attaches a secret header to a dynamic destination host', () => {
  const build = (url, credentials) => importN8nWorkflow({
    name: 'Dynamic Host Auth',
    nodes: [
      webhookStart,
      { name: 'Call', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url, authentication: 'genericCredentialType', genericAuthType: 'httpBearerAuth' }, ...(credentials ? { credentials } : {}) },
      noop('After'),
    ],
    connections: { Start: main(['Call']), Call: main(['After']) },
  });
  const named = { httpBearerAuth: { id: 'myApiCred', name: 'myApiCred' } };
  for (const url of ['https://{{ $json.host }}/hook', '=https://{{ $json.host }}/hook', '={{ $json.target }}', '=https://api.example.com:{{ $json.port }}/hook', '=https://api.example.com@{{ $json.host }}/hook']) {
    for (const credentials of [named, undefined]) {
      const result = build(url, credentials);
      assert.equal(result.ok, false, url);
      assert.equal(result.report.validation.ok, false, url);
      assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_HTTP_DYNAMIC_HOST_SECRET_FORBIDDEN' && f.severity === 'error'), url);
      assert.equal(result.definition.nodes.filter(n => n.type === 'http_request').length, 0, url);
      assert.equal(JSON.stringify(result.definition).includes('$secretRef'), false, url);
      assert.equal(result.definition.nodes.find(n => n.id === 'call').type, 'noop', url);
      assert.equal(result.definition.edges.some(e => e.from === 'call'), false, url);
    }
  }
  const fixed = build('https://api.example.com/hook', named);
  assert.equal(fixed.ok, true, JSON.stringify(fixed.report.validation.findings));
  assert.match(fixed.definition.nodes.find(n => n.id === 'call').headers.Authorization.$secretRef, /^connect:default\/http_bearer_myApiCred_[0-9a-f]{8}$/);
  const anonymous = importN8nWorkflow({
    name: 'Dynamic Host Without Auth',
    nodes: [webhookStart, { name: 'Call', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'GET', url: '={{ $json.target }}' } }],
    connections: { Start: main(['Call']) },
  });
  assert.equal(anonymous.report.validation.findings.some(f => f.rule === 'N8N_HTTP_DYNAMIC_HOST_SECRET_FORBIDDEN'), false);
});

test('nested split in batches loops reject http writes and a direct outer item feed', async () => {
  const nested = body => importN8nWorkflow({
    name: 'Nested Write',
    nodes: [
      webhookStart,
      splitItems,
      { name: 'Outer', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } },
      { name: 'Lines', type: 'n8n-nodes-base.splitOut', parameters: { fieldToSplitOut: 'lines' } },
      { name: 'Inner', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } },
      body,
      noop('Finish'),
    ],
    connections: { Start: main(['Items']), Items: main(['Outer']), Outer: main(['Finish'], ['Lines']), Lines: main(['Inner']), Inner: main(['Outer'], ['Notify']), Notify: main(['Inner']) },
  });
  const write = nested(postNode('Notify'));
  assert.equal(write.ok, false);
  assert.equal(write.report.validation.ok, false);
  assert.ok(write.report.validation.findings.some(f => f.rule === 'N8N_NESTED_LOOP_WRITE_UNSUPPORTED' && f.severity === 'error'), JSON.stringify(write.report.validation.findings));
  assert.equal(write.definition.nodes.filter(n => n.type === 'http_request').length, 0);
  assert.equal(JSON.stringify(write.definition).includes('idempotencyKey'), false);
  assert.equal(write.definition.nodes.find(n => n.id === 'notify').type, 'noop');
  assert.equal(write.definition.edges.some(e => e.from === 'notify'), false);
  const read = nested({ name: 'Notify', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'GET', url: 'https://hooks.partner.test/status' } });
  assert.equal(read.report.validation.findings.some(f => f.rule === 'N8N_NESTED_LOOP_WRITE_UNSUPPORTED'), false);
  assert.equal(read.ok, true, JSON.stringify(read.report.validation.findings));
  await assertParity(read);
  const single = importN8nWorkflow({
    name: 'Single Loop Write',
    nodes: [webhookStart, splitItems, { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } }, postNode('Notify')],
    connections: { Start: main(['Items']), Items: main(['Loop']), Loop: main([], ['Notify']), Notify: main(['Loop']) },
  });
  assert.equal(single.ok, true, JSON.stringify(single.report.validation.findings));
  assert.match(single.definition.nodes.find(n => n.id === 'notify').idempotencyKey.$expr, /loop\.index\)$/);
  const direct = importN8nWorkflow({
    name: 'Direct Outer Item Feed',
    nodes: [
      webhookStart,
      splitItems,
      { name: 'Outer', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } },
      { name: 'Inner', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, parameters: { batchSize: 4 } },
      noop('Notify'),
      noop('Finish'),
    ],
    connections: { Start: main(['Items']), Items: main(['Outer']), Outer: main(['Finish'], ['Inner']), Inner: main(['Outer'], ['Notify']), Notify: main(['Inner']) },
  });
  assert.equal(direct.ok, false);
  const finding = direct.report.validation.findings.find(f => f.rule === 'N8N_SPLIT_IN_BATCHES_SOURCE_NOT_ARRAY');
  assert.equal(finding?.path, '$.nodes.inner.items');
  assert.match(finding.message, /single loop\.item of its enclosing loop "outer"/);
  assert.equal(direct.definition.nodes.find(n => n.id === 'inner')?.type ?? 'noop', 'noop');
  assert.equal(direct.definition.nodes.some(n => n.type === 'for_each' && JSON.stringify(n.items).includes('loop.item')), false);
});

test('a raw credential in static agent instructions fails closed instead of swapping in a generic prompt', () => {
  const secret = ['sk', 'live', '123456789012345678901234'].join('_');
  const build = parameters => importN8nWorkflow({
    name: 'Agent Secret',
    nodes: [
      { name: 'Chat', type: '@n8n/n8n-nodes-langchain.chatTrigger', parameters: {} },
      { name: 'Agent', type: '@n8n/n8n-nodes-langchain.agent', parameters },
      noop('After'),
    ],
    connections: { Chat: main(['Agent']), Agent: main(['After']) },
  });
  for (const parameters of [
    { promptType: 'define', text: `Use key ${secret} to call billing` },
    { promptType: 'auto', options: { systemMessage: `Authenticate with ${secret}` } },
    { promptType: 'define', text: `Use key ${secret}`, options: { systemMessage: '={{ $json.instructions }}' } },
  ]) {
    const result = build(parameters);
    const clean = build({ promptType: 'auto' });
    assert.equal(result.ok, false, JSON.stringify(parameters));
    assert.equal(result.report.validation.ok, false);
    assert.ok(result.report.validation.findings.some(f => f.rule === 'N8N_AGENT_SECRET_IN_INSTRUCTIONS' && f.severity === 'error'), JSON.stringify(result.report.validation.findings));
    assert.equal(result.report.strippedCredentials, clean.report.strippedCredentials + 1);
    assert.equal(result.definition.nodes.find(n => n.id === 'agent').type, 'noop');
    assert.equal(result.definition.nodes.some(n => n.type === 'agent'), false);
    assert.equal(result.definition.edges.some(e => e.from === 'agent'), false);
    const serialized = JSON.stringify(result.definition);
    assert.equal(serialized.includes(secret), false);
    assert.equal(serialized.includes('Analyze the incoming payload'), false);
  }
});

test('the multi-plan wait outcome gate follows the worker hold_until output on matched and timed out runs', async () => {
  const result = importN8nWorkflow({
    name: 'Gate Outcome',
    nodes: [
      webhookStart,
      { name: 'Pause', type: 'n8n-nodes-base.wait', parameters: limitedHold },
      { name: 'Send', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'POST', url: 'https://api.example.com/notify', sendBody: true, specifyBody: 'json', jsonBody: '={{ $json }}' } },
      { name: 'Check', type: 'n8n-nodes-base.if', typeVersion: 2, parameters: { conditions: { conditions: [{ leftValue: '={{ $json.answer }}', rightValue: 'yes', operator: { type: 'string', operation: 'equals' } }] } } },
      noop('Yes'),
      noop('No'),
    ],
    connections: { Start: main(['Pause']), Pause: main(['Send', 'Check'], ['Send', 'Check']), Check: main(['Yes'], ['No']) },
  });
  assert.equal(result.ok, true, JSON.stringify(result.report.validation.findings));
  const gate = result.definition.nodes.find(n => n.id === 'pause_resolve_gate');
  assert.deepEqual(gate.condition, { op: 'eq', path: 'steps.pause.output.matched', value: true });
  assert.deepEqual(
    result.definition.edges.filter(e => e.from === 'pause_resolve_gate').map(e => [e.port, e.to]).sort(),
    [['false', 'pause_timeout_payload_2'], ['true', 'pause_matched_payload_2']],
  );
  await assertParity(result);
  const ran = (sim, id) => sim.steps.some(step => step.nodeId === id);
  const matched = await simulateFlowDryRun(result.definition, {
    strictKernelExpr: true,
    triggerPayload: { answer: 'no' },
    pinData: { pause: { matched: true, eventName: 'n8n.wait.resume', correlationKey: 'k1', payload: { answer: 'yes' } }, pause_resolved: { answer: 'yes' } },
  });
  assert.equal(matched.ok, true, matched.error);
  assert.equal(ran(matched, 'pause_matched_payload'), true);
  assert.equal(ran(matched, 'pause_timeout_payload'), false);
  assert.equal(ran(matched, 'pause_matched_payload_2'), true);
  assert.equal(ran(matched, 'pause_timeout_payload_2'), false);
  assert.deepEqual(matched.steps.find(step => step.nodeId === 'pause_resolved_2').output, { matched: true, f0: 'yes' });
  assert.equal(ran(matched, 'yes'), true);
  assert.equal(ran(matched, 'no'), false);
  const timedOut = await simulateFlowDryRun(result.definition, {
    strictKernelExpr: true,
    triggerPayload: { answer: 'no' },
    pinData: { pause: { matched: false, timedOut: true, eventName: 'n8n.wait.resume' }, pause_resolved: { answer: 'no' } },
  });
  assert.equal(timedOut.ok, true, timedOut.error);
  assert.equal(ran(timedOut, 'pause_matched_payload'), false);
  assert.equal(ran(timedOut, 'pause_timeout_payload'), true);
  assert.equal(ran(timedOut, 'pause_matched_payload_2'), false);
  assert.equal(ran(timedOut, 'pause_timeout_payload_2'), true);
  assert.deepEqual(timedOut.steps.find(step => step.nodeId === 'pause_resolved_2').output, { matched: false, f0: 'no' });
  assert.equal(ran(timedOut, 'no'), true);
  assert.equal(ran(timedOut, 'yes'), false);
});

test('unsupported nodes named like Object.prototype members never crash the importer', () => {
  for (const type of ['n8n-nodes-base.constructor', 'n8n-nodes-base.toString', 'n8n-nodes-base.__proto__', 'n8n-nodes-base.hasOwnProperty']) {
    const result = importN8nWorkflow({
      name: 'Proto',
      nodes: [manual, { name: 'Odd', type, parameters: {} }],
      connections: { Start: main(['Odd']) },
    });
    assert.equal(result.definition.nodes.find(n => n.id === 'odd').type, 'noop', type);
    assert.ok(warningCodes(result).includes('N8N_UNSUPPORTED_NODE'), type);
  }
});

test('severed http and wait nodes never receive helper transforms or hold edges after pruning', () => {
  const severedHttp = importN8nWorkflow({
    name: 'Severed Http',
    nodes: [
      manual,
      { name: 'Call', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'GET', url: 'https://api.example.com/x', authentication: 'genericCredentialType', genericAuthType: 'httpQueryAuth' } },
      { name: 'Next', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'POST', url: 'https://api.example.com/y', sendBody: true, specifyBody: 'json', jsonBody: '={{ {"id": $node["Call"].json.id} }}' } },
    ],
    connections: { Start: main(['Call']), Call: main(['Next']) },
  });
  assert.equal(severedHttp.ok, false);
  assert.deepEqual(severedHttp.definition.nodes.map(n => [n.id, n.type]), [['call', 'noop']]);
  assert.equal(severedHttp.definition.edges.some(e => e.from === 'call'), false);
  const severedWait = importN8nWorkflow(waitWorkflow({ resume: 'webhook' }));
  assert.equal(severedWait.ok, false);
  assert.equal(severedWait.definition.nodes.find(n => n.id === 'pause').type, 'noop');
  assert.equal(severedWait.definition.edges.some(e => e.from === 'pause' && (e.port === 'matched' || e.port === 'timeout')), false);
});

test('the payload digest ignores receivedAt and headers so identical redeliveries deduplicate', () => {
  const imported = importN8nWorkflow({
    name: 'Digest',
    nodes: [
      { name: 'Hook', type: 'n8n-nodes-base.webhook', parameters: { httpMethod: 'POST', path: 'p' } },
      { name: 'Post', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'POST', url: 'https://api.example.com/y', sendBody: true, specifyBody: 'json', jsonBody: '={{ $json.body }}' } },
    ],
    connections: { Hook: main(['Post']) },
  });
  const digestNode = imported.definition.nodes.find(n => n.type === 'code' && n.code.includes('headerNames'));
  assert.ok(digestNode);
  assert.ok(digestNode.limits.maxFuel <= 5_000_000);
  assert.ok(digestNode.limits.maxInputBytes <= 1_048_576);
  const run = new Function(`${digestNode.code.replace('export default function run', 'function run')}\nreturn run;`)();
  const first = run({ receivedAt: '2030-01-01T00:00:00Z', headers: { 'x-trace': 'a' }, payload: { order: 7, items: [1, 2] } });
  const second = run({ receivedAt: '2030-01-01T00:05:00Z', headers: { 'x-trace': 'b' }, payload: { items: [1, 2], order: 7 } });
  const other = run({ receivedAt: '2030-01-01T00:00:00Z', headers: { 'x-trace': 'a' }, payload: { order: 8, items: [1, 2] } });
  assert.equal(first.digest, second.digest);
  assert.notEqual(first.digest, other.digest);
  assert.match(first.digest, /^[0-9a-f]{32}$/);
  const flat = run({ receivedAt: 'x', headers: { a: 1 }, order: 7 });
  assert.equal(flat.digest, run({ receivedAt: 'y', headers: { b: 2 }, order: 7 }).digest);
  assert.equal(run({ headers: { 'X-GitHub-Delivery': 'abc' }, payload: {} }).digest, 'abc');
});

test('secret auth never targets cleartext http urls and explicit authorization headers are not duplicated', () => {
  const insecure = importN8nWorkflow(httpWorkflow({ url: 'http://api.example.com/v1/items', authentication: 'genericCredentialType', genericAuthType: 'httpBearerAuth' }));
  assert.equal(insecure.ok, false);
  assert.ok(warningCodes(insecure).includes('N8N_HTTP_INSECURE_SECRET_URL'));
  assert.equal(insecure.definition.nodes.find(n => n.id === 'call').type, 'noop');
  assert.equal(JSON.stringify(insecure.definition).includes('$secretRef'), false);
  const withHeader = importN8nWorkflow(
    httpWorkflow({
      authentication: 'genericCredentialType',
      genericAuthType: 'httpBearerAuth',
      sendHeaders: true,
      headerParameters: { parameters: [{ name: 'authorization', value: 'Bearer abc' }, { name: 'X-Trace', value: 'one' }] },
    }),
  );
  const keys = Object.keys(withHeader.definition.nodes.find(n => n.id === 'call').headers ?? {});
  assert.equal(keys.filter(k => k.toLowerCase() === 'authorization').length, 1);
  assert.equal(JSON.stringify(withHeader.definition).includes('Bearer abc'), false);
});

test('options.now makes wait-until idempotency window checks deterministic', () => {
  const workflow = {
    name: 'Window',
    nodes: [
      { name: 'Hook', type: 'n8n-nodes-base.webhook', parameters: { httpMethod: 'POST', path: 'p' } },
      { name: 'Pause', type: 'n8n-nodes-base.wait', parameters: { resume: 'specificTime', dateTime: '2031-01-01T00:00:00Z' } },
      { name: 'Post', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'POST', url: 'https://api.example.com/y', sendBody: true, specifyBody: 'json', jsonBody: '={{ $json.body }}' } },
    ],
    connections: { Hook: main(['Pause']), Pause: main(['Post']) },
  };
  const near = importN8nWorkflow(workflow, { now: Date.parse('2030-12-31T00:00:00Z') });
  assert.equal(near.ok, true, JSON.stringify(near.report.validation.findings));
  const far = importN8nWorkflow(workflow, { now: Date.parse('2020-01-01T00:00:00Z') });
  assert.equal(far.ok, false);
  assert.ok(warningCodes(far).includes('N8N_WAIT_EXCEEDS_IDEMPOTENCY_WINDOW'));
});

test('provider webhook triggers with an HTTP write do not emit a payload digest node', () => {
  const result = importN8nWorkflow({
    name: 'Provider Write',
    nodes: [{ name: 'Start', type: 'n8n-nodes-base.stripeTrigger', parameters: {} }, postNode('Notify')],
    connections: { Start: main(['Notify']) },
  });
  assert.equal(result.definition.nodes.some(n => n.id === 'idempotency_digest'), false);
  const write = result.definition.nodes.find(n => n.title === 'Notify');
  assert.equal(write.type, 'http_request');
  assert.equal(String(write.idempotencyKey.$expr).includes('idempotency_digest'), false);
  assert.ok(result.definition.edges.some(e => e.from === 'start' && e.to === write.id));
});

test('the payload digest only gates the branch that reaches an HTTP write', () => {
  const result = importN8nWorkflow({
    name: 'Split Branches',
    nodes: [
      webhookStart,
      { name: 'Read', type: 'n8n-nodes-base.httpRequest', typeVersion: 4, parameters: { method: 'GET', url: 'https://api.partner.test/read' } },
      postNode('Write'),
    ],
    connections: { Start: main(['Read', 'Write']) },
  });
  const edges = result.definition.edges;
  const read = result.definition.nodes.find(n => n.title === 'Read');
  const write = result.definition.nodes.find(n => n.title === 'Write');
  assert.ok(edges.some(e => e.from === 'start' && e.to === read.id));
  assert.equal(edges.some(e => e.from === 'idempotency_digest' && e.to === read.id), false);
  assert.ok(edges.some(e => e.from === 'start' && e.to === 'idempotency_digest'));
  assert.ok(edges.some(e => e.from === 'idempotency_digest' && e.to === write.id));
  assert.equal(edges.some(e => e.from === 'start' && e.to === write.id), false);
});

const mappingFor = (result, credentialType) => result.credentialMappings.find(m => m.credentialType === credentialType);
const bearer = { authentication: 'genericCredentialType', genericAuthType: 'httpBearerAuth' };
const saasWorkflow = (type, credentials, extra = {}) => ({
  name: 'Checklist',
  nodes: [manual, { id: 'node-1', name: 'Step', type, parameters: {}, credentials, ...extra }],
  connections: { Start: main(['Step']) },
});

test('credential checklist describes a bound HTTP credential with the reference the flow holds', async () => {
  const workflow = httpWorkflow(bearer, { httpBearerAuth: { id: '9', name: 'Prod token' } });
  workflow.nodes[1].id = 'abc-123';
  const result = importN8nWorkflow(workflow, { connectProfileSlug: 'acme' });
  const reference = result.definition.nodes.find(n => n.id === 'call').headers.Authorization.$secretRef;
  assert.deepEqual(result.credentialMappings, [
    {
      id: 'call:httpBearerAuth',
      n8nNodeId: 'abc-123',
      n8nNodeName: 'Call',
      n8nNodeType: 'n8n-nodes-base.httpRequest',
      credentialType: 'httpBearerAuth',
      credentialName: 'Prod token',
      suggestedConnectProfile: 'acme',
      suggestedCredentialRef: reference,
      targetFlowNodeId: 'call',
      required: true,
      resolved: true,
    },
  ]);
  await assertParity(result);
  assert.deepEqual(importN8nWorkflow(httpWorkflow({})).credentialMappings, []);
});

test('well-known n8n credential types suggest a Connect profile and key', () => {
  for (const [type, profile, key] of [
    ['shopifyAccessTokenApi', 'shopify', 'access_token'],
    ['stripeApi', 'stripe', 'api_key'],
    ['slackApi', 'slack', 'bot_token'],
    ['slackOAuth2Api', 'slack', 'access_token'],
    ['githubApi', 'github', 'access_token'],
    ['linearApi', 'linear', 'api_key'],
    ['hubspotAppToken', 'hubspot', 'access_token'],
    ['klaviyoApi', 'klaviyo', 'api_key'],
    ['gorgiasApi', 'gorgias', 'api_key'],
    ['zendeskApi', 'zendesk', 'api_token'],
    ['postmarkApi', 'postmark', 'server_token'],
    ['resendApi', 'resend', 'api_key'],
    ['googleSheetsOAuth2Api', 'google-sheets', 'access_token'],
    ['postgres', 'postgres', 'connection_url'],
    ['openAiApi', 'openai', 'api_key'],
    ['anthropicApi', 'anthropic', 'api_key'],
    ['acmeWidgetsOAuth2Api', 'acme-widgets', 'access_token'],
    ['x', 'default', 'api_key'],
    ['httpHeaderAuth', 'default', 'http_header'],
    ['httpBasicAuth', 'default', 'http_basic'],
  ]) {
    const result = importN8nWorkflow(saasWorkflow('n8n-nodes-base.slack', { [type]: { id: '7', name: 'Main' } }));
    const mapping = mappingFor(result, type);
    assert.equal(mapping.suggestedConnectProfile, profile, type);
    assert.match(mapping.suggestedCredentialRef, new RegExp(`^connect:${profile}/${key}_7_[0-9a-f]{8}$`), type);
    assert.equal(isValidSecretRef(mapping.suggestedCredentialRef), true, type);
    assert.deepEqual([mapping.targetFlowNodeId, mapping.required, mapping.resolved], ['step', true, false], type);
  }
});

test('credentials that differ never share a suggested reference and shared ones do', () => {
  const slack = (name, id) => ({ name, type: 'n8n-nodes-base.slack', parameters: {}, credentials: { slackApi: { id, name: id } } });
  const result = importN8nWorkflow({ name: 'Two', nodes: [manual, slack('A', '1'), slack('B', '2'), slack('C', '1')], connections: { Start: main(['A']), A: main(['B']), B: main(['C']) } });
  const [a, b, c] = result.credentialMappings.map(m => m.suggestedCredentialRef);
  assert.notEqual(a, b);
  assert.equal(a, c);
  assert.equal(new Set(result.credentialMappings.map(m => m.id)).size, 3);
});

test('an unselected credential on an HTTP node is listed but not required', () => {
  const result = importN8nWorkflow(httpWorkflow(bearer, { httpBasicAuth: { id: '1', name: 'Old' }, httpBearerAuth: { id: '2', name: 'New' } }));
  assert.deepEqual(result.credentialMappings.map(m => [m.credentialType, m.required, m.resolved]), [['httpBasicAuth', false, false], ['httpBearerAuth', true, true]]);
});

test('HTTP authentication without a named credential still appears once', () => {
  const result = importN8nWorkflow(httpWorkflow(bearer));
  assert.deepEqual(result.credentialMappings.map(m => [m.id, m.credentialName, m.resolved]), [['call:httpBearerAuth', 'httpBearerAuth', true]]);
  const refused = importN8nWorkflow(httpWorkflow({ authentication: 'predefinedCredentialType', nodeCredentialType: 'stripeApi' }));
  assert.equal(refused.ok, false);
  assert.deepEqual(refused.credentialMappings.map(m => [m.suggestedConnectProfile, m.required, m.resolved]), [['stripe', true, false]]);
});

test('credentials typed into HTTP headers, query and URL are listed by name without their values', () => {
  const token = ['sk', 'live', 'abcdefghijklmnop1234'].join('_');
  const result = importN8nWorkflow(
    httpWorkflow({
      url: `https://api.example.com/v1?access_token=${token}`,
      sendHeaders: true,
      headerParameters: { parameters: [{ name: 'Authorization', value: `Bearer ${token}` }, { name: 'X-API-Key', value: token }, { name: 'Accept', value: 'application/json' }] },
      sendQuery: true,
      queryParameters: { parameters: [{ name: 'api_key', value: token }, { name: 'page', value: '1' }] },
    }),
  );
  assert.deepEqual(result.credentialMappings.map(m => [m.id, m.credentialType, m.credentialName, m.resolved]), [
    ['call:httpBearerAuth', 'httpBearerAuth', 'Authorization', false],
    ['call:httpHeaderAuth', 'httpHeaderAuth', 'X-API-Key', false],
    ['call:httpQueryAuth', 'httpQueryAuth', 'api_key', false],
    ['call:httpQueryAuth:2', 'httpQueryAuth', 'access_token', false],
  ]);
  assert.equal(new Set(result.credentialMappings.map(m => m.suggestedCredentialRef)).size, 4);
  assert.equal(JSON.stringify(result.credentialMappings).includes(token), false);
});

test('a credential whose name is itself a secret is redacted', () => {
  const token = ['sk', 'live', 'abcdefghijklmnop1234'].join('_');
  const [mapping] = importN8nWorkflow(saasWorkflow('n8n-nodes-base.stripe', { stripeApi: { name: token } })).credentialMappings;
  assert.equal(mapping.credentialName, '[redacted]');
  assert.doesNotMatch(JSON.stringify(mapping), /abcdefgh/);
});

test('a raw token in a credential id or name never reaches the suggested reference', async () => {
  const tokens = ['abcdefghijklmnop1234', 'ZYXWVUTSRQPONMLK9876'].map(tail => ['shpat', tail].join('_'));
  const shapes = [
    token => ({ id: token, name: 'Shop' }),
    token => ({ id: '7', name: token }),
    token => ({ name: token }),
    token => ({ id: ` ${token} `, name: token }),
    token => token,
  ];
  const refs = new Set();
  for (const shape of shapes) {
    for (const token of tokens) {
      const result = importN8nWorkflow(saasWorkflow('n8n-nodes-base.shopify', { shopifyApi: shape(token) }));
      const [mapping] = result.credentialMappings;
      assert.match(mapping.suggestedCredentialRef, /^connect:shopify\/access_token_cred_0$/);
      assert.equal(isValidSecretRef(mapping.suggestedCredentialRef), true);
      const text = JSON.stringify(result).toLowerCase();
      for (let index = 0; index + 6 <= token.length; index += 1) {
        assert.equal(text.includes(token.slice(index, index + 6).toLowerCase()), false, token.slice(index, index + 6));
      }
      refs.add(mapping.suggestedCredentialRef);
    }
  }
  assert.equal(refs.size, 1);

  const bound = tokens.map(token => importN8nWorkflow(httpWorkflow(bearer, { httpBearerAuth: { id: token, name: 'Prod' } })));
  for (const [index, result] of bound.entries()) {
    const reference = result.definition.nodes.find(n => n.id === 'call').headers.Authorization.$secretRef;
    assert.match(reference, /^connect:default\/http_bearer_node_[0-9a-f]{16}$/);
    assert.equal(result.credentialMappings[0].suggestedCredentialRef, reference);
    assert.equal(JSON.stringify(result).includes(tokens[index].slice(6, 14)), false);
    await assertParity(result);
  }
  assert.deepEqual(bound[0].definition, bound[1].definition);
});

test('secret credentials on different nodes and types get different references', () => {
  const token = ['shpat', 'abcdefghijklmnop1234'].join('_');
  const step = name => ({ name, type: 'n8n-nodes-base.slack', parameters: {}, credentials: { slackApi: { id: token }, slackOAuth2Api: { id: token } } });
  const result = importN8nWorkflow({ name: 'Two', nodes: [manual, step('A'), step('B')], connections: { Start: main(['A']), A: main(['B']) } });
  assert.deepEqual(result.credentialMappings.map(m => m.suggestedCredentialRef.split('_cred_')[1]), ['0', '1', '2', '3']);
});

test('agent sub-node, trigger, disabled and unreachable credentials point at the right step', () => {
  const agent = importN8nWorkflow(
    agentWorkflow({ text: 'Hi' }, [{ name: 'Model', type: '@n8n/n8n-nodes-langchain.lmChatOpenAi', parameters: {}, credentials: { openAiApi: { id: '3', name: 'OpenAI' } } }], { Model: ai('ai_languageModel', 'Agent') }),
  );
  const model = mappingFor(agent, 'openAiApi');
  assert.equal(model.targetFlowNodeId, 'agent');
  assert.equal(model.n8nNodeName, 'Model');

  const mixed = importN8nWorkflow({
    name: 'Mixed',
    nodes: [
      { name: 'Orders', type: 'n8n-nodes-base.shopifyTrigger', parameters: { topic: 'orders/create' }, credentials: { shopifyApi: { id: '1', name: 'Shop' } } },
      { name: 'Off', type: 'n8n-nodes-base.slack', parameters: {}, disabled: true, credentials: { slackApi: { id: '2', name: 'Slack' } } },
      { name: 'Loose', type: 'n8n-nodes-base.stripe', parameters: {}, credentials: { stripeApi: { id: '3', name: 'Stripe' } } },
    ],
    connections: { Orders: main(['Off']) },
  });
  assert.deepEqual(mixed.credentialMappings.map(m => [m.credentialType, m.targetFlowNodeId, m.required]), [
    ['shopifyApi', mixed.definition.trigger.id, true],
    ['slackApi', 'off', false],
    ['stripeApi', '', false],
  ]);
});

test('accepting every suggestion yields a valid flow and leaves the input untouched', async () => {
  const workflow = httpWorkflow(bearer, { httpBearerAuth: { id: '9', name: 'Prod token' } });
  workflow.nodes.push(
    { name: 'Chat', type: 'n8n-nodes-base.slack', parameters: {}, credentials: { slackApi: { id: '2', name: 'Slack' } } },
    { name: 'Loose', type: 'n8n-nodes-base.stripe', parameters: {}, credentials: { stripeApi: { id: '3', name: 'Stripe' } } },
  );
  workflow.connections.Call = main(['Chat']);
  const result = importN8nWorkflow(workflow);
  const before = structuredClone(result.definition);
  const accepted = applyN8nCredentialMappings(result.definition, result.credentialMappings.map(m => ({ ...m, connectProfile: m.suggestedConnectProfile })));
  assert.deepEqual(result.definition, before);
  assert.deepEqual(accepted.nodes, before.nodes);
  assert.deepEqual(accepted.tenant, before.tenant);
  const slack = mappingFor(result, 'slackApi');
  assert.deepEqual(accepted.ui.credentialMappings, { [slack.id]: { nodeId: 'chat', connectProfile: 'slack', credentialRef: slack.suggestedCredentialRef } });
  assert.deepEqual(accepted.ui.positions, before.ui?.positions);
  await assertParity({ definition: accepted });
});

test('choosing another Connect profile moves the reference and the flow profile together', async () => {
  const result = importN8nWorkflow(httpWorkflow(bearer, { httpBearerAuth: { id: '9', name: 'Prod token' } }));
  const [mapping] = result.credentialMappings;
  const moved = applyN8nCredentialMappings(result.definition, [{ ...mapping, connectProfile: 'store-primary', credentialKey: 'partner.api_token' }]);
  assert.deepEqual(moved.nodes.find(n => n.id === 'call').headers.Authorization, { $secretRef: 'connect:store-primary/partner.api_token', prefix: 'Bearer ' });
  assert.equal(moved.tenant.connectProfileSlug, 'store-primary');
  await assertParity({ definition: moved });
});

test('credential overrides that cannot produce a valid flow are refused', () => {
  const second = { name: 'Call Two', type: 'n8n-nodes-base.httpRequest', parameters: { method: 'GET', url: 'https://api.partner.test/', ...bearer }, credentials: { httpBearerAuth: { id: '8', name: 'Other' } } };
  const workflow = httpWorkflow(bearer, { httpBearerAuth: { id: '9', name: 'Prod token' } });
  workflow.nodes.push(second);
  workflow.connections.Call = main(['Call Two']);
  const result = importN8nWorkflow(workflow);
  const [first] = result.credentialMappings;
  const apply = override => () => applyN8nCredentialMappings(result.definition, [{ ...first, connectProfile: 'acme', ...override }]);
  assert.throws(apply({}), /one Connect profile.*acme, default/);
  assert.throws(apply({ connectProfile: 'Not Valid' }), /valid Connect profile/);
  assert.throws(apply({ credentialKey: '../escape' }), /valid Connect profile and credential key/);
  assert.throws(apply({ credentialKey: ['sk', 'live', 'abcdefghijklmnop1234'].join('_') }), /valid Connect profile and credential key/);
  assert.throws(apply({ targetFlowNodeId: 'missing' }), /not in this flow/);
  assert.throws(apply({ targetFlowNodeId: 'start' }), /does not match a secret reference/);
  const both = applyN8nCredentialMappings(result.definition, result.credentialMappings.map(m => ({ ...m, connectProfile: 'acme' })));
  assert.equal(both.tenant.connectProfileSlug, 'acme');
});

test('a secret in a node name, node id or credential type never reaches the credential mappings', async () => {
  const tail = ['abcdefghijkl', 'mnop1234'].join('');
  const token = ['shpat', tail].join('_');
  const spaced = ['shpat', tail].join(' ');
  const dashed = ['shpat', tail].join('-');
  const assertClean = (value, label) => {
    const text = JSON.stringify(value).toLowerCase();
    for (let index = 0; index + 4 <= tail.length; index += 1) assert.equal(text.includes(tail.slice(index, index + 4)), false, label);
    assert.equal(text.includes('shpat'), false, label);
  };
  const credentials = { slackApi: { id: '7', name: 'Main' } };
  for (const name of [token, spaced, dashed, `Post ${token}`]) {
    const result = importN8nWorkflow({
      name: 'Named',
      nodes: [manual, { name, type: 'n8n-nodes-base.slack', parameters: {}, credentials }],
      connections: { Start: main([name]) },
    });
    const [mapping] = result.credentialMappings;
    assertClean(result.credentialMappings, name);
    assert.equal(mapping.n8nNodeName, '[redacted]');
    assert.equal(mapping.targetFlowNodeId, 'node_1');
    assert.match(mapping.suggestedCredentialRef, /^connect:slack\/bot_token_cred_0$/);
    assert.ok(result.definition.nodes.some(node => node.id === mapping.targetFlowNodeId));
    applyN8nCredentialMappings(result.definition, [{ ...mapping, connectProfile: mapping.suggestedConnectProfile }]);

    const http = httpWorkflow(bearer, { httpBearerAuth: { id: '9', name: 'Prod' } });
    http.nodes[1].name = name;
    http.connections = { Start: main([name]) };
    const bound = importN8nWorkflow(http);
    assertClean(bound.credentialMappings, name);
    const headers = bound.definition.nodes.find(node => node.id === 'node_1').headers;
    assert.equal(bound.credentialMappings[0].suggestedCredentialRef, headers.Authorization.$secretRef);
  }

  const oauthType = `${token}OAuth2Api`;
  const byId = importN8nWorkflow(saasWorkflow('n8n-nodes-base.slack', credentials, { id: token }));
  const byType = importN8nWorkflow(saasWorkflow('n8n-nodes-base.slack', { [token]: { id: '7', name: 'Main' } }));
  const byOauthType = importN8nWorkflow(httpWorkflow({ authentication: 'predefinedCredentialType', nodeCredentialType: oauthType }));
  for (const result of [byId, byType, byOauthType]) {
    assert.equal(result.credentialMappings.length, 1);
    assert.equal(result.credentialMappings[0].n8nNodeName, '[redacted]');
    assertClean(result.credentialMappings, 'field');
  }

  const owner = agentWorkflow({ text: 'Hi' }, [{ name: 'Model', type: '@n8n/n8n-nodes-langchain.lmChatOpenAi', parameters: {}, credentials: { openAiApi: { id: '3', name: 'OpenAI' } } }], { Model: ai('ai_languageModel', 'Agent') });
  const renamed = JSON.parse(JSON.stringify(owner).replaceAll('"Agent"', JSON.stringify(token)));
  assertClean(importN8nWorkflow(renamed).credentialMappings, 'owner');
});

test('a prefixed, hyphenated or suffixed token in any credential input leaks into no mapping field', async () => {
  const tail = ['abcdefghijkl', 'mnop1234'].join('');
  const underscored = ['shpat', tail].join('_');
  const dashed = ['shpat', tail].join('-');
  const live = ['sk', 'live', tail];
  const secrets = [
    ['my', underscored].join('_'),
    ['Post', dashed].join(' '),
    ['my', dashed].join('-'),
    [underscored, 'prod'].join('_'),
    [dashed, 'prod'].join('-'),
    ['team/eu.west', underscored, 'v2'].join(':'),
    ['my', ...live].join('_'),
    ['Post', live.join('-'), 'prod'].join(' '),
  ];
  const build = (type, parameters, { name = 'Step', id = 'node-1', credentialType, credentialName = 'Main', credentialId = '7' }) =>
    importN8nWorkflow({
      name: 'Named',
      nodes: [manual, { id, name, type, parameters, credentials: { [credentialType]: { id: credentialId, name: credentialName } } }],
      connections: { Start: main([name]) },
    });
  const slack = overrides => build('n8n-nodes-base.slack', {}, { credentialType: 'slackApi', ...overrides });
  const http = overrides =>
    build('n8n-nodes-base.httpRequest', { method: 'GET', url: 'https://api.partner.test/', ...bearer }, { credentialType: 'httpBearerAuth', ...overrides });
  const oauth = secret => {
    const credentialType = `${secret}OAuth2Api`;
    return build(
      'n8n-nodes-base.httpRequest',
      { method: 'GET', url: 'https://api.partner.test/', authentication: 'predefinedCredentialType', nodeCredentialType: credentialType },
      { credentialType },
    );
  };
  for (const secret of secrets) {
    const results = {
      oauthType: oauth([secret, ''].join('_')),
      ...Object.fromEntries(
        ['name', 'id', 'credentialName', 'credentialId', 'credentialType'].flatMap(field => [
          [`slack ${field}`, slack({ [field]: secret })],
          ...(field === 'credentialType' ? [] : [[`http ${field}`, http({ [field]: secret })]]),
        ]),
      ),
    };
    for (const [label, result] of Object.entries(results)) {
      assert.equal(result.credentialMappings.length, 1, label);
      const [mapping] = result.credentialMappings;
      for (const [field, value] of Object.entries(mapping)) {
        const text = String(value).toLowerCase();
        for (let index = 0; index + 4 <= tail.length; index += 1) {
          assert.equal(text.includes(tail.slice(index, index + 4)), false, `${label}: ${field}`);
        }
        assert.doesNotMatch(text, /shpat|sk[_-]live/, `${label}: ${field}`);
      }
      for (const field of ['n8nNodeId', 'n8nNodeName', 'credentialType', 'credentialName']) assert.equal(mapping[field], '[redacted]', `${label}: ${field}`);
      assert.equal(mapping.id, `${mapping.targetFlowNodeId}:[redacted]`, label);
      assert.equal(isValidSecretRef(mapping.suggestedCredentialRef), true, label);
      const target = result.definition.nodes.find(node => node.id === mapping.targetFlowNodeId);
      if (mapping.resolved) assert.equal(mapping.suggestedCredentialRef, target.headers.Authorization.$secretRef, label);
      else assert.match(mapping.suggestedCredentialRef, /^connect:(?:slack\/bot_token|default\/api_key)_cred_0$/, label);
      applyN8nCredentialMappings(result.definition, [{ ...mapping, connectProfile: mapping.suggestedConnectProfile }]);
    }
    assert.equal(results['http credentialId'].credentialMappings[0].resolved, true);
    assert.equal(results.oauthType.credentialMappings[0].resolved, true);
  }
});

test('ordinary names with separators stay readable and oversized names are redacted', () => {
  const step = name => ({
    name: 'Named',
    nodes: [manual, { id: 'node-1', name, type: 'n8n-nodes-base.slack', parameters: {}, credentials: { slackApi: { id: '7', name: 'my_shop-credentials/eu.west:1' } } }],
    connections: { Start: main([name]) },
  });
  const [plain] = importN8nWorkflow(step('Post to Slack - prod/eu.west: orders_paid')).credentialMappings;
  assert.deepEqual(
    [plain.n8nNodeName, plain.n8nNodeId, plain.credentialType, plain.credentialName],
    ['Post to Slack - prod/eu.west: orders_paid', 'node-1', 'slackApi', 'my_shop-credentials/eu.west:1'],
  );
  for (const name of ['a_'.repeat(65), 'a'.repeat(4097)]) {
    assert.equal(importN8nWorkflow(step(name)).credentialMappings[0].n8nNodeName, '[redacted]');
  }
});

const leakTail = ['qzvxkjwpq', 'hgtyrmnb', '7391'].join('');
const prefixedToken = ['my', 'shpat', leakTail].join('_');
const dashedToken = `Post ${['shpat', leakTail].join('-')}`;
const assertNoLeak = (value, label) => {
  const text = JSON.stringify(value).toLowerCase();
  for (let index = 0; index + 6 <= leakTail.length; index += 1) {
    assert.equal(text.includes(leakTail.slice(index, index + 6)), false, `${label}: ${leakTail.slice(index, index + 6)}`);
  }
  assert.doesNotMatch(text, /shpat/, label);
};
const redactionErrors = result => result.report.validation.findings.filter(finding => finding.rule === 'N8N_SECRET_REDACTED');
const connectedStep = ({ workflowName = 'Named', name = 'Post', id = 'n-1', type = 'n8n-nodes-base.slack', credentialType = 'slackApi', credential = { id: '7', name: 'Main' }, parameters = {} } = {}) => ({
  name: workflowName,
  nodes: [manual, { id, name, type, parameters, credentials: { [credentialType]: credential } }],
  connections: { Start: main([name]) },
});

test('a secret in any workflow, node or credential identity field leaks nowhere in the import result', () => {
  for (const token of [prefixedToken, dashedToken]) {
    const cases = {
      'workflow name': connectedStep({ workflowName: token }),
      'node name': connectedStep({ name: token }),
      'node id': connectedStep({ id: token }),
      'node type': connectedStep({ type: token }),
      'credential name': connectedStep({ credential: { id: '7', name: token } }),
      'credential id': connectedStep({ credential: { id: token, name: 'Main' } }),
      'credential type': connectedStep({ credentialType: token }),
      everything: connectedStep({ workflowName: token, name: token, id: token, type: token, credentialType: token, credential: { id: token, name: token } }),
    };
    for (const [field, workflow] of Object.entries(cases)) {
      const label = `${field} ${token.slice(0, 4)}`;
      const source = structuredClone(workflow);
      const result = importN8nWorkflow({ ...workflow, description: token });
      assert.deepEqual(workflow, source, label);
      assertNoLeak(result.definition, `${label} definition`);
      assertNoLeak(result.report.warnings, `${label} warnings`);
      assertNoLeak(result.credentialMappings, `${label} mappings`);
      assertNoLeak(result, label);
      assert.equal(result.ok, true, label);
      assert.deepEqual(redactionErrors(result), [], label);
      assert.equal(result.credentialMappings.length, 1, label);
      assert.ok(result.report.warnings.some(warning => warning.code === 'N8N_UNSUPPORTED_NODE'), label);
    }
  }
});

test('a secret workflow name falls back to a safe title and slug', () => {
  for (const token of [prefixedToken, dashedToken, `${'word '.repeat(29)}${prefixedToken}`]) {
    const { definition, report } = importN8nWorkflow(connectedStep({ workflowName: token }));
    assert.deepEqual([definition.title, definition.slug, report.sourceName], ['Imported workflow', 'imported-workflow', 'Imported workflow']);
    assert.ok(report.warnings.some(warning => warning.code === 'N8N_SECRET_REDACTED'));
    const chosen = importN8nWorkflow(connectedStep(), { title: token, slug: token, connectProfileSlug: prefixedToken });
    assertNoLeak(chosen, 'options');
    assert.deepEqual([chosen.definition.title, chosen.definition.slug, chosen.definition.tenant.connectProfileSlug], ['Named', 'named', 'default']);
  }
});

test('secret node names become distinct labels while edges and expressions still resolve', () => {
  const second = `${prefixedToken}2`;
  const set = (name, value) => ({ name, type: 'n8n-nodes-base.set', parameters: { assignments: { assignments: [{ name: 'total', value }] } } });
  const result = importN8nWorkflow({
    name: 'Pair',
    nodes: [manual, set(prefixedToken, 5), set(second, `={{ $('${prefixedToken}').item.json.total }}`)],
    connections: { Start: main([prefixedToken]), [prefixedToken]: main([second]) },
  });
  assertNoLeak(result, 'pair');
  assert.equal(result.ok, true);
  assert.deepEqual(result.definition.nodes.map(node => [node.id, node.title]), [['node_1', '[redacted]'], ['node_2', '[redacted] 2']]);
  assert.deepEqual(result.definition.edges, [
    { from: 'start', port: 'out', to: 'node_1' },
    { from: 'node_1', port: 'out', to: 'node_2' },
  ]);
  assert.deepEqual(result.definition.nodes[1].fields, { total: { $expr: 'steps.node_1.output.total' } });
  assert.ok(result.report.warnings.some(warning => warning.nodeName === '[redacted] 2' && warning.message.includes('"[redacted] 2"')));
});

test('secret names stay out of trigger, disabled, orphan, agent and auth messages', () => {
  for (const token of [prefixedToken, dashedToken]) {
    const step = (name, extra = {}) => ({ name, type: 'n8n-nodes-base.slack', parameters: {}, ...extra });
    const cases = {
      trigger: { nodes: [{ name: token, type: `${token}Trigger`, parameters: {} }], connections: {} },
      disabledTrigger: { nodes: [{ ...manual, name: token, disabled: true }, step('A')], connections: { [token]: main(['A']) } },
      disabled: { nodes: [manual, step(token, { disabled: true })], connections: { Start: main([token]) } },
      orphan: { nodes: [manual, step(token)], connections: {} },
      sticky: { nodes: [manual, { name: token, type: 'n8n-nodes-base.stickyNote', parameters: {} }], connections: {} },
      agent: JSON.parse(
        JSON.stringify(
          agentWorkflow({ text: 'Hi' }, [{ name: 'Helper', type: token, parameters: { resource: token, operation: token } }], { Helper: ai('ai_tool', 'Agent') }),
        ).replaceAll('"Agent"', JSON.stringify(token)).replaceAll('"Helper"', JSON.stringify(`${token}9`)),
      ),
      basicAuth: httpWorkflow({ authentication: 'predefinedCredentialType', nodeCredentialType: token }),
      oauth: httpWorkflow({ authentication: 'predefinedCredentialType', nodeCredentialType: `${token}_OAuth2Api` }),
    };
    for (const [label, workflow] of Object.entries(cases)) {
      const result = importN8nWorkflow({ name: 'Case', ...workflow });
      assertNoLeak(result, label);
      assert.deepEqual(redactionErrors(result), [], label);
    }
  }
});

test('secrets inside node parameters are stripped or rejected without surviving in the result', () => {
  const step = (type, parameters) => connectedStep({ type: `n8n-nodes-base.${type}`, parameters });
  const header = (name, value) => step('httpRequest', { method: 'GET', url: 'https://api.partner.test/', sendHeaders: true, headerParameters: { parameters: [{ name, value }] } });
  const form = {
    name: 'Form',
    nodes: [{ name: 'Form', type: 'n8n-nodes-base.formTrigger', parameters: { formTitle: prefixedToken, formFields: { values: [{ fieldLabel: prefixedToken }] } } }],
    connections: {},
  };
  const rule = { outputKey: prefixedToken, renameOutput: true, conditions: { conditions: [{ leftValue: '={{ $json.kind }}', rightValue: 'a', operator: { type: 'string', operation: 'equals' } }] } };
  const cases = {
    code: [step('code', { jsCode: `return { key: '${prefixedToken}' };` }), true],
    longCode: [step('code', { jsCode: `${'const total = input.total;\n'.repeat(400)}return '${prefixedToken}';` }), true],
    set: [step('set', { assignments: { assignments: [{ name: 'note', value: prefixedToken }, { name: prefixedToken, value: 'x' }] } }), true],
    headerValue: [header('X-Note', prefixedToken), true],
    headerName: [header(prefixedToken, 'x'), true],
    urlPath: [step('httpRequest', { method: 'GET', url: `https://api.partner.test/${prefixedToken}/orders` }), false],
    urlQuery: [step('httpRequest', { method: 'GET', url: `https://api.partner.test/?note=${prefixedToken}` }), true],
    sticky: [{ name: 'Sticky', nodes: [manual, { name: 'Note', type: 'n8n-nodes-base.stickyNote', parameters: { content: `${'x '.repeat(990)}${prefixedToken}` } }], connections: {} }, true],
    form: [form, true],
    switchPort: [step('switch', { rules: { values: [rule] } }), true],
    condition: [step('if', { conditions: { conditions: [{ ...rule.conditions.conditions[0], rightValue: prefixedToken }] } }), false],
  };
  for (const [label, [workflow, ok]] of Object.entries(cases)) {
    const result = importN8nWorkflow(workflow);
    assertNoLeak(result, label);
    assert.equal(result.ok, ok, `${label}: ${JSON.stringify(result.report.validation.findings)}`);
  }
  assert.equal(redactionErrors(importN8nWorkflow(cases.condition[0])).length, 1);
});

test('every token shape is caught in short and long content', () => {
  const body = 'Qz7vXk2jWpQ9hGtYrMnB4c';
  const tokens = [
    ['sk', 'live', body].join('_'),
    ['sk', 'proj', body.slice(0, 9), body.slice(9)].join('-'),
    ['shpat', body].join('_'),
    ['shpat', body].join('-'),
    ['ghp', body].join('_'),
    ['whsec', body].join('_'),
    ['xoxb', body].join('-'),
    ['github', 'pat', body.slice(0, 11), body.slice(11)].join('_'),
    ['eyJ' + body, body, `${body.slice(0, 8)}_${body.slice(8)}`].join('.'),
  ];
  const filler = 'const total = input.shipping_total + input.order_total;\n';
  for (const token of tokens) {
    for (const prefix of ['', 'my_', 'Post ', 'a-']) {
      for (const [size, repeat] of [['short', 0], ['long', 60]]) {
        const jsCode = `${filler.repeat(repeat)}return '${prefix}${token}';\n${filler.repeat(repeat)}`;
        const result = importN8nWorkflow(connectedStep({ type: 'n8n-nodes-base.code', parameters: { jsCode } }));
        const label = `${size} ${prefix} ${tokens.indexOf(token)}`;
        assert.equal(JSON.stringify(result).includes(body.slice(0, 8)), false, label);
        assert.ok(result.report.warnings.some(warning => warning.code === 'N8N_CODE_SECRET_REDACTED'), label);
        assert.equal(result.ok, true, label);
      }
    }
  }
});

test('long ordinary code and notes are preserved', () => {
  const jsCode = 'const total = input.total + input.shipping_total;\n'.repeat(400);
  const content = 'Review the order before posting it to the team channel. '.repeat(30).trim();
  const workflow = connectedStep({ type: 'n8n-nodes-base.code', parameters: { jsCode } });
  workflow.nodes.push({ name: 'Note', type: 'n8n-nodes-base.stickyNote', parameters: { content } });
  const { definition, report } = importN8nWorkflow(workflow);
  assert.ok(definition.nodes[0].code.includes(jsCode.trim()));
  assert.equal(definition.ui.notes[0].text, content);
  assert.equal(report.warnings.some(warning => /REDACTED/.test(warning.code)), false);
});

test('percent-encoded secrets in request URLs never survive the import', () => {
  const underscored = ['shpat', leakTail].join('_');
  const dashed = ['shpat', leakTail].join('-');
  const bearer = [leakTail, leakTail].join('');
  const suffixes = {
    space: `Post ${dashed}`,
    slash: `x%2F${underscored}`,
    colon: `x%3A${underscored}`,
    bearer: `Bearer%20${bearer}`,
    fragment: `x#a%20${underscored}`,
    doubleEncoded: `x%252F${underscored}`,
    encodedPrefix: `x/%73${underscored.slice(1)}`,
    malformed: `x%ZZ%2F${underscored}%`,
  };
  for (const [label, suffix] of Object.entries(suffixes)) {
    const url = `https://a.test/${suffix}`;
    const result = importN8nWorkflow(connectedStep({ type: 'n8n-nodes-base.httpRequest', parameters: { method: 'GET', url } }));
    assertNoLeak(result, label);
    assert.equal(result.ok, false, label);
    assert.ok(result.report.warnings.some(warning => warning.code === 'N8N_HTTP_SENSITIVE_FIELD_STRIPPED'), label);
  }
});

test('percent-encoded secrets are redacted from names, notes and code', () => {
  const encoded = `x%2F${['shpat', leakTail].join('_')}`;
  const workflow = connectedStep({ workflowName: encoded, name: encoded, id: encoded, type: 'n8n-nodes-base.code', parameters: { jsCode: `return '${encoded}';` } });
  workflow.nodes.push({ name: 'Note', type: 'n8n-nodes-base.stickyNote', parameters: { content: encoded } });
  assertNoLeak(importN8nWorkflow(workflow), 'encoded fields');
});

test('ordinary percent-encoded URLs and percent signs are preserved', () => {
  const url = 'https://a.test/orders/New%20York%2FEast?note=100%25%20done';
  const content = 'Discount is 100% of 50%, or %ZZ';
  const workflow = connectedStep({ type: 'n8n-nodes-base.httpRequest', parameters: { method: 'GET', url } });
  workflow.nodes.push({ name: 'Note', type: 'n8n-nodes-base.stickyNote', parameters: { content } });
  const { definition } = importN8nWorkflow(workflow);
  assert.equal(definition.nodes[0].url, url);
  assert.equal(definition.ui.notes[0].text, content);
});

const headerParams = (...entries) => ({ sendHeaders: true, headerParameters: { parameters: entries.map(([name, value]) => ({ name, value })) } });
const typedKey = ['sk', 'live', 'ABCDEFGHIJKLMNOP1234567890'].join('_');

test('a typed-in Authorization header is left out on both fixed and computed addresses', async () => {
  const fixed = importN8nWorkflow(httpWorkflow(headerParams(['Authorization', `Bearer ${typedKey}`])), { connectProfileSlug: 'acme' });
  const dynamicWf = httpWorkflow(headerParams(['Authorization', `Bearer ${typedKey}`]));
  dynamicWf.nodes[1].parameters.url = '={{ $json.body.url }}';
  const computed = importN8nWorkflow(dynamicWf, { connectProfileSlug: 'acme' });
  for (const result of [fixed, computed]) {
    const [mapping] = result.credentialMappings;
    assert.equal(result.credentialMappings.length, 1);
    assert.equal(mapping.resolved, false);
    assert.equal(mapping.required, true);
    const step = result.definition.nodes.find(n => n.id === 'call');
    assert.equal(JSON.stringify(step.headers ?? {}).includes('$secretRef'), false);
    assert.equal(scanRawSecrets(result.definition).length, 0);
    assert.equal(JSON.stringify(result).includes(typedKey), false);
    await assertParity(result);
  }
});

test('a header whose name has spaces is skipped with a warning and keeps no plain secret', () => {
  const result = importN8nWorkflow(
    httpWorkflow(headerParams(['X Api Key', typedKey], ['Accept', 'application/json'])),
    { connectProfileSlug: 'acme' },
  );
  const step = result.definition.nodes.find(n => n.id === 'call');
  assert.equal(step.headers?.['X Api Key'], undefined);
  assert.equal(step.headers?.Accept, 'application/json');
  assert.equal(JSON.stringify(result).includes(typedKey), false);
  assert.equal(result.report.warnings.some(w => w.code === 'N8N_HTTP_INVALID_HEADER_NAME'), true);
});

test('query, address, and header checks strip space-named keys and secret-like key values while preserving bodies and key=size', () => {
  const plainKey = 'plain_demo_value_987654';
  for (const name of ['api key', 'access key', 'private key']) {
    const paramWf = httpWorkflow({
      sendQuery: true,
      queryParameters: { parameters: [{ name, value: plainKey }, { name: 'page', value: '1' }] },
    });
    const urlWf = httpWorkflow({});
    urlWf.nodes[1].parameters.url = `https://api.partner.test/v1/orders?${encodeURIComponent(name)}=${plainKey}&page=1`;
    const jsonWf = httpWorkflow({
      sendQuery: true,
      specifyQuery: 'json',
      jsonQuery: JSON.stringify({ [name]: plainKey, page: '1' }),
    });
    const hdrWf = httpWorkflow(headerParams([name, plainKey], ['Accept', 'application/json']));
    for (const wf of [paramWf, urlWf, jsonWf, hdrWf]) {
      const result = importN8nWorkflow(wf, { connectProfileSlug: 'acme' });
      const step = result.definition.nodes.find(n => n.id === 'call');
      assert.equal(JSON.stringify(step).includes(plainKey), false);
      assert.equal(JSON.stringify(result).includes(plainKey), false);
      assert.equal(result.credentialMappings.some(m => m.resolved === false && m.targetFlowNodeId === 'call'), true);
    }
  }

  const keyParamWf = httpWorkflow({
    sendQuery: true,
    queryParameters: { parameters: [{ name: 'key', value: plainKey }, { name: 'page', value: '1' }] },
  });
  const keyUrlWf = httpWorkflow({});
  keyUrlWf.nodes[1].parameters.url = `https://api.partner.test/v1/orders?key=${plainKey}&page=1`;
  for (const wf of [keyParamWf, keyUrlWf]) {
    const result = importN8nWorkflow(wf, { connectProfileSlug: 'acme' });
    const step = result.definition.nodes.find(n => n.id === 'call');
    assert.equal(JSON.stringify(step).includes(plainKey), false);
    assert.equal(String(step.url).includes('page=1'), true);
    assert.equal(result.credentialMappings.some(m => m.resolved === false && m.targetFlowNodeId === 'call'), true);
  }

  const keySizeParamWf = httpWorkflow({
    sendQuery: true,
    queryParameters: { parameters: [{ name: 'namespace', value: 'custom' }, { name: 'key', value: 'size' }] },
  });
  const keySizeJsonWf = httpWorkflow({
    sendQuery: true,
    specifyQuery: 'json',
    jsonQuery: JSON.stringify({ namespace: 'custom', key: 'size' }),
  });
  const keySizeUrlWf = httpWorkflow({});
  keySizeUrlWf.nodes[1].parameters.url = 'https://api.partner.test/v1/metafields?namespace=custom&key=size';
  for (const wf of [keySizeParamWf, keySizeJsonWf, keySizeUrlWf]) {
    const result = importN8nWorkflow(wf, { connectProfileSlug: 'acme' });
    const step = result.definition.nodes.find(n => n.id === 'call');
    assert.equal(String(step.url).includes('key=size'), true);
    assert.equal(result.credentialMappings.length, 0);
  }

  const jsonBodyWf = httpWorkflow({
    method: 'POST',
    sendBody: true,
    specifyBody: 'json',
    jsonBody: JSON.stringify({ Name: 'Laptop 7', 'Access key name': 'main door' }),
  });
  const listBodyWf = httpWorkflow({
    method: 'POST',
    sendBody: true,
    bodyParameters: {
      parameters: [
        { name: 'Name', value: 'Laptop 7' },
        { name: 'Access key name', value: 'main door' },
      ],
    },
  });
  for (const wf of [jsonBodyWf, listBodyWf]) {
    const result = importN8nWorkflow(wf, { connectProfileSlug: 'acme' });
    const step = result.definition.nodes.find(n => n.id === 'call');
    assert.deepEqual(step.body, { Name: 'Laptop 7', 'Access key name': 'main door' });
    assert.equal(result.credentialMappings.length, 0);
  }
});

test('typed-in keys that cannot go to one header stay unresolved and are never attached to the step', () => {
  const cases = [
    httpWorkflow(headerParams(['Authorization', `Bearer ${typedKey}`], ['X-API-Key', typedKey])),
    httpWorkflow({ sendQuery: true, queryParameters: { parameters: [{ name: 'api_key', value: typedKey }] } }),
    httpWorkflow(headerParams(['X-API-Key', typedKey]), undefined),
  ];
  cases[2].nodes[1].parameters.url = `https://user:${typedKey}@api.example.com/v1/items`;
  for (const workflow of cases) {
    const result = importN8nWorkflow(workflow, { connectProfileSlug: 'acme' });
    const step = result.definition.nodes.find(n => n.id === 'call');
    assert.ok(result.credentialMappings.length > 0);
    assert.equal(result.credentialMappings.every(m => m.resolved === false && m.required === true), true);
    assert.equal(JSON.stringify(step.headers ?? {}).includes('$secretRef'), false);
    assert.equal(JSON.stringify(result).includes(typedKey), false);
  }
});

test('an inactive login and a disabled step are listed as not required', () => {
  const inactive = importN8nWorkflow(httpWorkflow({}, { httpHeaderAuth: { id: '1', name: 'Old login' } }));
  assert.deepEqual(inactive.credentialMappings.map(m => [m.required, m.resolved]), [[false, false]]);
  const disabled = httpWorkflow(bearer, { httpBearerAuth: { id: '9', name: 'Prod token' } });
  disabled.nodes[1].disabled = true;
  assert.equal(importN8nWorkflow(disabled).credentialMappings.every(m => m.required === false), true);
});

test('query key checks strip secret-shaped values including UUIDs, keep non-secret sibling values, and count once per name', () => {
  const secretKey = 'plain_demo_value_987654';
  const keyShapedValues = [
    '550e8400-e29b-41d4-a716-446655440000',
    'uploads/2024/invoice-0001.pdf',
    'summer_collection_2024',
  ];
  for (const candidate of keyShapedValues) {
    const paramWf = httpWorkflow({
      sendQuery: true,
      queryParameters: { parameters: [{ name: 'key', value: candidate }] },
    });
    const urlWf = httpWorkflow({});
    urlWf.nodes[1].parameters.url = `https://api.partner.test/v1/items?key=${encodeURIComponent(candidate)}&page=1`;
    for (const wf of [paramWf, urlWf]) {
      const result = importN8nWorkflow(wf, { connectProfileSlug: 'acme' });
      const step = result.definition.nodes.find(n => n.id === 'call');
      assert.equal(JSON.stringify(step).includes(candidate), false, candidate);
      assert.equal(JSON.stringify(result).includes(candidate), false, candidate);
      assert.equal(result.credentialMappings.some(m => m.resolved === false && m.targetFlowNodeId === 'call'), true, candidate);
    }
  }

  const mixedUrlWf = httpWorkflow({});
  mixedUrlWf.nodes[1].parameters.url = `https://api.partner.test/v1/items?key=size&key=${secretKey}`;
  const mixed = importN8nWorkflow(mixedUrlWf, { connectProfileSlug: 'acme' });
  const mixedStep = mixed.definition.nodes.find(n => n.id === 'call');
  const mixedParsed = new URL(String(mixedStep.url));
  assert.deepEqual(mixedParsed.searchParams.getAll('key'), ['size']);
  assert.equal(JSON.stringify(mixed).includes(secretKey), false);
  assert.equal(mixed.credentialMappings.some(m => m.resolved === false && m.targetFlowNodeId === 'call'), true);

  const dupUrlWf = httpWorkflow({});
  dupUrlWf.nodes[1].parameters.url = `https://api.partner.test/v1/items?key=${secretKey}&key=second_demo_value_123456`;
  const dup = importN8nWorkflow(dupUrlWf, { connectProfileSlug: 'acme' });
  const dupStep = dup.definition.nodes.find(n => n.id === 'call');
  assert.equal(new URL(String(dupStep.url)).searchParams.getAll('key').length, 0);
  assert.equal(dup.report.strippedCredentials, 1);
});

test('V28-P2-02: manual agent schema patterns support pinned Unicode 16 \\p{...} and \\P{...} escapes while rejecting Unicode 17, malformed properties, and ReDoS', async () => {
  const importWithSchema = (propSchema) =>
    importN8nWorkflow(
      agentWorkflow(
        { text: 'Triage' },
        [shopifyOrderTool({ returnAll: true }), manualParser({ type: 'object', properties: { word: propSchema }, required: ['word'] })],
        { 'Shopify Tool': ai('ai_tool', 'Agent'), Parser: ai('ai_outputParser', 'Agent') },
      ),
    );

  // Accepted Unicode 16.0 patterns and Kirat Rai (U+16D40, Unicode 16.0.0)
  for (const [label, propSchema] of [
    ['General_Category L + U+16D40', { type: 'string', pattern: '^\\p{L}+$', const: '\u{16D40}' }],
    ['Script=Kirat_Rai + U+16D40', { type: 'string', pattern: '^\\p{Script=Kirat_Rai}+$', const: '\u{16D40}' }],
    ['class with \\p{L} + U+16D40', { type: 'string', pattern: '^[\\p{L}\\d_-]+$', const: '\u{16D40}-1' }],
    ['negated \\P{ASCII} + U+16D40', { type: 'string', pattern: '^\\P{ASCII}+$', const: '\u{16D40}' }],
  ]) {
    const res = importWithSchema(propSchema);
    assert.equal(res.ok, true, `${label}: ${JSON.stringify(res.report.validation.findings)}`);
    assert.equal(res.definition.nodes.find(n => n.id === 'agent')?.type, 'agent', label);
    await assertParity(res);
  }

  // Unicode 17.0 codepoint U+16EA0 (Beria Erfe) rejected cleanly against pinned Unicode 16.0 \p{L}
  const uni17 = importWithSchema({ type: 'string', pattern: '^\\p{L}+$', const: '\u{16EA0}' });
  assert.equal(uni17.ok, false);
  assert.ok(
    uni17.report.validation.findings.some(f => f.rule === 'N8N_AGENT_OUTPUT_SCHEMA_UNSUPPORTED' && f.severity === 'error'),
    JSON.stringify(uni17.report.validation.findings),
  );

  // Malformed Unicode property and ReDoS / unsafe structures rejected cleanly without throwing
  for (const [label, pattern] of [
    ['malformed Script=La_Tin', '^\\p{Script=La_Tin}+$'],
    ['empty property braces', '^\\p{}+$'],
    ['unclosed property brace', '^\\p{L+$'],
    ['nested quantifier ReDoS', '^(\\p{L}+)+$'],
    ['multiple unbounded quantifiers', '^\\p{L}+\\p{L}+$'],
    ['invalid class range with \\p', '^[\\p{L}-a]+$'],
  ]) {
    const started = performance.now();
    const res = importWithSchema({ type: 'string', pattern, enum: ['a'.repeat(2048)] });
    assert.ok(performance.now() - started < 250, label);
    assert.equal(res.ok, false, label);
    assert.ok(
      res.report.validation.findings.some(f => f.rule === 'N8N_AGENT_SCHEMA_PATTERN_UNSAFE' && f.severity === 'error'),
      `${label}: ${JSON.stringify(res.report.validation.findings)}`,
    );
    assert.equal(res.definition.nodes.find(n => n.id === 'agent')?.type, 'noop', label);
  }
});
