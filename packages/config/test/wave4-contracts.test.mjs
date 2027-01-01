import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultFileTransformOutputMode,
  isBlobRef,
  isLlmNodeConfig,
  isNodeRunMode,
  isReentryPolicy,
  resolveReentryPolicy,
  resolveRunMode,
  simulateFlowDryRun,
  validateFlowDefinition,
  validateWave4Contracts,
} from '../dist/index.js';
import {
  agentLoop, blob, fileNode, gateway, kernel, kernelCodes, llm, put, trig, withNode, withTrigger,
} from './wave4-fixtures.mjs';

const putNode = put;

const accepted = [
  ['reentry always', withTrigger({ type: 'manual', id: 'start', reentryPolicy: 'always' })],
  ['reentry once', withTrigger({ type: 'manual', id: 'start', reentryPolicy: 'once' })],
  ['reentry cooldown min', withTrigger({ type: 'manual', id: 'start', reentryPolicy: { kind: 'cooldown', seconds: 60 } })],
  ['reentry cooldown max', withTrigger({ type: 'manual', id: 'start', reentryPolicy: { kind: 'cooldown', seconds: 31_536_000 } })],
  ['reentry omitted', withTrigger({ type: 'manual', id: 'start' })],
  ['runMode live', withNode({ id: 'a', type: 'noop', runMode: 'live' })],
  ['runMode manual', withNode({ id: 'a', type: 'noop', runMode: 'manual' })],
  ['runMode draft', withNode({ id: 'a', type: 'noop', runMode: 'draft' })],
  ['runMode in for_each body', withNode({ id: 'a', type: 'for_each', items: { $expr: 'trigger.items' }, body: [{ id: 'b', type: 'noop', runMode: 'draft' }] })],
  ['email minimal', withTrigger({ type: 'email', id: 'start' })],
  ['email full', trig({ toAddressPattern: 'orders@inbound.example.com', fromAllowlist: ['@vendor.example', 'ops@vendor.example'], includeAttachments: false, maxAttachmentBytes: 26_214_400, reentryPolicy: 'once' })],
  ['file csv_parse expr', withNode(fileNode({ outputMode: 'json', options: { delimiter: ';', sheetName: 'S', headers: ['a'], maxRows: 10 }, maxInputBytes: 1, maxOutputBytes: 52_428_800 }))],
  ['file source blob', withNode(fileNode({ source: blob() }))],
  ['file blob_fetch', withNode({ id: 'a', type: 'file_transform', operation: 'blob_fetch', url: 'https://files.example.com/a.csv', credentialRef: 'connect:shop_a/files_key' })],
  ['file blob_put', withNode({ id: 'a', type: 'file_transform', operation: 'blob_put', source: blob(), url: { $expr: 'trigger.upload_url' }, outputMode: 'blob', idempotencyKey: { $expr: "concat('put:', trigger.event_id)" }, options: { contentType: 'text/csv', filename: 'out.csv' } })],
  ['llm absent', withNode((({ llm: _omitted, ...rest }) => rest)(agentLoop(llm())))],
  ['llm minimal', withNode(agentLoop(llm()))],
  ['llm gateway full', gateway({ systemPrompt: 'Be brief.', maxTokens: 128_000, maxCostUsd: 50, temperature: 2, responseSchema: { type: 'object', properties: { a: { type: 'string' } } } })],
  ['llm on agent', withNode({ id: 'a', type: 'agent', allowedTools: ['t'], maxSteps: 3, timeoutMs: 1000, outputSchema: { type: 'object' }, llm: llm() })],
];

