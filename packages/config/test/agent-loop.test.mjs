import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentLoopIssues, simulateFlowDryRun, validateFlowDefinition } from '../dist/index.js';
import { initKernel } from '../../kernel-wasm/src/index.ts';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const wasmTarget = 'wasm32-unknown-unknown';

function buildKernelWasm() {
  try {
    execFileSync('cargo', ['build', '-p', 'flows-kernel', '--target', wasmTarget, '--release'], { cwd: repoRoot, stdio: 'pipe' });
  } catch (error) {
    if (error.code === 'ENOENT' && process.env.FLOWS_REQUIRE_WASM !== '1') return null;
    throw error;
  }
  return readFileSync(resolve(repoRoot, process.env.CARGO_TARGET_DIR ?? 'target', wasmTarget, 'release/flows_kernel.wasm'));
}

const wasmBytes = buildKernelWasm();
const kernel = wasmBytes ? await initKernel(wasmBytes) : null;
const pin = fill => `sha256:${fill.repeat(64)}`;
const rawToken = ['sk', 'live', '123456789012345678901234'].join('_');

const review = {
  id: 'review',
  type: 'approval',
  ledgerAction: 'commerce.order.refund',
  governedTool: 'orders.refund',
  governedSchemaHash: pin('a'),
  governedArgs: { orderId: { $expr: 'trigger.order_id' }, amountCents: 500 },
  risk: 'high',
  target: { $expr: "concat('order:', trigger.order_id)" },
  subject: { $expr: 'trigger.user_id' },
  expiresInSec: 3600,
  input: { orderId: { $expr: 'trigger.order_id' } },
};

const flow = node => {
  const governed = node.mutationPolicy === 'warrant_required';
  return {
    schema: 'archway.flows.definition.v1',
    title: 'Triage',
    slug: 'triage',
    tenant: { connectProfileSlug: 'shop_a' },
    trigger: { type: 'manual', id: 'start' },
    nodes: governed ? [node, review] : [node],
    edges: governed
      ? [{ from: 'start', port: 'out', to: 'review' }, { from: 'review', port: 'approved', to: 'triage' }]
      : [{ from: 'start', port: 'out', to: 'triage' }],
  };
};

const approvalRef = { $expr: 'steps.review.output.warrant' };

const readOnly = (changes = {}) => ({
  id: 'triage',
  type: 'agent_loop',
  instructions: 'Triage the ticket and summarize it.',
  allowedTools: ['tickets.lookup', 'orders.lookup'],
  maxTurns: 6,
  maxTokens: 8000,
  timeoutMs: 120000,
  ...changes,
});

const warranted = (changes = {}) => readOnly({
  allowedTools: ['tickets.lookup', 'orders.refund'],
  mutationPolicy: 'warrant_required',
  sideEffects: 'non_idempotent',
  idempotencyKey: { $expr: 'steps.review.output.warrant.actionId' },
  warrants: { 'orders.refund': { warrantRef: approvalRef, schemaHash: pin('a') } },
  ...changes,
});

const without = (node, field) => {
  const { [field]: _removed, ...rest } = node;
  return rest;
};

function verdicts(node) {
  const definition = flow(node);
  const results = { ts: validateFlowDefinition(definition).ok, tsStrict: validateFlowDefinition(definition, { strict: true }).ok };
  if (kernel) results.wasm = kernel.validateFlow(definition).valid;
  return results;
}

function assertAccepted(node, label) {
  for (const [engine, ok] of Object.entries(verdicts(node))) assert.equal(ok, true, `${label}: ${engine} must accept`);
}

function assertRejected(node, label) {
  for (const [engine, ok] of Object.entries(verdicts(node))) assert.equal(ok, false, `${label}: ${engine} must reject`);
}

test('the WASM kernel is exercised unless cargo is unavailable', () => {
  assert.ok(kernel || process.env.FLOWS_REQUIRE_WASM !== '1');
});

