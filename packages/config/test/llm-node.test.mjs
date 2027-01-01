import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  importN8nWorkflow,
  LLM_NODE_LIMITS,
  llmNodeIssues,
  scanRawSecrets,
  simulateFlowDryRun,
  simulateSingleStep,
  validateFlowDefinition,
} from '../dist/index.js';
import { validateFlow } from '../../kernel-wasm/dist/index.js';

const main = (...outputs) => ({ main: outputs.map(group => group.map(node => ({ node, type: 'main', index: 0 }))) });
const ai = (channel, target) => ({ [channel]: [[{ node: target, type: channel, index: 0 }]] });
const manual = { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} };
const rawSecret = ['sk', 'proj', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('-');

const flowWith = (node, extraNodes = [], extraEdges = []) => ({
  schema: 'archway.flows.definition.v1',
  slug: 'llm-node-check',
  title: 'LLM Node Check',
  tenant: { connectProfileSlug: 'shop_a' },
  trigger: { id: 'start', type: 'manual' },
  nodes: [node, ...extraNodes],
  edges: [{ from: 'start', port: 'out', to: node.id }, ...extraEdges],
});

const baseTopLevel = (changes = {}) => ({
  id: 'summarize',
  type: 'llm',
  provider: 'openai',
  model: 'gpt-4o-mini',
  instructions: 'Summarize the customer message.',
  ...changes,
});

const baseNested = (llmChanges = {}, nodeChanges = {}) => ({
  id: 'summarize',
  type: 'llm',
  instructions: 'Summarize the customer message.',
  llm: {
    provider: 'anthropic',
    model: 'claude-sonnet-4-20250514',
    ...llmChanges,
  },
  ...nodeChanges,
});

const LLM_WASM_PROBE = flowWith({
  id: 'a',
  type: 'llm',
  provider: 'openai',
  model: 'gpt-4o-mini',
  instructions: 'hi',
});
const wasmSupportsLlm = (await validateFlow(LLM_WASM_PROBE)).valid === true;

async function assertAccepted(def, label) {
  const tsDefault = validateFlowDefinition(def);
  assert.deepEqual(
    tsDefault.findings.filter(f => f.severity === 'error'),
    [],
    `${label}: TS default validator must accept`,
  );
  const tsStrict = validateFlowDefinition(def, { strict: true });
  assert.deepEqual(
    tsStrict.findings.filter(f => f.severity === 'error'),
    [],
    `${label}: TS strict validator must accept`,
  );
  if (wasmSupportsLlm) {
    const wasm = await validateFlow(def);
    assert.equal(wasm.valid, true, `${label}: WASM must accept (${JSON.stringify(wasm.errors)})`);
  }
}

async function assertRejected(def, label, expectedRule) {
  const tsDefault = validateFlowDefinition(def);
  assert.equal(tsDefault.ok, false, `${label}: TS default validator must reject`);
  const tsStrict = validateFlowDefinition(def, { strict: true });
  assert.equal(tsStrict.ok, false, `${label}: TS strict validator must reject`);
  if (expectedRule) {
    assert.ok(
      tsStrict.findings.some(f => f.rule === expectedRule),
      `${label}: expected rule ${expectedRule}, got ${JSON.stringify(tsStrict.findings)}`,
    );
  }
  if (wasmSupportsLlm) {
    const wasm = await validateFlow(def);
    assert.equal(wasm.valid, false, `${label}: WASM must reject`);
  }
}

test('type: "llm" accepts valid top-level and nested configurations across all providers', async () => {
  const validCases = [
    ['minimal top-level openai', flowWith(baseTopLevel())],
    ['top-level anthropic full', flowWith(baseTopLevel({
      provider: 'anthropic',
      model: 'claude-sonnet-4-20250514',
      system: 'You are a concise support assistant.',
      input: { message: { $expr: 'trigger.body' }, tags: ['vip'] },
      maxTokens: 1,
      temperature: 0,
      maxCostUsd: 0.05,
      credentialRef: 'env:ANTHROPIC_API_KEY',
      timeoutMs: 1_000,
      sideEffects: 'none',
      outputSchema: {
        type: 'object',
        properties: { summary: { type: 'string' }, urgent: { type: 'boolean' } },
        required: ['summary'],
        additionalProperties: false,
      },
    }))],
    ['top-level gemini max bounds', flowWith(baseTopLevel({
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      systemPrompt: 'Classify accurately.',
      maxTokens: 128_000,
      temperature: 2,
      maxCostUsd: 50,
      credentialRef: 'connect:shop_a/gemini_key',
      timeoutMs: 300_000,
      sideEffects: 'none',
    }))],
    ['top-level openrouter', flowWith(baseTopLevel({
      provider: 'openrouter',
      model: 'openai/gpt-4o-mini',
    }))],
    ['top-level gateway with endpointUrl', flowWith(baseTopLevel({
      provider: 'gateway',
      model: 'vendor/model:1',
      endpointUrl: 'https://gateway.example.com/v1',
    }))],
    ['top-level gateway with baseUrl', flowWith(baseTopLevel({
      provider: 'gateway',
      model: 'vendor/model:1',
      baseUrl: 'https://gateway.example.com/v1',
    }))],
    ['nested llm minimal (no credentialRef)', flowWith(baseNested())],
    ['nested llm full with responseSchema', flowWith(baseNested({
      provider: 'gateway',
      model: 'vendor/model:1',
      baseUrl: 'https://gateway.example.com/v1',
      system: 'Return JSON only.',
      maxTokens: 4096,
      temperature: 0.7,
      maxCostUsd: 1.5,
      credentialRef: 'connect:shop_a/gateway_key',
      responseSchema: {
        type: 'object',
        properties: { verdict: { type: 'string', enum: ['ok', 'escalate'] } },
        required: ['verdict'],
        additionalProperties: false,
      },
    }, { timeoutMs: 30_000, sideEffects: 'none' }))],
    ['nested llm with top-level optional overrides', flowWith(baseNested({}, {
      temperature: 0.4,
      maxTokens: 2048,
      system: { $expr: "concat('Brand: ', trigger.brand)" },
      instructions: { $expr: 'trigger.prompt' },
      input: 'plain string input',
    }))],
    ['inside for_each body reading loop.item', flowWith({
      id: 'each',
      type: 'for_each',
      items: { $expr: 'trigger.tickets' },
      body: [
        baseTopLevel({
          id: 'classify_one',
          instructions: { $expr: "concat('Classify: ', loop.item.text)" },
          input: { ticketId: { $expr: 'loop.item.id' } },
        }),
      ],
    })],
  ];

  for (const [label, def] of validCases) {
    await assertAccepted(def, label);
  }
  assert.deepEqual(llmNodeIssues(baseTopLevel()), []);
  assert.deepEqual(llmNodeIssues(baseNested(), 'shop_a'), []);
  assert.equal(LLM_NODE_LIMITS.maxTokens[1], 128_000);
});

test('type: "llm" rejects missing provider/model/instructions and invalid numeric/schema/credential bounds', async () => {
  const without = (obj, key) => {
    const { [key]: _removed, ...rest } = obj;
    return rest;
  };
  const rejectedCases = [
    ['missing both provider/model and llm', flowWith({ id: 'a', type: 'llm', instructions: 'hi' }), 'INVALID_LLM_CONFIG'],
    ['missing model', flowWith(without(baseTopLevel(), 'model')), 'INVALID_LLM_CONFIG'],
    ['empty model', flowWith(baseTopLevel({ model: '' })), 'INVALID_LLM_CONFIG'],
    ['spaced model', flowWith(baseTopLevel({ model: 'gpt 4o' })), 'INVALID_LLM_CONFIG'],
    ['overlong model', flowWith(baseTopLevel({ model: 'm'.repeat(129) })), 'INVALID_LLM_CONFIG'],
    ['unknown provider cohere', flowWith(baseTopLevel({ provider: 'cohere' })), 'INVALID_LLM_CONFIG'],
    ['unsupported provider alias google', flowWith(baseTopLevel({ provider: 'google' })), 'INVALID_LLM_CONFIG'],
    ['unsupported provider alias openai_compatible', flowWith(baseTopLevel({ provider: 'openai_compatible' })), 'INVALID_LLM_CONFIG'],
    ['missing instructions', flowWith(without(baseTopLevel(), 'instructions')), 'INVALID_LLM_CONFIG'],
    ['empty instructions', flowWith(baseTopLevel({ instructions: '' })), 'INVALID_LLM_CONFIG'],
    ['whitespace instructions', flowWith(baseTopLevel({ instructions: '  \t\n ' })), 'INVALID_LLM_CONFIG'],
    ['nbsp instructions', flowWith(baseTopLevel({ instructions: '\u00a0' })), 'INVALID_LLM_CONFIG'],
    ['oversized instructions', flowWith(baseTopLevel({ instructions: 'x'.repeat(16_001) })), 'INVALID_LLM_CONFIG'],
    ['numeric instructions', flowWith(baseTopLevel({ instructions: 42 })), 'INVALID_LLM_CONFIG'],
    ['maxTokens zero', flowWith(baseTopLevel({ maxTokens: 0 })), 'INVALID_LLM_CONFIG'],
    ['maxTokens negative', flowWith(baseTopLevel({ maxTokens: -5 })), 'INVALID_LLM_CONFIG'],
    ['maxTokens over 128000', flowWith(baseTopLevel({ maxTokens: 128_001 })), 'INVALID_LLM_CONFIG'],
    ['maxTokens fractional', flowWith(baseTopLevel({ maxTokens: 10.5 })), 'INVALID_LLM_CONFIG'],
    ['maxTokens string', flowWith(baseTopLevel({ maxTokens: '500' })), 'INVALID_LLM_CONFIG'],
    ['temperature negative', flowWith(baseTopLevel({ temperature: -0.1 })), 'INVALID_LLM_CONFIG'],
    ['temperature over 2', flowWith(baseTopLevel({ temperature: 2.01 })), 'INVALID_LLM_CONFIG'],
    ['temperature string', flowWith(baseTopLevel({ temperature: '0.5' })), 'INVALID_LLM_CONFIG'],
    ['maxCostUsd zero', flowWith(baseTopLevel({ maxCostUsd: 0 })), 'INVALID_LLM_CONFIG'],
    ['maxCostUsd negative', flowWith(baseTopLevel({ maxCostUsd: -1 })), 'INVALID_LLM_CONFIG'],
    ['maxCostUsd over 50', flowWith(baseTopLevel({ maxCostUsd: 50.01 })), 'INVALID_LLM_CONFIG'],
    ['timeoutMs below 1000', flowWith(baseTopLevel({ timeoutMs: 999 })), 'INVALID_LLM_CONFIG'],
    ['timeoutMs over 300000', flowWith(baseTopLevel({ timeoutMs: 300_001 })), 'INVALID_LLM_CONFIG'],
    ['timeoutMs fractional', flowWith(baseTopLevel({ timeoutMs: 1500.5 })), 'INVALID_LLM_CONFIG'],
    ['wrong tenant connect credentialRef', flowWith(baseTopLevel({ credentialRef: 'connect:other_shop/openai_key' })), 'INVALID_LLM_CONFIG'],
    ['invalid env credentialRef', flowWith(baseTopLevel({ credentialRef: 'env:123_BAD' })), 'INVALID_LLM_CONFIG'],
    ['raw secret in credentialRef', flowWith(baseTopLevel({ credentialRef: rawSecret })), 'R10_NO_RAW_SECRETS'],
    ['raw secret in instructions', flowWith(baseTopLevel({ instructions: `Use ${rawSecret}` })), 'R10_NO_RAW_SECRETS'],
    ['gateway without endpoint', flowWith(baseTopLevel({ provider: 'gateway' })), 'INVALID_LLM_CONFIG'],
    ['gateway http endpoint', flowWith(baseTopLevel({ provider: 'gateway', baseUrl: 'http://gateway.example.com/v1' })), 'INVALID_LLM_CONFIG'],
    ['gateway localhost ssrf', flowWith(baseTopLevel({ provider: 'gateway', endpointUrl: 'https://localhost/v1' })), 'INVALID_LLM_CONFIG'],
    ['non-gateway with baseUrl', flowWith(baseTopLevel({ provider: 'openai', baseUrl: 'https://proxy.example.com/v1' })), 'INVALID_LLM_CONFIG'],
    ['non-object llm', flowWith({ id: 'a', type: 'llm', instructions: 'hi', llm: 'openai' }), 'INVALID_LLM_CONFIG'],
    ['unknown key in nested llm', flowWith(baseNested({ extraField: 1 })), 'INVALID_LLM_CONFIG'],
    ['duplicate provider top-level and nested', flowWith(baseNested({}, { provider: 'openai' })), 'INVALID_LLM_CONFIG'],
    ['duplicate model top-level and nested', flowWith(baseNested({}, { model: 'gpt-4o-mini' })), 'INVALID_LLM_CONFIG'],
    ['duplicate maxTokens top-level and nested', flowWith(baseNested({ maxTokens: 100 }, { maxTokens: 200 })), 'INVALID_LLM_CONFIG'],
    ['duplicate temperature top-level and nested', flowWith(baseNested({ temperature: 0.2 }, { temperature: 0.4 })), 'INVALID_LLM_CONFIG'],
    ['duplicate system and systemPrompt', flowWith(baseTopLevel({ system: 'a', systemPrompt: 'b' })), 'INVALID_LLM_CONFIG'],
    ['duplicate outputSchema and llm.responseSchema', flowWith(baseNested(
      { responseSchema: { type: 'object', properties: { a: { type: 'string' } } } },
      { outputSchema: { type: 'object', properties: { a: { type: 'string' } } } },
    )), 'INVALID_LLM_CONFIG'],
    ['invalid outputSchema empty object', flowWith(baseTopLevel({ outputSchema: { type: 'object' } })), 'INVALID_LLM_CONFIG'],
    ['invalid outputSchema $ref', flowWith(baseTopLevel({ outputSchema: { type: 'object', properties: { a: { $ref: '#/x' } } } })), 'INVALID_LLM_CONFIG'],
    ['invalid outputSchema unsafe regex', flowWith(baseTopLevel({ outputSchema: { type: 'object', properties: { a: { type: 'string', pattern: '(a+)+$' } } } })), 'INVALID_LLM_CONFIG'],
    ['invalid system numeric', flowWith(baseTopLevel({ system: 5 })), 'INVALID_LLM_CONFIG'],
    ['invalid system over 16000', flowWith(baseTopLevel({ system: 's'.repeat(16_001) })), 'INVALID_LLM_CONFIG'],
    ['out-of-scope $expr loop.item outside loop', flowWith(baseTopLevel({ instructions: { $expr: 'loop.item.text' } })), 'R03_EXPR_SYNTAX_AND_REFS'],
  ];

  for (const [label, def, rule] of rejectedCases) {
    await assertRejected(def, label, rule);
  }
});

test('type: "llm" rejects allowedTools, mutationPolicy, warrants, and non-none sideEffects with helpful guidance', async () => {
  for (const allowedTools of [['orders.lookup'], []]) {
    const def = flowWith(baseTopLevel({ allowedTools }));
    await assertRejected(def, `allowedTools=${JSON.stringify(allowedTools)}`, 'INVALID_LLM_CONFIG');
    const finding = validateFlowDefinition(def).findings.find(f => f.path.endsWith('.allowedTools'));
    assert.ok(finding, 'must report allowedTools path');
    assert.match(finding.message, /type: "agent".*type: "agent_loop"/);
  }

  for (const mutationPolicy of ['read_only', 'warrant_required']) {
    const def = flowWith(baseTopLevel({ mutationPolicy }));
    await assertRejected(def, `mutationPolicy=${mutationPolicy}`, 'INVALID_LLM_CONFIG');
    const finding = validateFlowDefinition(def).findings.find(f => f.path.endsWith('.mutationPolicy'));
    assert.ok(finding, 'must report mutationPolicy path');
    assert.match(finding.message, /type: "agent".*type: "agent_loop"/);
  }

  await assertRejected(
    flowWith(baseTopLevel({ warrants: { 'orders.refund': { warrantRef: { $expr: 'steps.a.output.warrant' }, schemaHash: `sha256:${'a'.repeat(64)}` } } })),
    'warrants on llm',
    'INVALID_LLM_CONFIG',
  );

  for (const sideEffects of ['read', 'write', 'mutating', 'idempotent', 'non_idempotent', null]) {
    const def = flowWith(baseTopLevel({ sideEffects }));
    await assertRejected(def, `sideEffects=${JSON.stringify(sideEffects)}`, 'INVALID_LLM_CONFIG');
  }
});

test('dry-run simulator executes type: "llm" deterministically, interpolates prompts, and feeds downstream steps', async () => {
  const def = flowWith(
    baseTopLevel({
      id: 'classify',
      provider: 'anthropic',
      model: 'claude-sonnet-4-20250514',
      system: { $expr: "concat('Store: ', trigger.store)" },
      instructions: { $expr: "concat('Classify ticket: ', trigger.subject)" },
      input: { ticketId: { $expr: 'trigger.id' }, priorityHint: 'normal' },
      outputSchema: {
        type: 'object',
        properties: {
          category: { type: 'string', enum: ['billing', 'shipping'] },
          urgent: { type: 'boolean' },
          score: { type: 'integer', minimum: 1 },
        },
        required: ['category'],
        additionalProperties: false,
      },
      sideEffects: 'none',
    }),
    [
      {
        id: 'format',
        type: 'transform',
        output: {
          previewModel: { $expr: 'steps.classify.output.model' },
          previewText: { $expr: 'steps.classify.output.text' },
          category: { $expr: 'steps.classify.output.output.category' },
        },
      },
    ],
    [{ from: 'classify', port: 'out', to: 'format' }],
  );

  const sim = await simulateFlowDryRun(def, {
    strictKernelExpr: true,
    triggerPayload: { store: 'Acme', id: 't_42', subject: 'Late shipment' },
  });
  assert.equal(sim.ok, true, sim.error);
  assert.equal(sim.executedExternalWrites, 0);
  const classifyStep = sim.steps.find(s => s.nodeId === 'classify');
  assert.ok(classifyStep);
  assert.equal(classifyStep.type, 'llm');
  assert.equal(classifyStep.status, 'succeeded');
  assert.equal(classifyStep.skippedWrite, undefined);
  assert.deepEqual(classifyStep.output, {
    dryRun: true,
    simulated: true,
    nodeId: 'classify',
    provider: 'anthropic',
    model: 'claude-sonnet-4-20250514',
    instructions: 'Classify ticket: Late shipment',
    system: 'Store: Acme',
    input: { ticketId: 't_42', priorityHint: 'normal' },
    text: '[dry-run llm preview] anthropic/claude-sonnet-4-20250514: Classify ticket: Late shipment',
    output: { category: 'billing', urgent: false, score: 1 },
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  });
  const formatStep = sim.steps.find(s => s.nodeId === 'format');
  assert.deepEqual(formatStep?.output, {
    previewModel: 'claude-sonnet-4-20250514',
    previewText: '[dry-run llm preview] anthropic/claude-sonnet-4-20250514: Classify ticket: Late shipment',
    category: 'billing',
  });

  // Unstructured nested llm config + pinData + draft/manual runMode + single-step simulation
  const nestedDef = flowWith(baseNested({ systemPrompt: 'Be brief.' }));
  const nestedSim = await simulateFlowDryRun(nestedDef, { strictKernelExpr: true });
  assert.equal(nestedSim.ok, true, nestedSim.error);
  assert.equal(nestedSim.steps[0].output.provider, 'anthropic');
  assert.equal(nestedSim.steps[0].output.model, 'claude-sonnet-4-20250514');
  assert.equal(nestedSim.steps[0].output.system, 'Be brief.');
  assert.equal(nestedSim.steps[0].output.output, nestedSim.steps[0].output.text);

  const pinned = await simulateFlowDryRun(nestedDef, { pinData: { summarize: { text: 'Pinned summary' } } });
  assert.equal(pinned.steps[0].usedPinData, true);
  assert.deepEqual(pinned.steps[0].output, { text: 'Pinned summary' });

  const draft = await simulateFlowDryRun(flowWith(baseTopLevel({ runMode: 'draft' })));
  assert.equal(draft.ok, true);
  assert.deepEqual(draft.steps[0].output, { dryRun: true, runMode: 'draft', skipped: true, nodeId: 'summarize' });
  assert.equal(draft.steps[0].skippedWrite, undefined);

  const manualStep = await simulateFlowDryRun(flowWith(baseTopLevel({ runMode: 'manual' })));
  assert.equal(manualStep.ok, true);
  assert.equal(manualStep.steps[0].paused, true);
  assert.equal(manualStep.steps[0].skippedWrite, undefined);

  const single = await simulateSingleStep(nestedDef, 'summarize');
  assert.equal(single.ok, true);
  assert.equal(single.type, 'llm');
  assert.ok(single.inferredFields.some(f => f.path === 'provider'));

  const invalidSim = await simulateFlowDryRun(flowWith(baseTopLevel({ allowedTools: ['orders.get'] })));
  assert.equal(invalidSim.ok, false);
  assert.equal(invalidSim.steps.length, 0);
});

test('n8n importer maps OpenAI, Anthropic, Gemini, and LangChain Basic LLM Chain to type: "llm" without dummy allowedTools', async () => {
  // 1. Modern OpenAI chat message with Resource Locator modelId & dynamic prompt
  const openAiModern = importN8nWorkflow({
    name: 'OpenAI Triage',
    nodes: [
      manual,
      {
        name: 'Classify Ticket',
        type: '@n8n/n8n-nodes-langchain.openAi',
        typeVersion: 1.8,
        parameters: {
          resource: 'text',
          operation: 'message',
          modelId: { __rl: true, value: 'gpt-4o', mode: 'list' },
          messages: {
            values: [
              { role: 'system', content: 'Classify support tickets into billing or shipping.' },
              { role: 'user', content: '=Ticket: {{ $json.subject }}' },
            ],
          },
          options: { temperature: 0.2, maxTokens: 512 },
        },
        credentials: { openAiApi: { id: '3', name: 'OpenAI Prod' } },
      },
    ],
    connections: { Start: main(['Classify Ticket']) },
  });
  assert.equal(openAiModern.ok, true, JSON.stringify(openAiModern.report.validation.findings));
  const openAiNode = openAiModern.definition.nodes.find(n => n.id === 'classify_ticket');
  assert.equal(openAiNode.type, 'llm');
  assert.equal(openAiNode.provider, 'openai');
  assert.equal(openAiNode.model, 'gpt-4o');
  assert.equal(openAiNode.system, 'Classify support tickets into billing or shipping.');
  assert.deepEqual(openAiNode.instructions, { $expr: "concat('Ticket: ', trigger.subject)" });
  assert.equal(openAiNode.temperature, 0.2);
  assert.equal(openAiNode.maxTokens, 512);
  assert.equal(openAiNode.sideEffects, 'none');
  assert.equal('allowedTools' in openAiNode, false);
  assert.equal('mutationPolicy' in openAiNode, false);
  assert.equal(openAiModern.credentialMappings.length, 1);
  assert.equal(openAiModern.credentialMappings[0].targetFlowNodeId, 'classify_ticket');
  await assertAccepted(openAiModern.definition, 'n8n modern openai');
  const openAiSim = await simulateFlowDryRun(openAiModern.definition, {
    strictKernelExpr: true,
    triggerPayload: { subject: 'Broken charger' },
  });
  assert.equal(openAiSim.ok, true, openAiSim.error);
  assert.equal(openAiSim.steps[0].output.instructions, 'Ticket: Broken charger');

  // 2. Legacy n8n-nodes-base.openAi chat completion
  const openAiLegacy = importN8nWorkflow({
    name: 'Legacy OpenAI',
    nodes: [
      manual,
      {
        name: 'Draft Reply',
        type: 'n8n-nodes-base.openAi',
        typeVersion: 1,
        parameters: {
          resource: 'chat',
          model: 'gpt-4o-mini',
          prompt: {
            messages: [
              { role: 'system', content: 'Be polite.' },
              { role: 'user', content: 'Write a short greeting.' },
            ],
          },
          options: { temperature: 0.5, maxTokens: 256 },
        },
      },
    ],
    connections: { Start: main(['Draft Reply']) },
  });
  assert.equal(openAiLegacy.ok, true, JSON.stringify(openAiLegacy.report.validation.findings));
  const legacyNode = openAiLegacy.definition.nodes.find(n => n.id === 'draft_reply');
  assert.equal(legacyNode.type, 'llm');
  assert.equal(legacyNode.provider, 'openai');
  assert.equal(legacyNode.model, 'gpt-4o-mini');
  assert.equal(legacyNode.system, 'Be polite.');
  assert.equal(legacyNode.instructions, 'Write a short greeting.');
  assert.equal('allowedTools' in legacyNode, false);
  await assertAccepted(openAiLegacy.definition, 'n8n legacy openai');

  // 3. OpenAI non-text resource (image) must NOT be silently coerced to text llm
  const openAiImage = importN8nWorkflow({
    name: 'OpenAI Image',
    nodes: [
      manual,
      {
        name: 'Make Banner',
        type: '@n8n/n8n-nodes-langchain.openAi',
        parameters: { resource: 'image', operation: 'generate', prompt: 'A sunset' },
      },
    ],
    connections: { Start: main(['Make Banner']) },
  });
  assert.equal(openAiImage.definition.nodes.find(n => n.id === 'make_banner').type, 'noop');

  // 4. Anthropic messages node
  const anthropicRes = importN8nWorkflow({
    name: 'Anthropic Summarize',
    nodes: [
      manual,
      {
        name: 'Claude Summary',
        type: '@n8n/n8n-nodes-langchain.anthropic',
        typeVersion: 1,
        parameters: {
          resource: 'text',
          operation: 'message',
          modelId: { __rl: true, value: 'claude-3-5-sonnet-20241022', mode: 'list' },
          messages: { values: [{ role: 'user', content: '={{ $json.article }}' }] },
          options: { system: 'Summarize in 3 bullets.', temperature: 0.3, maxTokens: 1024 },
        },
        credentials: { anthropicApi: { id: '7', name: 'Anthropic' } },
      },
    ],
    connections: { Start: main(['Claude Summary']) },
  });
  assert.equal(anthropicRes.ok, true, JSON.stringify(anthropicRes.report.validation.findings));
  const claudeNode = anthropicRes.definition.nodes.find(n => n.id === 'claude_summary');
  assert.equal(claudeNode.type, 'llm');
  assert.equal(claudeNode.provider, 'anthropic');
  assert.equal(claudeNode.model, 'claude-3-5-sonnet-20241022');
  assert.equal(claudeNode.system, 'Summarize in 3 bullets.');
  assert.deepEqual(claudeNode.instructions, { $expr: 'trigger.article' });
  assert.equal(claudeNode.temperature, 0.3);
  assert.equal(claudeNode.maxTokens, 1024);
  assert.equal(claudeNode.sideEffects, 'none');
  assert.equal('allowedTools' in claudeNode, false);
  await assertAccepted(anthropicRes.definition, 'n8n anthropic');

  // 5. Google Gemini standalone node normalizes models/ prefix
  const geminiRes = importN8nWorkflow({
    name: 'Gemini Extract',
    nodes: [
      manual,
      {
        name: 'Gemini Step',
        type: '@n8n/n8n-nodes-langchain.googleGemini',
        parameters: {
          resource: 'text',
          operation: 'message',
          modelId: { __rl: true, value: 'models/gemini-2.5-flash', mode: 'list' },
          prompt: 'Extract product names.',
        },
      },
    ],
    connections: { Start: main(['Gemini Step']) },
  });
  assert.equal(geminiRes.ok, true, JSON.stringify(geminiRes.report.validation.findings));
  const geminiNode = geminiRes.definition.nodes.find(n => n.id === 'gemini_step');
  assert.equal(geminiNode.type, 'llm');
  assert.equal(geminiNode.provider, 'gemini');
  assert.equal(geminiNode.model, 'gemini-2.5-flash');
  assert.equal('allowedTools' in geminiNode, false);
  await assertAccepted(geminiRes.definition, 'n8n gemini');
});

test('n8n importer maps LangChain Basic LLM Chain with wired language model and output parser to type: "llm"', async () => {
  const schema = {
    type: 'object',
    properties: { sentiment: { type: 'string', enum: ['positive', 'neutral', 'negative'] } },
    required: ['sentiment'],
    additionalProperties: false,
  };
  const chainRes = importN8nWorkflow({
    name: 'Sentiment Chain',
    nodes: [
      manual,
      {
        name: 'Basic LLM Chain',
        type: '@n8n/n8n-nodes-langchain.chainLlm',
        typeVersion: 1.4,
        parameters: {
          promptType: 'define',
          text: '={{ $json.review }}',
          messages: {
            messageValues: [
              { type: 'SystemMessagePromptTemplate', message: 'Classify the review sentiment as JSON.' },
            ],
          },
        },
      },
      {
        name: 'OpenAI Chat Model',
        type: '@n8n/n8n-nodes-langchain.lmChatOpenAi',
        parameters: {
          model: { __rl: true, value: 'gpt-4o-mini', mode: 'list' },
          options: { temperature: 0.1, maxTokens: 300 },
        },
        credentials: { openAiApi: { id: '5', name: 'OpenAI' } },
      },
      {
        name: 'Structured Parser',
        type: '@n8n/n8n-nodes-langchain.outputParserStructured',
        parameters: { schemaType: 'manual', inputSchema: JSON.stringify(schema) },
      },
      {
        name: 'Format Output',
        type: 'n8n-nodes-base.set',
        typeVersion: 3,
        parameters: {
          assignments: {
            assignments: [{ name: 'mood', value: '={{ $json.output.sentiment }}', type: 'string' }],
          },
        },
      },
    ],
    connections: {
      Start: main(['Basic LLM Chain']),
      'Basic LLM Chain': main(['Format Output']),
      'OpenAI Chat Model': ai('ai_languageModel', 'Basic LLM Chain'),
      'Structured Parser': ai('ai_outputParser', 'Basic LLM Chain'),
    },
  });

  assert.equal(chainRes.ok, true, JSON.stringify(chainRes.report.validation.findings));
  const chainNode = chainRes.definition.nodes.find(n => n.id === 'basic_llm_chain');
  assert.equal(chainNode.type, 'llm');
  assert.equal(chainNode.provider, 'openai');
  assert.equal(chainNode.model, 'gpt-4o-mini');
  assert.equal(chainNode.system, 'Classify the review sentiment as JSON.');
  assert.deepEqual(chainNode.instructions, { $expr: 'trigger.review' });
  assert.equal(chainNode.temperature, 0.1);
  assert.equal(chainNode.maxTokens, 300);
  assert.deepEqual(chainNode.outputSchema, schema);
  assert.equal(chainNode.sideEffects, 'none');
  assert.equal('allowedTools' in chainNode, false);
  assert.equal(chainRes.report.warnings.some(w => w.code === 'N8N_ORPHAN_SKIPPED'), false);
  assert.equal(chainRes.credentialMappings[0].targetFlowNodeId, 'basic_llm_chain');
  await assertAccepted(chainRes.definition, 'n8n chainLlm with model and parser');

  // Auto-prompt chain after chat trigger with Anthropic model
  const autoChain = importN8nWorkflow({
    name: 'Chat Chain',
    nodes: [
      { name: 'Chat', type: '@n8n/n8n-nodes-langchain.chatTrigger', parameters: {} },
      { name: 'Reply Chain', type: '@n8n/n8n-nodes-langchain.chainLlm', parameters: { promptType: 'auto' } },
      {
        name: 'Anthropic Model',
        type: '@n8n/n8n-nodes-langchain.lmChatAnthropic',
        parameters: { model: 'claude-3-5-haiku-20241022', options: { maxTokensToSample: 400, temperature: 0.4 } },
      },
    ],
    connections: {
      Chat: main(['Reply Chain']),
      'Anthropic Model': ai('ai_languageModel', 'Reply Chain'),
    },
  });
  assert.equal(autoChain.ok, true, JSON.stringify(autoChain.report.validation.findings));
  const replyNode = autoChain.definition.nodes.find(n => n.id === 'reply_chain');
  assert.equal(replyNode.type, 'llm');
  assert.equal(replyNode.provider, 'anthropic');
  assert.equal(replyNode.model, 'claude-3-5-haiku-20241022');
  assert.deepEqual(replyNode.input, { $expr: 'trigger.message' });
  assert.equal(replyNode.maxTokens, 400);
  assert.equal('allowedTools' in replyNode, false);
  await assertAccepted(autoChain.definition, 'n8n chainLlm auto prompt');

  // Custom HTTPS baseURL maps to gateway provider
  const gatewayChain = importN8nWorkflow({
    name: 'Gateway Chain',
    nodes: [
      manual,
      { name: 'Chain', type: '@n8n/n8n-nodes-langchain.chainLlm', parameters: { text: 'Summarize' } },
      {
        name: 'Proxy Model',
        type: '@n8n/n8n-nodes-langchain.lmChatOpenAi',
        parameters: { model: 'vendor/model:1', options: { baseURL: 'https://llm-proxy.example.com/v1' } },
      },
    ],
    connections: {
      Start: main(['Chain']),
      'Proxy Model': ai('ai_languageModel', 'Chain'),
    },
  });
  assert.equal(gatewayChain.ok, true, JSON.stringify(gatewayChain.report.validation.findings));
  const gwNode = gatewayChain.definition.nodes.find(n => n.id === 'chain');
  assert.equal(gwNode.provider, 'gateway');
  assert.equal(gwNode.endpointUrl, 'https://llm-proxy.example.com/v1');
  await assertAccepted(gatewayChain.definition, 'n8n chainLlm custom gateway');

  // Unsafe baseURL or raw secret in prompt fails closed without leaking credentials
  const leakyOpenAi = importN8nWorkflow({
    name: 'Leaky OpenAI',
    nodes: [
      manual,
      {
        name: 'Leaky',
        type: '@n8n/n8n-nodes-langchain.openAi',
        parameters: { messages: { values: [{ role: 'user', content: `Call with ${rawSecret}` }] } },
      },
      { name: 'After', type: 'n8n-nodes-base.noOp', parameters: {} },
    ],
    connections: { Start: main(['Leaky']), Leaky: main(['After']) },
  });
  assert.equal(leakyOpenAi.ok, false);
  assert.equal(leakyOpenAi.definition.nodes.find(n => n.id === 'leaky').type, 'noop');
  assert.equal(JSON.stringify(leakyOpenAi.definition).includes(rawSecret), false);
  assert.deepEqual(scanRawSecrets(leakyOpenAi.definition), []);

  const ssrfChain = importN8nWorkflow({
    name: 'SSRF Chain',
    nodes: [
      manual,
      { name: 'Chain', type: '@n8n/n8n-nodes-langchain.chainLlm', parameters: { text: 'Hi' } },
      {
        name: 'Bad Model',
        type: '@n8n/n8n-nodes-langchain.lmChatOpenAi',
        parameters: { model: 'gpt-4o-mini', options: { baseURL: 'http://127.0.0.1:8080/v1' } },
      },
    ],
    connections: { Start: main(['Chain']), 'Bad Model': ai('ai_languageModel', 'Chain') },
  });
  assert.equal(ssrfChain.ok, false);
  assert.ok(ssrfChain.report.validation.findings.some(f => f.rule === 'N8N_LLM_ENDPOINT_UNSUPPORTED'));

  // Untranslatable dynamic expression fails closed
  const badExpr = importN8nWorkflow({
    name: 'Bad Expr',
    nodes: [
      manual,
      {
        name: 'OpenAI Bad Expr',
        type: '@n8n/n8n-nodes-langchain.openAi',
        parameters: { messages: { values: [{ role: 'user', content: '={{ $items("Missing")[0].json.x }}' }] } },
      },
    ],
    connections: { Start: main(['OpenAI Bad Expr']) },
  });
  assert.equal(badExpr.ok, false);
  assert.ok(badExpr.report.validation.findings.some(f => f.rule === 'N8N_LLM_PROMPT_UNSUPPORTED'));
});

test('n8n importer keeps multi-step tool-using LangChain agents mapped to type: "agent"', async () => {
  const agentRes = importN8nWorkflow({
    name: 'Tool Agent',
    nodes: [
      { name: 'Chat', type: '@n8n/n8n-nodes-langchain.chatTrigger', parameters: {} },
      { name: 'Support Agent', type: '@n8n/n8n-nodes-langchain.agent', parameters: { text: 'Check order status' } },
      { name: 'Shopify Tool', type: 'n8n-nodes-base.shopifyTool', parameters: { resource: 'order', operation: 'get' } },
      { name: 'Model', type: '@n8n/n8n-nodes-langchain.lmChatOpenAi', parameters: { model: 'gpt-4o-mini' } },
    ],
    connections: {
      Chat: main(['Support Agent']),
      'Shopify Tool': ai('ai_tool', 'Support Agent'),
      Model: ai('ai_languageModel', 'Support Agent'),
    },
  });
  assert.equal(agentRes.ok, true, JSON.stringify(agentRes.report.validation.findings));
  const agent = agentRes.definition.nodes.find(n => n.id === 'support_agent');
  assert.equal(agent.type, 'agent');
  assert.deepEqual(agent.allowedTools, ['shopify_get_order']);
  const wasm = await validateFlow(agentRes.definition);
  assert.equal(wasm.valid, true, JSON.stringify(wasm.errors));
});