const rejected = [
  ['INVALID_REENTRY_POLICY', 'reentry unknown string', withTrigger({ type: 'manual', id: 'start', reentryPolicy: 'sometimes' })],
  ['INVALID_REENTRY_POLICY', 'reentry number', withTrigger({ type: 'manual', id: 'start', reentryPolicy: 7 })],
  ['INVALID_REENTRY_POLICY', 'reentry null', withTrigger({ type: 'manual', id: 'start', reentryPolicy: null })],
  ['INVALID_REENTRY_POLICY', 'cooldown below min', withTrigger({ type: 'manual', id: 'start', reentryPolicy: { kind: 'cooldown', seconds: 59 } })],
  ['INVALID_REENTRY_POLICY', 'cooldown above max', withTrigger({ type: 'manual', id: 'start', reentryPolicy: { kind: 'cooldown', seconds: 31_536_001 } })],
  ['INVALID_REENTRY_POLICY', 'cooldown fractional', withTrigger({ type: 'manual', id: 'start', reentryPolicy: { kind: 'cooldown', seconds: 90.5 } })],
  ['INVALID_REENTRY_POLICY', 'cooldown string seconds', withTrigger({ type: 'manual', id: 'start', reentryPolicy: { kind: 'cooldown', seconds: '90' } })],
  ['INVALID_REENTRY_POLICY', 'cooldown missing seconds', withTrigger({ type: 'manual', id: 'start', reentryPolicy: { kind: 'cooldown' } })],
  ['INVALID_REENTRY_POLICY', 'cooldown unknown key', withTrigger({ type: 'manual', id: 'start', reentryPolicy: { kind: 'cooldown', seconds: 90, extra: true } })],
  ['INVALID_REENTRY_POLICY', 'wrong kind', withTrigger({ type: 'manual', id: 'start', reentryPolicy: { kind: 'once', seconds: 90 } })],
  ['INVALID_RUN_MODE', 'runMode unknown', withNode({ id: 'a', type: 'noop', runMode: 'paused' })],
  ['INVALID_RUN_MODE', 'runMode number', withNode({ id: 'a', type: 'noop', runMode: 1 })],
  ['INVALID_RUN_MODE', 'runMode null', withNode({ id: 'a', type: 'noop', runMode: null })],
  ['INVALID_RUN_MODE', 'runMode array', withNode({ id: 'a', type: 'noop', runMode: ['live'] })],
  ['INVALID_EMAIL_TRIGGER', 'email empty pattern', trig({ toAddressPattern: '' })],
  ['INVALID_EMAIL_TRIGGER', 'email spaced pattern', trig({ toAddressPattern: 'has space' })],
  ['INVALID_EMAIL_TRIGGER', 'email empty allowlist', trig({ fromAllowlist: [] })],
  ['INVALID_EMAIL_TRIGGER', 'email allowlist no at', trig({ fromAllowlist: ['no-at-sign'] })],
  ['INVALID_EMAIL_TRIGGER', 'email allowlist string', trig({ fromAllowlist: 'ops@vendor.example' })],
  ['INVALID_EMAIL_TRIGGER', 'email includeAttachments string', trig({ includeAttachments: 'yes' })],
  ['INVALID_EMAIL_TRIGGER', 'email attachment bytes zero', trig({ maxAttachmentBytes: 0 })],
  ['INVALID_EMAIL_TRIGGER', 'email attachment bytes over', trig({ maxAttachmentBytes: 26_214_401 })],
  ['INVALID_FILE_TRANSFORM', 'file unknown operation', withNode(fileNode({ operation: 'zip_extract' }))],
  ['INVALID_FILE_TRANSFORM', 'file null operation', withNode(fileNode({ operation: null }))],
  ['INVALID_FILE_TRANSFORM', 'file null source', withNode(fileNode({ source: null }))],
  ['INVALID_FILE_TRANSFORM', 'file uppercase sha', withNode(fileNode({ source: blob({ sha256: 'A'.repeat(64) }) }))],
  ['INVALID_FILE_TRANSFORM', 'file short sha', withNode(fileNode({ source: blob({ sha256: 'a'.repeat(63) }) }))],
  ['INVALID_FILE_TRANSFORM', 'file bad mime', withNode(fileNode({ source: blob({ contentType: 'text csv' }) }))],
  ['INVALID_FILE_TRANSFORM', 'file long mime', withNode(fileNode({ source: blob({ contentType: `text/${'a'.repeat(125)}` }) }))],
  ['INVALID_FILE_TRANSFORM', 'file blob bytes over', withNode(fileNode({ source: blob({ bytes: 52_428_801 }) }))],
  ['INVALID_FILE_TRANSFORM', 'file blob bytes negative', withNode(fileNode({ source: blob({ bytes: -1 }) }))],
  ['INVALID_FILE_TRANSFORM', 'file blob bytes fractional', withNode(fileNode({ source: blob({ bytes: 1.5 }) }))],
  ['INVALID_FILE_TRANSFORM', 'file filename separator', withNode(fileNode({ source: blob({ filename: 'a/b.csv' }) }))],
  ['INVALID_FILE_TRANSFORM', 'file filename backslash', withNode(fileNode({ source: blob({ filename: 'a\\b.csv' }) }))],
  ['INVALID_FILE_TRANSFORM', 'file filename control', withNode(fileNode({ source: blob({ filename: 'a\nb.csv' }) }))],
  ['INVALID_FILE_TRANSFORM', 'file filename long', withNode(fileNode({ source: blob({ filename: 'a'.repeat(256) }) }))],
  ['INVALID_FILE_TRANSFORM', 'file blob extra key', withNode(fileNode({ source: blob({ extra: 1 }) }))],
  ['INVALID_FILE_TRANSFORM', 'file malformed expr', withNode(fileNode({ source: { $expr: 'trigger.a', other: 1 } }))],
  ['INVALID_FILE_TRANSFORM', 'file missing source', withNode({ id: 'a', type: 'file_transform', operation: 'csv_parse' })],
  ['INVALID_FILE_TRANSFORM', 'file url on parse', withNode(fileNode({ url: 'https://files.example.com/a.csv' }))],
  ['INVALID_FILE_TRANSFORM', 'file credentialRef on parse', withNode(fileNode({ credentialRef: 'connect:shop_a/files_key' }))],
  ['INVALID_FILE_TRANSFORM', 'file unknown option', withNode(fileNode({ options: { unknown: 1 } }))],
  ['INVALID_FILE_TRANSFORM', 'file long delimiter', withNode(fileNode({ options: { delimiter: ',,' } }))],
  ['INVALID_FILE_TRANSFORM', 'file maxRows zero', withNode(fileNode({ options: { maxRows: 0 } }))],
  ['INVALID_FILE_TRANSFORM', 'file option contentType', withNode(fileNode({ options: { contentType: 'nope' } }))],
  ['INVALID_FILE_TRANSFORM', 'file outputMode', withNode(fileNode({ outputMode: 'stream' }))],
  ['INVALID_FILE_TRANSFORM', 'file maxInputBytes zero', withNode(fileNode({ maxInputBytes: 0 }))],
  ['INVALID_FILE_TRANSFORM', 'file maxInputBytes over', withNode(fileNode({ maxInputBytes: 52_428_801 }))],
  ['INVALID_FILE_TRANSFORM', 'file maxOutputBytes fractional', withNode(fileNode({ maxOutputBytes: 1.5 }))],
  ['INVALID_FILE_TRANSFORM', 'blob_fetch without url', withNode({ id: 'a', type: 'file_transform', operation: 'blob_fetch' })],
  ['INVALID_FILE_TRANSFORM', 'blob_fetch http', withNode({ id: 'a', type: 'file_transform', operation: 'blob_fetch', url: 'http://files.example.com/a.csv' })],
  ['INVALID_FILE_TRANSFORM', 'blob_fetch userinfo', withNode({ id: 'a', type: 'file_transform', operation: 'blob_fetch', url: 'https://user@files.example.com/a.csv' })],
  ['INVALID_FILE_TRANSFORM', 'blob_fetch with source', withNode({ id: 'a', type: 'file_transform', operation: 'blob_fetch', url: 'https://files.example.com/a.csv', source: 'x' })],
  ['INVALID_FILE_TRANSFORM', 'blob_fetch spaced ref', withNode({ id: 'a', type: 'file_transform', operation: 'blob_fetch', url: 'https://files.example.com/a.csv', credentialRef: 'has space' })],
  ['INVALID_FILE_TRANSFORM', 'blob_put without url', withNode({ id: 'a', type: 'file_transform', operation: 'blob_put', source: blob() })],
  ['INVALID_LLM_CONFIG', 'llm string', withNode(agentLoop('anthropic'))],
  ['INVALID_LLM_CONFIG', 'llm provider', withNode(agentLoop(llm({ provider: 'cohere' })))],
  ['INVALID_LLM_CONFIG', 'llm empty model', withNode(agentLoop(llm({ model: '' })))],
  ['INVALID_LLM_CONFIG', 'llm spaced model', withNode(agentLoop(llm({ model: 'bad model' })))],
  ['INVALID_LLM_CONFIG', 'llm long model', withNode(agentLoop(llm({ model: 'm'.repeat(129) })))],
  ['INVALID_LLM_CONFIG', 'llm missing credentialRef', withNode(agentLoop(llm({ credentialRef: undefined })))],
  ['INVALID_LLM_CONFIG', 'llm empty credentialRef', withNode(agentLoop(llm({ credentialRef: '' })))],
  ['INVALID_LLM_CONFIG', 'llm spaced credentialRef', withNode(agentLoop(llm({ credentialRef: 'has space' })))],
  ['INVALID_LLM_CONFIG', 'llm numeric credentialRef', withNode(agentLoop(llm({ credentialRef: 7 })))],
  ['INVALID_LLM_CONFIG', 'llm endpoint non-gateway', withNode(agentLoop(llm({ endpointUrl: 'https://gateway.example.com' })))],
  ['INVALID_LLM_CONFIG', 'llm maxTokens overlap', withNode(agentLoop(llm({ maxTokens: 1024 })))],
  ['INVALID_LLM_CONFIG', 'llm temperature overlap', withNode({ ...agentLoop(llm({ temperature: 0.5 })), temperature: 0.5 })],
  ['INVALID_LLM_CONFIG', 'llm on noop', withNode({ id: 'a', type: 'noop', llm: llm() })],
  ['INVALID_LLM_CONFIG', 'llm endpoint http', withNode(agentLoop(llm({ provider: 'gateway', endpointUrl: 'http://gateway.example.com' })))],
  ['INVALID_LLM_CONFIG', 'llm endpoint userinfo', withNode(agentLoop(llm({ provider: 'gateway', endpointUrl: 'https://user@gateway.example.com' })))],
  ['INVALID_LLM_CONFIG', 'llm long prompt', withNode(agentLoop(llm({ systemPrompt: 'p'.repeat(16_001) })))],
  ['INVALID_LLM_CONFIG', 'llm numeric prompt', withNode(agentLoop(llm({ systemPrompt: 5 })))],
  ['INVALID_LLM_CONFIG', 'llm maxTokens zero', withNode(agentLoop(llm({ maxTokens: 0 })))],
  ['INVALID_LLM_CONFIG', 'llm maxTokens over', withNode(agentLoop(llm({ maxTokens: 128_001 })))],
  ['INVALID_LLM_CONFIG', 'llm maxTokens fractional', withNode(agentLoop(llm({ maxTokens: 10.5 })))],
  ['INVALID_LLM_CONFIG', 'llm cost zero', withNode(agentLoop(llm({ maxCostUsd: 0 })))],
  ['INVALID_LLM_CONFIG', 'llm cost over', withNode(agentLoop(llm({ maxCostUsd: 50.01 })))],
  ['INVALID_LLM_CONFIG', 'llm cost string', withNode(agentLoop(llm({ maxCostUsd: '5' })))],
  ['INVALID_LLM_CONFIG', 'llm temperature low', withNode(agentLoop(llm({ temperature: -0.1 })))],
  ['INVALID_LLM_CONFIG', 'llm temperature high', withNode(agentLoop(llm({ temperature: 2.1 })))],
  ['INVALID_LLM_CONFIG', 'llm schema array', withNode(agentLoop(llm({ responseSchema: [] })))],
  ['INVALID_LLM_CONFIG', 'llm schema type', withNode(agentLoop(llm({ responseSchema: { type: 'array' } })))],
  ['INVALID_LLM_CONFIG', 'llm schema ref', withNode(agentLoop(llm({ responseSchema: { type: 'object', properties: { a: { $ref: 'https://x.example/s' } } } })))],
  ['INVALID_LLM_CONFIG', 'llm gateway without endpoint', gateway({ endpointUrl: undefined })],
  ['INVALID_LLM_CONFIG', 'llm unknown key', withNode(agentLoop(llm({ unknown: 1 })))],
];