test('TS and WASM accept valid agent_loop definitions', () => {
  const accepted = {
    'minimal read-only': readOnly(),
    'explicit read_only': readOnly({ mutationPolicy: 'read_only', sideEffects: 'none' }),
    'expression instructions': readOnly({ instructions: { $expr: 'trigger.goal' } }),
    'templated input': readOnly({ input: { ticket: { $expr: 'trigger.ticket_id' }, static: [1, 'two'] } }),
    'stop phrase': readOnly({ stopCondition: 'TRIAGE_COMPLETE' }),
    'stop filter': readOnly({ stopCondition: { op: 'gte', path: 'turn', value: 3 } }),
    'output schema': readOnly({ outputSchema: { type: 'object', required: ['summary'], additionalProperties: false, properties: { summary: { type: 'string', maxLength: 2000 } } } }),
    'warrant required': warranted(),
    'max instruction length': readOnly({ instructions: 'x'.repeat(16000) }),
    'thirty-two tools': readOnly({ allowedTools: Array.from({ length: 32 }, (_, i) => `tool.read_${i}`) }),
  };
  for (const [label, node] of Object.entries(accepted)) assertAccepted(node, label);
  for (const [field, bound] of [['maxTurns', 1], ['maxTurns', 25], ['maxTokens', 512], ['maxTokens', 200000], ['timeoutMs', 1000], ['timeoutMs', 300000]]) {
    assertAccepted(readOnly({ [field]: bound }), `${field}=${bound}`);
  }
});

test('TS and WASM reject missing or out-of-range maxTurns, maxTokens and timeoutMs', () => {
  for (const field of ['maxTurns', 'maxTokens', 'timeoutMs']) {
    assertRejected(without(readOnly(), field), `missing ${field}`);
    for (const bad of [null, '5', 2.5, -1, true]) assertRejected(readOnly({ [field]: bad }), `${field}=${JSON.stringify(bad)}`);
  }
  for (const [field, bad] of [['maxTurns', 0], ['maxTurns', 26], ['maxTokens', 511], ['maxTokens', 200001], ['timeoutMs', 999], ['timeoutMs', 300001]]) {
    assertRejected(readOnly({ [field]: bad }), `${field}=${bad}`);
  }
});

test('TS and WASM reject empty or malformed allowedTools and instructions', () => {
  assertRejected(without(readOnly(), 'allowedTools'), 'missing allowedTools');
  const bad = [[], 'tickets.lookup', [''], ['bad tool'], [42], ['tickets.lookup', 'tickets.lookup'], Array.from({ length: 33 }, (_, i) => `tool.read_${i}`)];
  for (const allowedTools of bad) assertRejected(readOnly({ allowedTools }), `allowedTools=${JSON.stringify(allowedTools).slice(0, 60)}`);
  assertRejected(without(readOnly(), 'instructions'), 'missing instructions');
  for (const instructions of ['', ' \t\n', 'x'.repeat(16001), 7, { $expr: 'trigger.goal', extra: true }, { $expr: 'not a valid expression (' }]) {
    assertRejected(readOnly({ instructions }), `instructions=${JSON.stringify(instructions).slice(0, 60)}`);
  }
});

test('TS and WASM reject warrant_required loops without warrants, sideEffects or a dynamic idempotencyKey', () => {
  assertRejected(without(warranted(), 'warrants'), 'missing warrants');
  assertRejected(warranted({ warrants: {} }), 'empty warrants');
  assertRejected(without(warranted(), 'sideEffects'), 'missing sideEffects');
  assertRejected(warranted({ sideEffects: 'none' }), 'sideEffects none');
  assertRejected(without(warranted(), 'idempotencyKey'), 'missing idempotencyKey');
  assertRejected(warranted({ idempotencyKey: 'literal' }), 'literal idempotencyKey');
  const ref = approvalRef;
  const badWarrants = [
    { 'orders.cancel': { warrantRef: ref, schemaHash: pin('a') } },
    { 'orders.refund': { warrantRef: ref } },
    { 'orders.refund': { schemaHash: pin('a') } },
    { 'orders.refund': { warrantRef: '', schemaHash: pin('a') } },
    { 'orders.refund': { warrantRef: ref, schemaHash: 'sha256:abc' } },
    { 'orders.refund': { warrantRef: ref, schemaHash: pin('A') } },
    { 'orders.refund': { warrantRef: ref, schemaHash: pin('a'), extra: 1 } },
    [{ warrantRef: ref, schemaHash: pin('a') }],
  ];
  for (const warrants of badWarrants) assertRejected(warranted({ warrants }), `warrants=${JSON.stringify(warrants).slice(0, 80)}`);
  assertRejected(readOnly({ mutationPolicy: 'always' }), 'unknown mutationPolicy');
  assertRejected(readOnly({ mutationPolicy: null }), 'null mutationPolicy');
  assertRejected(readOnly({ sideEffects: 'non_idempotent', idempotencyKey: { $expr: 'trigger.event_id' } }), 'read_only with non_idempotent');
  assertRejected(readOnly({ warrants: warranted().warrants }), 'read_only with warrants');
});