const rawKeys = [
  ['sk', 'ant-api03-abcdefghijklmnopqrstuvwxyz0123456789'].join('-'),
  ['sk', 'proj-abcdefghijklmnopqrstuvwxyz0123456789'].join('-'),
  `AIza${'A'.repeat(35)}`,
];


test('accepted wave 4 shapes validate in TypeScript and the Rust kernel', async () => {
  for (const [name, def] of accepted) {
    assert.deepEqual(validateWave4Contracts(def), [], name);
    if (kernel) assert.deepEqual(kernelCodes(def), [], name);
  }
});

test('rejected wave 4 shapes carry the same code in TypeScript and the Rust kernel', async () => {
  for (const [code, name, def] of rejected) {
    assert.ok(validateWave4Contracts(def).some(finding => finding.rule === code), `ts ${name}`);
    if (kernel) assert.ok((kernelCodes(def)).includes(code), `kernel ${name}`);
  }
});

test('raw provider keys are refused in credentialRef by both engines', async () => {
  for (const key of rawKeys) {
    const def = withNode(agentLoop(llm({ credentialRef: key })));
    assert.ok(validateWave4Contracts(def).some(finding => finding.rule === 'INVALID_LLM_CONFIG'), `ts ${key}`);
    if (kernel) assert.equal((kernelCodes(def)).length > 0, true, `kernel ${key}`);
  }
  const file = withNode({ id: 'a', type: 'file_transform', operation: 'blob_put', source: blob(), url: 'https://files.example.com/a', credentialRef: rawKeys[0] });
  assert.ok(validateWave4Contracts(file).some(finding => finding.rule === 'INVALID_FILE_TRANSFORM'));
});

test('contract helpers expose defaults and guards', () => {
  assert.equal(resolveReentryPolicy({}), 'always');
  assert.equal(resolveRunMode({}), 'live');
  assert.equal(resolveRunMode({ runMode: 'draft' }), 'draft');
  assert.equal(defaultFileTransformOutputMode('csv_parse'), 'json');
  assert.equal(defaultFileTransformOutputMode('csv_generate'), 'blob');
  assert.equal(defaultFileTransformOutputMode('blob_put'), 'blob');
  assert.equal(isBlobRef(blob()), true);
  assert.equal(isBlobRef({ $blob: { sha256: 'a'.repeat(64), contentType: 'text/csv' } }), false);
  assert.equal(isBlobRef({ $blob: blob().$blob, extra: 1 }), false);
  assert.equal(isReentryPolicy({ kind: 'cooldown', seconds: 120 }), true);
  assert.equal(isReentryPolicy('never'), false);
  assert.equal(isNodeRunMode('manual'), true);
  assert.equal(isNodeRunMode('Live'), false);
  assert.equal(isLlmNodeConfig(llm(), 'shop_a'), true);
  assert.equal(isLlmNodeConfig(llm(), 'shop_b'), false);
  assert.equal(isLlmNodeConfig(llm({ provider: 'x' }), 'shop_a'), false);
});