test('TS and WASM require warrantRef to name an upstream approval warrant', () => {
  const badRefs = [
    'steps.review.output.warrant',
    'approval-step',
    { $expr: 'trigger.warrant' },
    { $expr: 'steps.review.output' },
    { $expr: 'steps.review.output.warrant.actionId' },
    { $expr: 'steps.review.output.decision' },
    { $expr: 'steps.missing.output.warrant' },
    { $expr: 'steps.triage.output.warrant' },
    { $expr: 'coalesce(steps.review.output.warrant, trigger.warrant)' },
    { $expr: ' steps.review.output.warrant' },
  ];
  for (const warrantRef of badRefs) {
    assertRejected(warranted({ warrants: { 'orders.refund': { warrantRef, schemaHash: pin('a') } } }), `warrantRef=${JSON.stringify(warrantRef)}`);
  }
  const detached = flow(warranted());
  detached.edges = [{ from: 'start', port: 'out', to: 'triage' }, { from: 'start', port: 'out', to: 'review' }];
  assert.equal(validateFlowDefinition(detached).ok, false);
  if (kernel) assert.equal(kernel.validateFlow(detached).valid, false);
  assert.deepEqual(agentLoopIssues(warranted(), new Map([['review', review]])), []);
  assert.deepEqual(agentLoopIssues(warranted()).map(issue => issue.field), ['warrants']);
  assert.deepEqual(agentLoopIssues(warranted(), new Map([['other', { ...review, id: 'other' }]])).map(issue => issue.field), ['warrants']);
});

test('TS and WASM resolve approvals declared inside a graph-form for_each body', () => {
  const host = body => ({
    schema: 'archway.flows.definition.v1',
    title: 'Triage',
    slug: 'triage',
    tenant: { connectProfileSlug: 'shop_a' },
    trigger: { type: 'manual', id: 'start' },
    nodes: [{ id: 'each', type: 'for_each', items: { $expr: 'trigger.tickets' }, maxItems: 5, body }],
    edges: [{ from: 'start', port: 'out', to: 'each' }],
  });
  const edges = [{ from: 'review', port: 'approved', to: 'triage' }];
  const engines = definition => {
    const results = { ts: validateFlowDefinition(definition).ok, tsStrict: validateFlowDefinition(definition, { strict: true }).ok };
    if (kernel) results.wasm = kernel.validateFlow(definition).valid;
    return results;
  };
  const perItemKey = { $expr: "concat(steps.review.output.warrant.actionId, ':', loop.index)" };
  const graphForm = host({ nodes: [review, warranted({ idempotencyKey: perItemKey })], edges, entry: 'review' });
  for (const [engine, ok] of Object.entries(engines(graphForm))) assert.equal(ok, true, `graph-form body: ${engine} must accept`);
  const detached = host({
    nodes: [review, warranted({ warrants: { 'orders.refund': { warrantRef: { $expr: 'steps.missing.output.warrant' }, schemaHash: pin('a') } } })],
    edges,
    entry: 'review',
  });
  for (const [engine, ok] of Object.entries(engines(detached))) assert.equal(ok, false, `unknown approval: ${engine} must reject`);
});

test('TS and WASM scope warrant approvals to the node list that encloses the agent_loop', () => {
  const host = body => ({
    schema: 'archway.flows.definition.v1',
    title: 'Triage',
    slug: 'triage',
    tenant: { connectProfileSlug: 'shop_a' },
    trigger: { type: 'manual', id: 'start' },
    nodes: [review, { id: 'each', type: 'for_each', items: { $expr: 'trigger.tickets' }, maxItems: 5, body }],
    edges: [{ from: 'start', port: 'out', to: 'review' }, { from: 'review', port: 'approved', to: 'each' }],
  });
  const warrantFindings = definition => validateFlowDefinition(definition).findings.filter(finding => finding.rule === 'R08_AGENT_LOOP_BOUNDS' && finding.path.endsWith('.warrants'));
  const warrantErrors = definition => kernel.validateFlow(definition).errors.filter(issue => issue.code === 'INVALID_AGENT_LOOP' && issue.path.endsWith('.warrants'));

  const outer = { 'graph body': host({ nodes: [warranted()], entry: 'triage' }), 'list body': host([warranted()]) };
  for (const [label, definition] of Object.entries(outer)) {
    assert.equal(validateFlowDefinition(definition).ok, false, `${label}: ts must reject`);
    assert.equal(validateFlowDefinition(definition, { strict: true }).ok, false, `${label}: tsStrict must reject`);
    assert.equal(warrantFindings(definition).length, 1, `${label}: ts must name the warrants`);
    if (kernel) {
      assert.equal(kernel.validateFlow(definition).valid, false, `${label}: wasm must reject`);
      assert.equal(warrantErrors(definition).length, 1, `${label}: wasm must name the warrants`);
    }
  }

  const gate = { ...review, id: 'gate' };
  const local = warranted({
    idempotencyKey: { $expr: "concat(steps.gate.output.warrant.actionId, ':', loop.index)" },
    warrants: { 'orders.refund': { warrantRef: { $expr: 'steps.gate.output.warrant' }, schemaHash: pin('a') } },
  });
  const inner = host({ nodes: [gate, local], edges: [{ from: 'gate', port: 'approved', to: 'triage' }], entry: 'gate' });
  assert.deepEqual(warrantFindings(inner), []);
  if (kernel) assert.deepEqual(warrantErrors(inner), []);
});

const loopHost = body => ({
  schema: 'archway.flows.definition.v1',
  title: 'Triage',
  slug: 'triage',
  tenant: { connectProfileSlug: 'shop_a' },
  trigger: { type: 'manual', id: 'start' },
  nodes: [{ id: 'each', type: 'for_each', items: { $expr: 'trigger.tickets' }, maxItems: 5, body }],
  edges: [{ from: 'start', port: 'out', to: 'each' }],
});

const gatedBody = key => ({
  nodes: [review, warranted({ idempotencyKey: { $expr: key } })],
  edges: [{ from: 'review', port: 'approved', to: 'triage' }],
  entry: 'review',
});

const nestedGatedBody = key => ({
  nodes: [{ id: 'lines', type: 'for_each', items: { $expr: 'loop.item.lines' }, maxItems: 5, body: gatedBody(key) }],
  entry: 'lines',
});

const keyFindings = definition =>
  validateFlowDefinition(definition, { strict: true }).findings
    .filter(finding => finding.path.endsWith('.idempotencyKey'))
    .map(finding => [finding.rule, finding.message]);

const keyErrors = definition =>
  kernel.validateFlow(definition).errors
    .filter(issue => issue.path.endsWith('.idempotencyKey'))
    .map(issue => [issue.code, issue.message]);

test('TS and WASM require per-item identity from warranted agent loops inside for_each', () => {
  const direct = [
    'LOOP_INVARIANT_IDEMPOTENCY_KEY',
    "Warranted agent loop mutation inside a for_each loop must include per-item identity (such as concat(trigger.event_id, ':', loop.item.id) or concat(trigger.event_id, ':', loop.index)) in idempotencyKey.",
  ];
  const nested = [
    'NESTED_LOOP_IDEMPOTENCY_KEY',
    "Warranted agent loop mutation inside nested for_each loops must include a globally unique per-item field (such as concat(trigger.event_id, ':', loop.item.id)) because inner loop.index resets per outer iteration.",
  ];
  const rejected = {
    'static key in a for_each': [loopHost(gatedBody('trigger.event_id')), direct],
    'static key in nested for_each': [loopHost(nestedGatedBody('trigger.event_id')), nested],
    'loop.index in nested for_each': [loopHost(nestedGatedBody("concat(trigger.event_id, ':', loop.index)")), nested],
  };
  for (const [label, [definition, expected]] of Object.entries(rejected)) {
    assert.equal(validateFlowDefinition(definition, { strict: true }).ok, false, `${label}: tsStrict must reject`);
    assert.deepEqual(keyFindings(definition), [expected], `${label}: tsStrict finding`);
    if (kernel) {
      assert.equal(kernel.validateFlow(definition).valid, false, `${label}: wasm must reject`);
      assert.deepEqual(keyErrors(definition), [expected], `${label}: wasm error`);
    }
  }
  const accepted = {
    'loop.index in a for_each': loopHost(gatedBody("concat(trigger.event_id, ':', loop.index)")),
    'loop.item.id in a for_each': loopHost(gatedBody("concat(trigger.event_id, ':', loop.item.id)")),
    'loop.item.id in nested for_each': loopHost(nestedGatedBody("concat(trigger.event_id, ':', loop.item.id)")),
    'read_only loop in a for_each': loopHost([readOnly()]),
  };
  for (const [label, definition] of Object.entries(accepted)) {
    assert.equal(validateFlowDefinition(definition, { strict: true }).ok, true, `${label}: tsStrict must accept`);
    if (kernel) assert.equal(kernel.validateFlow(definition).valid, true, `${label}: wasm must accept`);
  }
  assertAccepted(warranted({ idempotencyKey: { $expr: 'trigger.event_id' } }), 'static key outside any loop');
});