test('validateFlowDefinition accepts every wave 4 shape and agrees with the kernel', () => {
  for (const [name, def] of accepted) {
    const result = validateFlowDefinition(def);
    assert.deepEqual(result.findings.filter(finding => finding.severity === 'error'), [], name);
    if (kernel) assert.deepEqual(kernelCodes(def), [], name);
  }
});

test('validateFlowDefinition rejects wave 4 shapes with the kernel error codes', () => {
  for (const [code, name, source] of rejected) {
    const def = JSON.parse(JSON.stringify(source));
    const result = validateFlowDefinition(def);
    assert.equal(result.ok, false, `ts ${name}`);
    assert.ok(result.findings.some(finding => finding.rule === code), `ts ${name}`);
    if (kernel) assert.ok(kernelCodes(def).includes(code), `kernel ${name}`);
  }
});

test('validateFlowDefinition reports raw secrets before wave 4 llm errors', () => {
  for (const key of rawKeys) {
    const result = validateFlowDefinition(withNode(agentLoop(llm({ credentialRef: key }))));
    assert.equal(result.ok, false, key);
    assert.deepEqual([...new Set(result.findings.map(finding => finding.rule))], ['R10_NO_RAW_SECRETS'], key);
    if (kernel) assert.ok(kernelCodes(withNode(agentLoop(llm({ credentialRef: key })))).length > 0, key);
  }
});