test('TS and WASM reject raw secrets anywhere in an agent_loop', () => {
  assertRejected(readOnly({ instructions: `Authenticate with ${rawToken}` }), 'secret in instructions');
  assertRejected(readOnly({ input: { note: rawToken } }), 'secret in input');
  assertRejected(readOnly({ stopCondition: rawToken }), 'secret in stop phrase');
  assertRejected(warranted({ warrants: { 'orders.refund': { warrantRef: rawToken, schemaHash: pin('a') } } }), 'secret in warrantRef');
  const finding = validateFlowDefinition(flow(readOnly({ instructions: `Authenticate with ${rawToken}` }))).findings[0];
  assert.equal(finding.rule, 'R10_NO_RAW_SECRETS');
  assert.ok(!JSON.stringify(finding).includes(rawToken));
});

test('TS and WASM reject an invalid outputSchema or stopCondition', () => {
  const badSchemas = [
    {},
    { type: 'string' },
    { type: 'object' },
    { type: 'object', properties: { a: { type: 'string', pattern: '(a+)+$' } } },
    { type: 'object', properties: { a: { $ref: '#/defs/a' } } },
    { type: 'object', properties: { a: { type: 'decimal' } } },
    [],
    null,
  ];
  for (const outputSchema of badSchemas) assertRejected(readOnly({ outputSchema }), `outputSchema=${JSON.stringify(outputSchema)}`);
  for (const stopCondition of ['', '  ', 'x'.repeat(257), { op: 'matches' }, 7]) {
    assertRejected(readOnly({ stopCondition }), `stopCondition=${JSON.stringify(stopCondition).slice(0, 40)}`);
  }
});

test('findings name the offending agent_loop field in both engines', () => {
  const definition = flow(readOnly({ maxTurns: 26, maxTokens: 10, timeoutMs: 5 }));
  const tsPaths = validateFlowDefinition(definition).findings.filter(f => f.rule === 'R08_AGENT_LOOP_BOUNDS').map(f => f.path).sort();
  assert.deepEqual(tsPaths, ['$.nodes.0.maxTokens', '$.nodes.0.maxTurns', '$.nodes.0.timeoutMs']);
  assert.deepEqual(agentLoopIssues(readOnly()).length, 0);
  if (!kernel) return;
  const wasmPaths = kernel.validateFlow(definition).errors.filter(e => e.code === 'INVALID_AGENT_LOOP').map(e => e.path).sort();
  assert.deepEqual(wasmPaths, ['nodes[0].maxTokens', 'nodes[0].maxTurns', 'nodes[0].timeoutMs']);
});

test('dry run treats agent_loop as an external step and performs no model or tool call', async () => {
  const result = await simulateFlowDryRun(flow(warranted()), { triggerPayload: { event_id: 'evt_1', order_id: 'ord_1', user_id: 'user_1' } });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.finalStatus, 'succeeded');
  assert.equal(result.executedExternalWrites, 0);
  assert.equal(result.executedReadOnlyHooks, 0);
  const triage = result.steps.find(step => step.nodeId === 'triage');
  assert.equal(triage.type, 'agent_loop');
  assert.equal(triage.status, 'succeeded');
  assert.equal(triage.skippedWrite, true);
  assert.deepEqual(triage.output, {
    dryRun: true, skippedWrite: true, nodeId: 'triage', status: 'completed', output: null,
    turnsUsed: 0, totalTokens: 0, toolCalls: [], transcriptSha256: null, args: {},
  });
});

const edgeDefinedLoop = (nodes, edges) => ({
  schema: 'archway.flows.definition.v1',
  title: 'Triage',
  slug: 'triage',
  tenant: { connectProfileSlug: 'shop_a' },
  trigger: { type: 'manual', id: 'start' },
  nodes,
  edges,
});

const perItemKeyFor = step => ({ $expr: `concat(steps.${step}.output.warrant.actionId, ':', loop.index)` });

test('TS and WASM scope warrant approvals to an edge-defined for_each item subgraph', () => {
  const each = { id: 'each', type: 'for_each', items: { $expr: 'trigger.tickets' }, maxItems: 5 };
  const beforeLoop = edgeDefinedLoop(
    [review, each, warranted({ idempotencyKey: perItemKeyFor('review') })],
    [
      { from: 'start', port: 'out', to: 'review' },
      { from: 'review', port: 'approved', to: 'each' },
      { from: 'each', port: 'item', to: 'triage' },
    ],
  );
  assert.equal(validateFlowDefinition(beforeLoop).ok, false, 'ts must reject a pre-loop approval');
  assert.equal(validateFlowDefinition(beforeLoop, { strict: true }).ok, false, 'tsStrict must reject a pre-loop approval');
  assert.equal(
    validateFlowDefinition(beforeLoop).findings.filter(f => f.rule === 'R08_AGENT_LOOP_BOUNDS' && f.path.endsWith('.warrants')).length,
    1,
    'ts must name the warrants',
  );
  if (kernel) {
    assert.equal(kernel.validateFlow(beforeLoop).valid, false, 'wasm must reject a pre-loop approval');
    assert.equal(
      kernel.validateFlow(beforeLoop).errors.filter(e => e.code === 'INVALID_AGENT_LOOP' && e.path.endsWith('.warrants')).length,
      1,
      'wasm must name the warrants',
    );
  }

  const inside = edgeDefinedLoop(
    [
      each,
      { ...review, id: 'gate' },
      warranted({
        idempotencyKey: perItemKeyFor('gate'),
        warrants: { 'orders.refund': { warrantRef: { $expr: 'steps.gate.output.warrant' }, schemaHash: pin('a') } },
      }),
    ],
    [
      { from: 'start', port: 'out', to: 'each' },
      { from: 'each', port: 'item', to: 'gate' },
      { from: 'gate', port: 'approved', to: 'triage' },
    ],
  );
  const strictInside = validateFlowDefinition(inside, { strict: true });
  assert.equal(strictInside.ok, true, `tsStrict must accept an in-loop approval: ${JSON.stringify(strictInside.findings)}`);
  assert.equal(validateFlowDefinition(inside).ok, true, 'ts must accept an in-loop approval');
  if (kernel) assert.equal(kernel.validateFlow(inside).valid, true, 'wasm must accept an in-loop approval');
});

test('TS and WASM reject approvals in a for_each body with no explicit edges', () => {
  const key = perItemKeyFor('review');
  const bodies = {
    'sequence body': [loopHost([review, warranted({ idempotencyKey: key })]), '$.nodes.0.body.0'],
    'graph body without edges': [
      loopHost({ nodes: [review, warranted({ idempotencyKey: key })], entry: 'review' }),
      '$.nodes.0.body.nodes.0',
    ],
  };
  for (const [label, [definition, path]] of Object.entries(bodies)) {
    for (const options of [undefined, { strict: true }]) {
      const result = validateFlowDefinition(definition, options);
      assert.equal(result.ok, false, `${label}: ts must reject`);
      assert.ok(
        result.findings.some(f => f.rule === 'INVALID_APPROVAL_SCOPE' && f.path === path),
        `${label}: ts must name the approval: ${JSON.stringify(result.findings)}`,
      );
    }
    if (kernel) assert.equal(kernel.validateFlow(definition).valid, false, `${label}: wasm must reject`);
  }

  const graphForm = loopHost({
    nodes: [review, warranted({ idempotencyKey: key })],
    edges: [{ from: 'review', port: 'approved', to: 'triage' }],
    entry: 'review',
  });
  const strictGraph = validateFlowDefinition(graphForm, { strict: true });
  assert.equal(strictGraph.ok, true, `graph body with an approved edge must pass: ${JSON.stringify(strictGraph.findings)}`);
  if (kernel) assert.equal(kernel.validateFlow(graphForm).valid, true, 'wasm must accept the explicit approved edge');
});