test('dry run simulates email triggers with the supplied payload', async () => {
  const def = {
    ...trig({ toAddressPattern: 'orders@inbound.example.com', reentryPolicy: 'once' }),
    nodes: [{ id: 'a', type: 'noop', output: { subject: { $expr: 'trigger.subject' } } }],
  };
  const result = await simulateFlowDryRun(def, { triggerPayload: { subject: 'PO 7' } });
  assert.equal(result.ok, true);
  assert.equal(result.steps[0].status, 'succeeded');
});

test('dry run previews file_transform without io', async () => {
  const csv = await simulateFlowDryRun(withNode(fileNode()));
  assert.equal(csv.ok, true);
  assert.equal(csv.executedExternalWrites, 0);
  assert.deepEqual(csv.steps[0].output, { dryRun: true, simulated: true, nodeId: 'a', operation: 'csv_parse', outputMode: 'json' });
  assert.equal(csv.steps[0].skippedWrite, undefined);

  const generate = await simulateFlowDryRun(withNode(fileNode({ operation: 'csv_generate' })));
  assert.equal(isBlobRef(generate.steps[0].output), true);

  const explicit = await simulateFlowDryRun(withNode(fileNode({ operation: 'csv_generate', outputMode: 'json' })));
  assert.equal(explicit.steps[0].output.outputMode, 'json');

  const put = await simulateFlowDryRun(putNode());
  assert.equal(put.steps[0].skippedWrite, true);
  assert.equal(isBlobRef(put.steps[0].output), true);

  const fetch = await simulateFlowDryRun(withNode({ id: 'a', type: 'file_transform', operation: 'blob_fetch', url: 'https://files.example.com/a.csv' }));
  assert.equal(fetch.ok, true);
  assert.equal(fetch.steps[0].usedPinData, false);
});

test('dry run prefers pinned file_transform output', async () => {
  const result = await simulateFlowDryRun(withNode(fileNode()), { pinData: { a: { rows: [{ sku: 'A' }] } } });
  assert.equal(result.steps[0].usedPinData, true);
  assert.deepEqual(result.steps[0].output, { rows: [{ sku: 'A' }] });
});