test('default-mode validation and dry run reject a static key on a warranted loop inside for_each', async () => {
  const definition = loopHost(gatedBody('trigger.event_id'));
  const result = validateFlowDefinition(definition);
  assert.equal(result.ok, false, 'default-mode ts must reject');
  assert.deepEqual(
    result.findings.filter(f => f.path.endsWith('.idempotencyKey')).map(f => [f.rule, f.message]),
    [[
      'LOOP_INVARIANT_IDEMPOTENCY_KEY',
      "Warranted agent loop mutation inside a for_each loop must include per-item identity (such as concat(trigger.event_id, ':', loop.item.id) or concat(trigger.event_id, ':', loop.index)) in idempotencyKey.",
    ]],
  );
  const simulated = await simulateFlowDryRun(definition, {
    triggerPayload: { event_id: 'evt_1', order_id: 'ord_1', user_id: 'user_1', tickets: [{ id: 't1' }] },
  });
  assert.equal(simulated.ok, false, 'default-mode dry run must refuse to run');
  assert.equal(simulated.error, 'Invalid flow definition');
  assert.equal(simulated.validation.ok, false);
  assert.equal(validateFlowDefinition(loopHost(gatedBody("concat(trigger.event_id, ':', loop.index)"))).ok, true);
});

test('TS and WASM reject a warrant that contradicts the approval governed binding', () => {
  const mismatchedTool = flow(warranted());
  mismatchedTool.nodes[1] = { ...review, governedTool: 'orders.cancel' };
  const mismatchedHash = flow(warranted());
  mismatchedHash.nodes[1] = { ...review, governedSchemaHash: pin('b') };
  for (const [label, definition] of Object.entries({ governedTool: mismatchedTool, governedSchemaHash: mismatchedHash })) {
    for (const options of [undefined, { strict: true }]) {
      const result = validateFlowDefinition(definition, options);
      assert.equal(result.ok, false, `${label}: ts must reject`);
      assert.ok(
        result.findings.some(f => f.rule === 'R08_AGENT_LOOP_BOUNDS' && f.path === '$.nodes.0.warrants'),
        `${label}: ts must name the warrants: ${JSON.stringify(result.findings)}`,
      );
    }
    if (kernel) {
      assert.equal(kernel.validateFlow(definition).valid, false, `${label}: wasm must reject`);
      assert.ok(
        kernel.validateFlow(definition).errors.some(e => e.code === 'INVALID_AGENT_LOOP' && e.path === 'nodes[0].warrants'),
        `${label}: wasm must name the warrants`,
      );
    }
  }
});

test('TS and WASM cap outputSchema patterns at 256 UTF-8 bytes, not UTF-16 units', () => {
  const over = 'é'.repeat(129);
  const within = 'é'.repeat(128);
  assert.equal(over.length, 129);
  assert.equal(new TextEncoder().encode(over).byteLength, 258);
  assert.equal(new TextEncoder().encode(within).byteLength, 256);
  const schemaFor = pattern => ({
    type: 'object',
    additionalProperties: false,
    required: ['a'],
    properties: { a: { type: 'string', pattern } },
  });
  assertRejected(readOnly({ outputSchema: schemaFor(over) }), '258-byte multibyte pattern');
  assertAccepted(readOnly({ outputSchema: schemaFor(within) }), '256-byte multibyte pattern');
});

test('the published JSON Schema admits only an expression for a warranted idempotencyKey and warrantRef', () => {
  const schema = JSON.parse(readFileSync(resolve(repoRoot, 'schemas/flow-definition.v1.schema.json'), 'utf8'));
  const governed = schema.$defs.agentLoop.then;
  assert.deepEqual(governed.required, ['warrants', 'sideEffects', 'idempotencyKey']);
  assert.deepEqual(governed.properties.idempotencyKey, { $ref: '#/$defs/expr' });
  assert.deepEqual(schema.$defs.expr, {
    type: 'object',
    required: ['$expr'],
    additionalProperties: false,
    properties: { $expr: { type: 'string', minLength: 1, maxLength: 2048 } },
  });
  assert.deepEqual(schema.$defs.agentLoop.properties.warrants.additionalProperties.properties.warrantRef, { $ref: '#/$defs/approvalWarrantRef' });
  assert.equal(schema.$defs.approvalWarrantRef.allOf[0].$ref, '#/$defs/expr');
  const warrantRefPattern = new RegExp(schema.$defs.approvalWarrantRef.allOf[1].properties.$expr.pattern);
  assert.ok(warrantRefPattern.test('steps.review.output.warrant'));
  assert.ok(!warrantRefPattern.test('steps.review.output.warrant.actionId'));
  assert.ok(!warrantRefPattern.test('trigger.warrant'));
  for (const idempotencyKey of ['literal', null, { actionId: 'a' }, ['a']]) {
    assertRejected(warranted({ idempotencyKey }), `idempotencyKey=${JSON.stringify(idempotencyKey)}`);
  }
});

test('TS and WASM keep a legacy approval and http_request sequence body valid', () => {
  const http = { id: 'notify', type: 'http_request', method: 'GET', url: 'https://api.example.com/notify', sideEffects: 'none' };
  const bodies = {
    'sequence body': [review, http],
    'graph body without edges': { nodes: [review, http], entry: 'review' },
  };
  for (const [label, body] of Object.entries(bodies)) {
    const definition = loopHost(body);
    for (const options of [undefined, { strict: true }]) {
      const result = validateFlowDefinition(definition, options);
      assert.ok(
        !result.findings.some(f => f.rule === 'INVALID_APPROVAL_SCOPE'),
        `${label}: ts must not flag the legacy approval: ${JSON.stringify(result.findings)}`,
      );
    }
    if (kernel) {
      assert.equal(
        kernel.validateFlow(definition).errors.some(issue => issue.code === 'INVALID_APPROVAL_SCOPE'),
        false,
        `${label}: wasm must not flag the legacy approval`,
      );
    }
  }
});

test('TS and WASM reject the same tool output, temperature and unicode whitespace values', () => {
  for (const maxToolOutputBytes of [1, 524_288]) assertAccepted(readOnly({ maxToolOutputBytes }), `maxToolOutputBytes=${maxToolOutputBytes}`);
  for (const temperature of [0, 1.5, 2]) assertAccepted(readOnly({ temperature }), `temperature=${temperature}`);
  for (const maxToolOutputBytes of [0, 524_289, -1, 1.5, '9', null]) {
    assertRejected(readOnly({ maxToolOutputBytes }), `maxToolOutputBytes=${JSON.stringify(maxToolOutputBytes)}`);
  }
  for (const temperature of [-0.1, 2.01, '0.5', null]) {
    assertRejected(readOnly({ temperature }), `temperature=${JSON.stringify(temperature)}`);
  }
  assertRejected(readOnly({ instructions: '\u00a0' }), 'NBSP-only instructions');
  assertRejected(readOnly({ instructions: ' \u2003\u00a0 ' }), 'unicode-space-only instructions');
  assertRejected(readOnly({ stopCondition: '\u00a0' }), 'NBSP-only stop phrase');
  assertAccepted(readOnly({ instructions: '\u00a0triage\u00a0' }), 'padded instructions');
  assert.deepEqual(
    agentLoopIssues(readOnly({ maxToolOutputBytes: 0, temperature: 3 })).map(issue => issue.field),
    ['maxToolOutputBytes', 'temperature'],
  );
  assert.deepEqual(agentLoopIssues(readOnly({ temperature: Number.NaN })).map(issue => issue.field), ['temperature']);
  assert.deepEqual(
    agentLoopIssues(readOnly({ temperature: Number.POSITIVE_INFINITY })).map(issue => issue.field),
    ['temperature'],
  );
});

test('agent_loop accepts llm.maxTokens when node.maxTokens is omitted and rejects invalid or duplicate bounds', () => {
  const { maxTokens: _omitted, ...baseWithoutMax } = readOnly();
  const baseLlm = { provider: 'openai', model: 'gpt-4o-mini', credentialRef: 'connect:shop_a/openai_key' };
  const withLlmTokens = { ...baseWithoutMax, llm: { ...baseLlm, maxTokens: 4096 } };
  assert.deepEqual(agentLoopIssues(withLlmTokens), []);
  assert.equal(validateFlowDefinition(flow(withLlmTokens), { strict: true }).ok, true);

  const tooLowLlmTokens = { ...baseWithoutMax, llm: { ...baseLlm, maxTokens: 256 } };
  const lowValidation = validateFlowDefinition(flow(tooLowLlmTokens), { strict: true });
  assert.equal(lowValidation.ok, false);
  assert.ok(lowValidation.findings.some(f => f.path.includes('maxTokens')));

  const duplicateTokens = readOnly({ maxTokens: 2048, llm: { ...baseLlm, maxTokens: 4096 } });
  const dupValidation = validateFlowDefinition(flow(duplicateTokens), { strict: true });
  assert.equal(dupValidation.ok, false);
  assert.ok(dupValidation.findings.some(f => f.rule === 'INVALID_LLM_CONFIG'));
});