test('dry run skips draft nodes and pauses manual nodes', async () => {
  const draft = await simulateFlowDryRun(withNode({ id: 'a', type: 'http_request', method: 'POST', url: 'https://api.example.com/x', runMode: 'draft', idempotencyKey: 'k' }));
  assert.equal(draft.ok, true);
  assert.deepEqual(draft.steps[0].output, { dryRun: true, runMode: 'draft', skipped: true, nodeId: 'a' });
  assert.equal(draft.steps[0].skippedWrite, true);

  const manual = await simulateFlowDryRun(putNode({ runMode: 'manual' }));
  assert.deepEqual(manual.steps[0].output, { dryRun: true, runMode: 'manual', paused: true, pendingApproval: true, nodeId: 'a' });
  assert.equal(manual.steps[0].paused, true);
  assert.equal(manual.steps[0].skippedWrite, true);

  const live = await simulateFlowDryRun(withNode(fileNode({ runMode: 'live' })));
  assert.equal(live.steps[0].output.operation, 'csv_parse');

  const pinned = await simulateFlowDryRun(withNode(fileNode({ runMode: 'draft' })), { pinData: { a: { rows: [] } } });
  assert.deepEqual(pinned.steps[0].output, { rows: [] });
});

test('dry run rejects invalid wave 4 definitions before executing', async () => {
  const result = await simulateFlowDryRun(withNode(fileNode({ operation: 'zip_extract' })));
  assert.equal(result.ok, false);
  assert.equal(result.steps.length, 0);
  assert.ok(result.validation.findings.some(finding => finding.rule === 'INVALID_FILE_TRANSFORM'));
});

test('dry run ignores draft run mode on checks like the worker does', async () => {
  const branch = {
    id: 'a',
    type: 'branch',
    runMode: 'draft',
    condition: { op: 'eq', path: 'trigger.value', value: 1 },
  };
  const definition = {
    ...withNode(branch),
    nodes: [branch, { id: 'yes', type: 'noop' }, { id: 'no', type: 'noop' }],
    edges: [
      { from: 'start', port: 'out', to: 'a' },
      { from: 'a', port: 'true', to: 'yes' },
      { from: 'a', port: 'false', to: 'no' },
    ],
  };
  const result = await simulateFlowDryRun(definition, { triggerPayload: { value: 1 } });
  const first = result.steps.find(step => step.nodeId === 'a');
  assert.ok(first, 'the check ran');
  assert.notEqual(first.output?.skipped, true);
  assert.equal(first.output?.runMode, undefined);
  assert.ok(result.steps.some(step => step.nodeId === 'yes'), 'the check chose a path');
});

test('standalone type: llm nodes agree across TypeScript validator and Rust WASM kernel', () => {
  const flat = withNode({
    id: 'a',
    type: 'llm',
    instructions: 'Summarize order',
    provider: 'openai',
    model: 'gpt-5',
    credentialRef: 'env:OPENAI_API_KEY',
    system: 'Be concise.',
    maxTokens: 128,
    temperature: 0.5,
    sideEffects: 'none',
  });
  const nested = withNode({
    id: 'a',
    type: 'llm',
    instructions: 'Summarize order',
    llm: llm({ maxTokens: 64 }),
  });
  const defaultCred = withNode({
    id: 'a',
    type: 'llm',
    instructions: 'Summarize order',
    provider: 'gateway',
    model: 'vendor/model:1',
    baseUrl: 'https://gateway.example.com/v1',
  });
  for (const validDef of [flat, nested, defaultCred]) {
    assert.deepEqual(validateWave4Contracts(validDef), []);
    if (kernel) assert.deepEqual(kernelCodes(validDef), []);
  }
  const withTools = withNode({
    id: 'a',
    type: 'llm',
    instructions: 'Summarize',
    provider: 'openai',
    model: 'gpt-5',
    credentialRef: 'env:OPENAI_API_KEY',
    allowedTools: ['t'],
  });
  assert.ok(validateWave4Contracts(withTools).some(f => f.rule === 'INVALID_LLM_CONFIG'));
  if (kernel) assert.ok(kernelCodes(withTools).includes('INVALID_LLM_CONFIG'));
});
