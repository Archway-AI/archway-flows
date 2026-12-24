import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalDigest, canonicalizeJson, sha256Hex } from '@archwayai/flows-config';
import {
  PROVENANCE_BUNDLE_SCHEMA,
  ProvenanceBundleError,
  buildRunProvenanceBundle,
  collectFlowDefinitionNodes,
  collectScopedFlowNodes,
  extractConnectToolPins,
  verifyRunProvenanceBundle,
  type BuildProvenanceBundleInput,
  type RunProvenanceBundle,
} from '../dist/index.js';

const hash = (value: unknown) => `sha256:${sha256Hex(canonicalizeJson(value))}`;
const pinA = `sha256:${'a'.repeat(64)}`;
const pinB = `sha256:${'b'.repeat(64)}`;
const hmacKey = 'provenance-test-hmac-key-material-0001';

const definition = {
  schema: 'archway.flows.definition.v1',
  slug: 'order-review',
  title: 'Order review',
  tenant: { connectProfileSlug: 'store-primary' },
  trigger: { id: 'start', type: 'manual' },
  nodes: [
    { id: 'fetch_order', type: 'connect_tool', tool: 'shop_getOrder', schemaHash: pinA, sideEffects: 'none', args: {} },
    { id: 'approve', type: 'approval', ledgerAction: 'commerce.hold', governedTool: 'shop_holdOrder', governedSchemaHash: pinB, governedArgs: {}, risk: 'high' },
    { id: 'done', type: 'noop' },
  ],
  edges: [
    { from: 'start', port: 'out', to: 'fetch_order' },
    { from: 'fetch_order', port: 'out', to: 'approve' },
    { from: 'approve', port: 'approved', to: 'done' },
  ],
};

function baseInput(overrides: Partial<BuildProvenanceBundleInput> = {}): BuildProvenanceBundleInput {
  return {
    orgId: 'org_alpha',
    flowSlug: 'order-review',
    flowId: 'flow_1',
    flowVersionId: 'ver_1',
    runId: 'run_1',
    workflowId: 'wf_1',
    runStatus: 'succeeded',
    startedAt: '2026-12-01T10:00:00.000Z',
    finishedAt: '2026-12-01T10:00:05.000Z',
    definition,
    storedContentSha256: sha256Hex(canonicalizeJson(definition)),
    triggerPayload: { order_id: 'o_100', total_cents: 125000 },
    steps: [
      { nodeId: 'done', status: 'succeeded', startedAt: '2026-12-01T10:00:04.000Z', finishedAt: '2026-12-01T10:00:04.500Z', output: { ok: true } },
      {
        nodeId: 'approve',
        status: 'succeeded',
        startedAt: '2026-12-01T10:00:02.000Z',
        finishedAt: '2026-12-01T10:00:03.000Z',
        outputSha256: 'c'.repeat(64),
        actionId: 'action_77',
        warrantId: 'war_77',
        receiptId: 'receipt_77',
      },
      {
        nodeId: 'fetch_order',
        status: 'succeeded',
        startedAt: '2026-12-01T10:00:01.000Z',
        finishedAt: '2026-12-01T10:00:01.500Z',
        inputSha256: `sha256:${'d'.repeat(64)}`,
        output: { order: { id: 'o_100' } },
      },
    ],
    callbacks: [
      { deliveryId: 'cbdel_2', eventType: 'run.completed', status: 'delivered', payload: { status: 'succeeded' }, deliveredAt: '2026-12-01T10:00:06.000Z' },
    ],
    ...overrides,
  };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function codes(bundle: unknown, options?: Parameters<typeof verifyRunProvenanceBundle>[1]): string[] {
  return verifyRunProvenanceBundle(bundle, options).errors.map(error => error.code);
}

test('builds a hash-chained bundle that verifies offline with a complete summary', () => {
  const bundle = buildRunProvenanceBundle(baseInput());
  assert.equal(bundle.schema, PROVENANCE_BUNDLE_SCHEMA);
  assert.equal(bundle.definitionSha256, hash(definition));
  assert.equal(bundle.triggerPayloadSha256, hash({ order_id: 'o_100', total_cents: 125000 }));
  assert.deepEqual(bundle.steps.map(step => step.nodeId), ['fetch_order', 'approve', 'done']);
  assert.deepEqual(bundle.steps.map(step => step.seq), [1, 2, 3]);
  assert.equal(bundle.steps[0]!.prevChainHash, bundle.genesisHash);
  assert.equal(bundle.steps[1]!.prevChainHash, bundle.steps[0]!.chainHash);
  assert.equal(bundle.finalChainHash, bundle.steps[2]!.chainHash);
  assert.equal(bundle.steps[0]!.outputSha256, hash({ order: { id: 'o_100' } }));
  assert.equal(bundle.steps[0]!.toolName, 'shop_getOrder');
  assert.equal(bundle.steps[0]!.schemaHash, pinA);
  assert.equal(bundle.steps[1]!.outputSha256, `sha256:${'c'.repeat(64)}`);
  assert.equal(bundle.steps[1]!.actionId, 'action_77');
  assert.equal(bundle.steps[1]!.warrantId, 'war_77');
  assert.equal(bundle.steps[0]!.actionId, undefined);
  assert.equal(bundle.steps[0]!.warrantId, undefined);
  assert.equal(bundle.steps[1]!.receiptHash, `sha256:${sha256Hex('receipt_77')}`);
  assert.deepEqual(bundle.connectToolPins, [
    { nodeId: 'approve', tool: 'shop_holdOrder', schemaHash: pinB },
    { nodeId: 'fetch_order', tool: 'shop_getOrder', schemaHash: pinA },
  ]);
  assert.equal(bundle.callbacks.length, 1);
  assert.equal(bundle.callbacks[0]!.payloadSha256, hash({ status: 'succeeded' }));
  assert.match(bundle.bundleDigest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(bundle.signature, undefined);
  const serialized = JSON.stringify(bundle);
  assert.ok(!serialized.includes('o_100'));
  assert.ok(!serialized.includes('receipt_77'));
  const verified = verifyRunProvenanceBundle(clone(bundle));
  assert.equal(verified.ok, true, JSON.stringify(verified.errors));
  assert.deepEqual(verified.summary, {
    orgId: 'org_alpha',
    flowSlug: 'order-review',
    runId: 'run_1',
    workflowId: 'wf_1',
    stepCount: 3,
    actionCount: 1,
    warrantCount: 1,
    receiptCount: 1,
    callbackCount: 1,
    bundleDigest: bundle.bundleDigest,
    signatureVerified: false,
  });
});

test('callback status must agree with payload digest and delivery time', () => {
  const callbackBundle = (callbacks: Array<Record<string, unknown>>) =>
    buildRunProvenanceBundle(baseInput({ callbacks: callbacks as never }));
  const delivered = { deliveryId: 'cbdel_d', eventType: 'run.completed', status: 'delivered', payloadSha256: hash({ ok: true }), deliveredAt: '2026-12-01T10:00:06.000Z' };
  const pending = { deliveryId: 'cbdel_p', eventType: 'run.completed', status: 'pending', payloadSha256: null, deliveredAt: null };
  const failed = { deliveryId: 'cbdel_f', eventType: 'run.failed', status: 'failed', payloadSha256: hash({ ok: false }), deliveredAt: null };
  const dropped = { deliveryId: 'cbdel_x', eventType: 'run.failed', status: 'dropped', payloadSha256: null, deliveredAt: null };
  const ok = verifyRunProvenanceBundle(callbackBundle([delivered, pending, failed, dropped]));
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  const bad: Array<[string, Record<string, unknown>]> = [
    ['delivered without digest', { ...delivered, payloadSha256: null }],
    ['delivered without time', { ...delivered, deliveredAt: null }],
    ['pending with digest', { ...pending, payloadSha256: hash({ ok: true }) }],
    ['pending with time', { ...pending, deliveredAt: '2026-12-01T10:00:06.000Z' }],
    ['failed with time', { ...failed, deliveredAt: '2026-12-01T10:00:06.000Z' }],
    ['dropped with time', { ...dropped, deliveredAt: '2026-12-01T10:00:06.000Z' }],
  ];
  for (const [label, callback] of bad) {
    assert.throws(
      () => callbackBundle([callback]),
      (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'invalid_input',
      label,
    );
    const tampered = clone(callbackBundle([delivered])) as unknown as Record<string, any>;
    tampered.callbacks[0] = callback;
    assert.ok(codes(tampered).includes('invalid_callback_state'), label);
  }
});

test('bundle digests are deterministic across calls and input step order', () => {
  const first = buildRunProvenanceBundle(baseInput());
  const reversed = buildRunProvenanceBundle(baseInput({ steps: [...baseInput().steps].reverse() }));
  assert.equal(first.bundleDigest, reversed.bundleDigest);
  assert.equal(canonicalizeJson(first), canonicalizeJson(buildRunProvenanceBundle(baseInput())));
});

test('genesis hash anchors a zero-step run', () => {
  const bundle = buildRunProvenanceBundle(baseInput({ steps: [], callbacks: [] }));
  assert.equal(bundle.finalChainHash, bundle.genesisHash);
  assert.equal(bundle.genesisHash, hash({
    orgId: 'org_alpha',
    runId: 'run_1',
    workflowId: 'wf_1',
    definitionSha256: bundle.definitionSha256,
    triggerPayloadSha256: bundle.triggerPayloadSha256,
  }));
  assert.equal(verifyRunProvenanceBundle(bundle).ok, true);
  const tampered = clone(bundle) as unknown as Record<string, unknown>;
  tampered.triggerPayloadSha256 = `sha256:${'e'.repeat(64)}`;
  assert.ok(codes(tampered).includes('genesis_mismatch'));
});

test('HMAC signatures verify with the right key and fail with a wrong key or missing signature', () => {
  const signed = buildRunProvenanceBundle(baseInput({ signingKey: { keyId: 'audit-key-1', secret: hmacKey } }));
  assert.equal(signed.signature?.algorithm, 'hmac-sha256');
  assert.equal(signed.signature?.keyId, 'audit-key-1');
  assert.equal(signed.bundleDigest, buildRunProvenanceBundle(baseInput()).bundleDigest);
  const ok = verifyRunProvenanceBundle(clone(signed), { hmacKey, expectedKeyId: 'audit-key-1' });
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(ok.summary.signatureVerified, true);
  assert.equal(verifyRunProvenanceBundle(clone(signed)).ok, true);
  assert.deepEqual(codes(clone(signed), { hmacKey: 'provenance-test-hmac-key-material-0002' }), ['signature_mismatch']);
  assert.deepEqual(codes(clone(signed), { hmacKey, expectedKeyId: 'audit-key-2' }), ['signature_key_mismatch']);
  const forged = clone(signed) as unknown as { signature: { digest: string } };
  forged.signature.digest = 'f'.repeat(64);
  assert.deepEqual(codes(forged, { hmacKey }), ['signature_mismatch']);
  assert.deepEqual(codes(buildRunProvenanceBundle(baseInput()), { hmacKey }), ['signature_missing']);
  assert.deepEqual(codes(buildRunProvenanceBundle(baseInput()), { requireSignature: true }), ['signature_unverified']);
  assert.throws(() => buildRunProvenanceBundle(baseInput({ signingKey: { keyId: 'k', secret: 'short' } })), ProvenanceBundleError);
});

test('verification catches every tamper vector', () => {
  const bundle = buildRunProvenanceBundle(baseInput({ signingKey: { keyId: 'audit-key-1', secret: hmacKey } }));
  const mutate = (fn: (copy: Record<string, any>) => void) => {
    const copy = clone(bundle) as unknown as Record<string, any>;
    fn(copy);
    return copy;
  };
  const vectors: Array<[string, Record<string, any>, string]> = [
    ['trigger hash', mutate(b => { b.triggerPayloadSha256 = `sha256:${'1'.repeat(64)}`; }), 'genesis_mismatch'],
    ['definition hash', mutate(b => { b.definitionSha256 = `sha256:${'2'.repeat(64)}`; }), 'genesis_mismatch'],
    ['step output hash', mutate(b => { b.steps[0].outputSha256 = `sha256:${'3'.repeat(64)}`; }), 'chain_hash_mismatch'],
    ['step input hash', mutate(b => { b.steps[0].inputSha256 = `sha256:${'4'.repeat(64)}`; }), 'chain_hash_mismatch'],
    ['warrant id', mutate(b => { b.steps[1].warrantId = 'war_78'; }), 'chain_hash_mismatch'],
    ['action id', mutate(b => { b.steps[1].actionId = 'action_78'; }), 'chain_hash_mismatch'],
    ['receipt hash', mutate(b => { b.steps[1].receiptHash = `sha256:${'5'.repeat(64)}`; }), 'chain_hash_mismatch'],
    ['deleted step', mutate(b => { b.steps.splice(1, 1); }), 'chain_link_broken'],
    ['reordered steps', mutate(b => { b.steps.reverse(); }), 'chain_link_broken'],
    ['inserted step', mutate(b => { b.steps.splice(1, 0, { ...b.steps[0], nodeId: 'extra' }); }), 'chain_link_broken'],
    ['final chain hash', mutate(b => { b.finalChainHash = `sha256:${'6'.repeat(64)}`; }), 'final_chain_mismatch'],
    ['bundle digest', mutate(b => { b.bundleDigest = `sha256:${'7'.repeat(64)}`; }), 'bundle_digest_mismatch'],
    ['run status', mutate(b => { b.runStatus = 'failed'; }), 'bundle_digest_mismatch'],
    ['callback digest', mutate(b => { b.callbacks[0].payloadSha256 = `sha256:${'8'.repeat(64)}`; }), 'bundle_digest_mismatch'],
    ['unknown field', mutate(b => { b.note = 'hello'; }), 'unknown_field'],
    ['schema', mutate(b => { b.schema = 'archway.flows.provenance-bundle.v0'; }), 'unsupported_schema'],
  ];
  for (const [label, tampered, expected] of vectors) {
    const result = verifyRunProvenanceBundle(tampered, { hmacKey });
    assert.equal(result.ok, false, label);
    assert.ok(result.errors.some(error => error.code === expected), `${label}: ${JSON.stringify(result.errors)}`);
  }
  const recomputedDigestOnly = mutate(b => { b.runStatus = 'failed'; });
  const unsigned = clone(recomputedDigestOnly);
  delete unsigned.signature;
  const rebuilt = buildRunProvenanceBundle(baseInput({ runStatus: 'failed' }));
  unsigned.bundleDigest = rebuilt.bundleDigest;
  assert.equal(verifyRunProvenanceBundle(unsigned).ok, true);
  const resigned = { ...unsigned, signature: bundle.signature };
  assert.ok(codes(resigned, { hmacKey }).includes('signature_mismatch'));
});

test('verification rejects embedded raw secrets and prototype pollution', () => {
  const bundle = buildRunProvenanceBundle(baseInput());
  const leaked = clone(bundle) as unknown as Record<string, any>;
  leaked.steps[0].toolName = ['sk', 'live', 'Z'.repeat(24)].join('_');
  assert.ok(codes(leaked).includes('raw_secret_detected'));
  const polluted = JSON.parse(JSON.stringify(bundle).replace('"digestAlgorithm"', '"__proto__":{"admin":true},"digestAlgorithm"'));
  assert.ok(codes(polluted).includes('forbidden_key'));
  const constructorKey = clone(bundle) as unknown as Record<string, any>;
  constructorKey.steps[0] = { ...constructorKey.steps[0], constructor: 'x' };
  assert.ok(codes(constructorKey).includes('forbidden_key'));
  assert.deepEqual(codes(null), ['invalid_bundle']);
  assert.deepEqual(codes([]), ['invalid_bundle']);
});

test('builder fails closed on secrets, pollution and definition hash mismatches', () => {
  const secretValue = ['sk', 'live', 'Q'.repeat(24)].join('_');
  assert.throws(
    () => buildRunProvenanceBundle(baseInput({ orgId: secretValue })),
    (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'invalid_input',
  );
  const pollutedPayload = JSON.parse('{"__proto__":{"admin":true},"order_id":"o_1"}') as unknown;
  assert.throws(
    () => buildRunProvenanceBundle(baseInput({ triggerPayload: pollutedPayload })),
    (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'forbidden_key',
  );
  assert.throws(
    () => buildRunProvenanceBundle(baseInput({ storedContentSha256: 'f'.repeat(64) })),
    (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'definition_hash_mismatch',
  );
  const hashed = buildRunProvenanceBundle(baseInput({ definition: undefined, storedContentSha256: `sha256:${'9'.repeat(64)}` }));
  assert.equal(hashed.definitionSha256, `sha256:${'9'.repeat(64)}`);
  assert.deepEqual(hashed.connectToolPins, []);
  const secretOutput = buildRunProvenanceBundle(baseInput({
    steps: [{ nodeId: 'fetch_order', status: 'failed', errorCode: `Bearer ${'T'.repeat(30)}`, output: { token: 'x' } }],
  }));
  assert.equal(secretOutput.steps[0]!.errorCode, 'STEP_ERROR');
  assert.ok(!JSON.stringify(secretOutput).includes('T'.repeat(30)));
  assert.equal(verifyRunProvenanceBundle(secretOutput).ok, true);
});

test('extractConnectToolPins ignores unpinned tools and includes poll sources', () => {
  assert.deepEqual(extractConnectToolPins({
    trigger: { id: 'poll', type: 'poll', source: { kind: 'connect_tool', tool: 'shop_listOrders', schemaHash: pinA } },
    nodes: [
      { id: 'b', type: 'connect_tool', tool: 'shop_x', schemaHash: 'not-a-pin' },
      { id: 'loop', type: 'for_each', body: [{ id: 'inner', type: 'query', tool: 'shop_y', schemaHash: pinB }] },
    ],
  }), [
    { nodeId: 'loop/inner', tool: 'shop_y', schemaHash: pinB },
    { nodeId: 'poll', tool: 'shop_listOrders', schemaHash: pinA },
  ]);
  assert.deepEqual(extractConnectToolPins({
    nodes: [
      { id: 'http', type: 'http_request', method: 'POST', url: 'https://example.test', body: { nodes: [{ id: 'fake', type: 'connect_tool', tool: 'evil', schemaHash: pinA }] }, definition: { nodes: [{ id: 'fake2', type: 'query', tool: 'evil2', schemaHash: pinA }] } },
      { id: 'sub', type: 'subflow', definition: { nodes: [{ id: 'dup', type: 'query', tool: 'shop_z', schemaHash: pinB }] }, body: [{ id: 'fake3', type: 'query', tool: 'evil3', schemaHash: pinA }] },
    ],
  }), [{ nodeId: 'sub/dup', tool: 'shop_z', schemaHash: pinB }]);
  const bundle: RunProvenanceBundle = buildRunProvenanceBundle(baseInput());
  assert.equal(verifyRunProvenanceBundle(bundle).ok, true);
});

test('workflow ids up to 512 printable UTF-8 bytes build and verify while longer or unsafe ids are rejected', () => {
  const productionStyle = `org_alpha:order-review:agent:${'k'.repeat(128)}:replay:${'r'.repeat(64)}:poll:${'p'.repeat(64)}`;
  assert.ok(productionStyle.length > 128 && productionStyle.length <= 512);
  const bundle = buildRunProvenanceBundle(baseInput({ workflowId: productionStyle }));
  assert.equal(bundle.workflowId, productionStyle);
  assert.equal(verifyRunProvenanceBundle(clone(bundle)).ok, true);

  const unicodePollId = 'org_alpha:order-review:poll:café-42';
  const unicodeBundle = buildRunProvenanceBundle(baseInput({ workflowId: unicodePollId }));
  assert.equal(unicodeBundle.workflowId, unicodePollId);
  assert.equal(verifyRunProvenanceBundle(clone(unicodeBundle)).ok, true);
  assert.equal(buildRunProvenanceBundle(baseInput({ workflowId: 'wfé' })).workflowId, 'wfé');

  const maxLength = 'w'.repeat(512);
  assert.equal(buildRunProvenanceBundle(baseInput({ workflowId: maxLength })).workflowId, maxLength);

  for (const bad of ['w'.repeat(513), 'é'.repeat(257), '', 'wf with space', 'wf\u00a0nbsp', 'wf\nline', 'wf\u0000nul', 'wf\u007fdel', 'wf\u0085nel']) {
    assert.throws(() => buildRunProvenanceBundle(baseInput({ workflowId: bad })), /Invalid workflowId/);
  }

  const tooLong = clone(buildRunProvenanceBundle(baseInput({ workflowId: maxLength }))) as unknown as Record<string, unknown>;
  tooLong.workflowId = 'w'.repeat(513);
  assert.ok(codes(tooLong).includes('invalid_field'));
});

test('collectFlowDefinitionNodes returns only top-level nodes and collectScopedFlowNodes qualifies nested ids by scope', () => {
  const definition = {
    nodes: [
      { id: 'dup', type: 'approval' },
      { id: 'loop', type: 'for_each', body: { nodes: [{ id: 'dup', type: 'query' }, { id: 'deep', type: 'for_each', body: [{ id: 'leaf', type: 'noop' }] }] } },
      { id: 'sub', type: 'subflow', definition: { nodes: [{ id: 'dup', type: 'transform' }] } },
      { id: 'http', type: 'http_request', body: { nodes: [{ id: 'hidden', type: 'noop' }] }, definition: { nodes: [{ id: 'hidden2', type: 'noop' }] } },
    ],
  };
  const top = collectFlowDefinitionNodes(definition);
  assert.deepEqual([...top.keys()], ['dup', 'loop', 'sub', 'http']);
  assert.equal(top.get('dup')!.type, 'approval');
  const scoped = collectScopedFlowNodes(definition);
  assert.deepEqual(scoped.map(entry => entry.scopedId), ['dup', 'loop', 'loop/dup', 'loop/deep', 'loop/deep/leaf', 'sub', 'sub/dup', 'http']);
  assert.deepEqual(scoped.find(entry => entry.scopedId === 'loop/deep/leaf')!.ancestors.map(node => node.id), ['loop', 'deep']);
});

test('replayAudit is validated, covered by bundleDigest and HMAC signature, and catches tampering', () => {
  const effectiveEvent = { order_id: 'o_100', total_cents: 125000 };
  const bundle = buildRunProvenanceBundle(
    baseInput({
      triggerPayload: effectiveEvent,
      replayAudit: {
        sourceRunId: 'run_0',
        fromNodeId: 'approve',
        actorId: 'actor_admin',
        orgRole: 'admin',
        overridePolicy: false,
        blockedNodes: ['notify', 'approve', 'notify'],
      },
      signingKey: { keyId: 'audit-key-1', secret: hmacKey },
    }),
  );
  assert.equal(bundle.triggerPayloadSha256, hash(effectiveEvent));
  assert.deepEqual(bundle.replayAudit, {
    sourceRunId: 'run_0',
    fromNodeId: 'approve',
    actorId: 'actor_admin',
    orgRole: 'admin',
    overridePolicy: false,
    blockedNodes: ['approve', 'notify'],
  });
  const verified = verifyRunProvenanceBundle(clone(bundle), { hmacKey, expectedKeyId: 'audit-key-1', requireSignature: true });
  assert.equal(verified.ok, true, JSON.stringify(verified.errors));
  const plainBundle = buildRunProvenanceBundle(baseInput({ triggerPayload: effectiveEvent }));
  assert.notEqual(bundle.bundleDigest, plainBundle.bundleDigest);

  const tamperedSource = clone(bundle) as unknown as Record<string, any>;
  tamperedSource.replayAudit.sourceRunId = 'run_forged';
  assert.ok(codes(tamperedSource, { hmacKey }).includes('bundle_digest_mismatch'));

  const unsortedBlocked = clone(bundle) as unknown as Record<string, any>;
  unsortedBlocked.replayAudit.blockedNodes = ['notify', 'approve'];
  assert.ok(codes(unsortedBlocked).includes('invalid_replay_audit'));

  const extraField = clone(bundle) as unknown as Record<string, any>;
  extraField.replayAudit.extra = true;
  assert.ok(codes(extraField).includes('unknown_field'));

  const badSecret = ['sk', 'live', 'R'.repeat(24)].join('_');
  assert.throws(
    () => buildRunProvenanceBundle(baseInput({ replayAudit: { sourceRunId: 'run_0', fromNodeId: 'approve', actorId: badSecret } })),
    (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'raw_secret_detected',
  );
});

test('builder and verifier reject minted Flows credentials across all prefixes and fields', () => {
  const mintedTokens = [
    ['flw', 'a'.repeat(32)].join('_'),
    ['flf', 'b'.repeat(32)].join('_'),
    ['flc', 'c'.repeat(32)].join('_'),
    ['flcb', 'd'.repeat(32)].join('_'),
  ];
  const base = buildRunProvenanceBundle(baseInput());
  for (const token of mintedTokens) {
    assert.throws(
      () => buildRunProvenanceBundle(baseInput({ workflowId: `org_alpha:order-review:agent:${token}` })),
      (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'invalid_input',
      token,
    );
    assert.throws(
      () => buildRunProvenanceBundle(baseInput({ orgId: token })),
      (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'invalid_input',
      token,
    );
    assert.throws(
      () => buildRunProvenanceBundle(baseInput({ replayAudit: { sourceRunId: 'run_0', fromNodeId: 'approve', actorId: token } })),
      (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'raw_secret_detected',
      token,
    );
    const leakedWorkflow = clone(base) as unknown as Record<string, any>;
    leakedWorkflow.workflowId = `org_alpha:order-review:agent:${token}`;
    const workflowResult = verifyRunProvenanceBundle(leakedWorkflow);
    assert.equal(workflowResult.ok, false, token);
    assert.ok(workflowResult.errors.some(e => e.code === 'raw_secret_detected' && e.path === '$.workflowId'), token);

    const leakedTool = clone(base) as unknown as Record<string, any>;
    leakedTool.steps[0].toolName = token;
    assert.ok(codes(leakedTool).includes('raw_secret_detected'), token);
  }
});

test('digest encodings distinguish inline canonical JSON from Postgres JSONB text and are tamper-protected', () => {
  const overflowHash = `sha256:${'e'.repeat(64)}`;
  const triggerOverflowHash = `sha256:${'f'.repeat(64)}`;
  const bundle = buildRunProvenanceBundle(
    baseInput({
      triggerPayload: undefined,
      triggerPayloadSha256: triggerOverflowHash,
      triggerPayloadDigestEncoding: 'postgres_jsonb_text',
      steps: [
        { nodeId: 'fetch_order', status: 'succeeded', startedAt: '2026-12-01T10:00:01.000Z', output: { ok: true } },
        { nodeId: 'done', status: 'succeeded', startedAt: '2026-12-01T10:00:02.000Z', outputSha256: overflowHash, outputDigestEncoding: 'postgres_jsonb_text' },
      ],
    }),
  );
  assert.equal(bundle.triggerPayloadDigestEncoding, 'postgres_jsonb_text');
  assert.equal(bundle.steps[0]!.outputDigestEncoding, 'canonical_json');
  assert.equal(bundle.steps[1]!.outputDigestEncoding, 'postgres_jsonb_text');
  assert.equal(verifyRunProvenanceBundle(clone(bundle)).ok, true);

  const inlineBundle = buildRunProvenanceBundle(baseInput());
  assert.equal(inlineBundle.triggerPayloadDigestEncoding, 'canonical_json');
  assert.equal(inlineBundle.steps[0]!.outputDigestEncoding, 'canonical_json');
  assert.equal(inlineBundle.steps[1]!.outputDigestEncoding, undefined);

  const tamperedStepEncoding = clone(bundle) as unknown as Record<string, any>;
  tamperedStepEncoding.steps[1].outputDigestEncoding = 'canonical_json';
  assert.ok(codes(tamperedStepEncoding).includes('chain_hash_mismatch'));

  const tamperedTriggerEncoding = clone(bundle) as unknown as Record<string, any>;
  tamperedTriggerEncoding.triggerPayloadDigestEncoding = 'canonical_json';
  assert.ok(codes(tamperedTriggerEncoding).includes('bundle_digest_mismatch'));

  const badStepEncoding = clone(bundle) as unknown as Record<string, any>;
  badStepEncoding.steps[1].outputDigestEncoding = 'unknown_encoding';
  assert.ok(codes(badStepEncoding).includes('invalid_field'));

  const encodingWithoutDigest = clone(bundle) as unknown as Record<string, any>;
  encodingWithoutDigest.steps[1].outputSha256 = null;
  assert.ok(codes(encodingWithoutDigest).includes('invalid_field'));

  assert.throws(
    () =>
      buildRunProvenanceBundle(
        baseInput({
          steps: [{ nodeId: 'done', status: 'succeeded', outputSha256: null, outputDigestEncoding: 'canonical_json' }],
        }),
      ),
    (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'invalid_input',
  );
  assert.throws(
    () =>
      buildRunProvenanceBundle(
        baseInput({
          steps: [{ nodeId: 'done', status: 'succeeded', output: { a: 1 }, outputDigestEncoding: 'postgres_jsonb_text' }],
        }),
      ),
    (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'invalid_input',
  );
});

test('builder and verifier reject malformed non-null step, trigger, and callback digests instead of coercing to null', () => {
  for (const bad of ['', 'not-a-digest', 'sha256:xyz', `sha256:${'a'.repeat(63)}`, `sha256:${'g'.repeat(64)}`]) {
    assert.throws(
      () => buildRunProvenanceBundle(baseInput({ steps: [{ nodeId: 'done', status: 'succeeded', outputSha256: bad }] })),
      (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'invalid_input',
      bad,
    );
    assert.throws(
      () => buildRunProvenanceBundle(baseInput({ steps: [{ nodeId: 'done', status: 'succeeded', inputSha256: bad }] })),
      (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'invalid_input',
      bad,
    );
    assert.throws(
      () => buildRunProvenanceBundle(baseInput({ steps: [{ nodeId: 'done', status: 'succeeded', receiptHash: bad }] })),
      (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'invalid_input',
      bad,
    );
    assert.throws(
      () => buildRunProvenanceBundle(baseInput({ triggerPayload: undefined, triggerPayloadSha256: bad })),
      (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'invalid_input',
      bad,
    );
    assert.throws(
      () =>
        buildRunProvenanceBundle(
          baseInput({
            callbacks: [{ deliveryId: 'cb_1', eventType: 'run.completed', status: 'delivered', payloadSha256: bad }],
          }),
        ),
      (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'invalid_input',
      bad,
    );
  }
  const bundle = buildRunProvenanceBundle(
    baseInput({
      steps: [{ nodeId: 'done', status: 'succeeded', outputSha256: null, inputSha256: null, receiptHash: null }],
    }),
  );
  assert.equal(bundle.steps[0]!.outputSha256, null);
  assert.equal(bundle.steps[0]!.inputSha256, null);
  assert.equal(bundle.steps[0]!.receiptHash, undefined);
  assert.equal(verifyRunProvenanceBundle(clone(bundle)).ok, true);

  const tamperedStep = clone(bundle) as unknown as Record<string, any>;
  tamperedStep.steps[0].outputSha256 = 'not-a-digest';
  assert.ok(codes(tamperedStep).includes('invalid_digest'));

  const tamperedTrigger = clone(bundle) as unknown as Record<string, any>;
  tamperedTrigger.triggerPayloadSha256 = 'not-a-digest';
  assert.ok(codes(tamperedTrigger).includes('invalid_digest'));
});

test('legacy delivered callbacks with payloadHashUnavailable verify while invalid flag combinations fail closed', () => {
  const bundle = buildRunProvenanceBundle(
    baseInput({
      callbacks: [
        {
          deliveryId: 'cb_legacy_delivered',
          eventType: 'run.completed',
          status: 'delivered',
          payloadSha256: null,
          payloadHashUnavailable: true,
          deliveredAt: '2026-12-01T10:00:05.000Z',
        },
      ],
      signingKey: { keyId: 'audit-key-1', secret: hmacKey },
    }),
  );
  assert.equal(bundle.callbacks[0]!.payloadSha256, null);
  assert.equal(bundle.callbacks[0]!.payloadHashUnavailable, true);
  assert.equal(
    verifyRunProvenanceBundle(clone(bundle), { hmacKey, expectedKeyId: 'audit-key-1', requireSignature: true }).ok,
    true,
  );

  const withoutFlag = clone(bundle) as unknown as Record<string, any>;
  delete withoutFlag.callbacks[0].payloadHashUnavailable;
  assert.ok(codes(withoutFlag).includes('invalid_callback_state'));

  const falseFlag = clone(bundle) as unknown as Record<string, any>;
  falseFlag.callbacks[0].payloadHashUnavailable = false;
  assert.ok(codes(falseFlag).includes('invalid_callback'));

  const withDigestAndFlag = clone(bundle) as unknown as Record<string, any>;
  withDigestAndFlag.callbacks[0].payloadSha256 = hash({ ok: true });
  assert.ok(codes(withDigestAndFlag).includes('invalid_callback_state'));

  const withoutDeliveredAt = clone(bundle) as unknown as Record<string, any>;
  withoutDeliveredAt.callbacks[0].deliveredAt = null;
  assert.ok(codes(withoutDeliveredAt).includes('invalid_callback_state'));

  assert.throws(
    () =>
      buildRunProvenanceBundle(
        baseInput({
          callbacks: [
            {
              deliveryId: 'cb_bad_1',
              eventType: 'run.completed',
              status: 'delivered',
              payloadSha256: hash({ ok: true }),
              payloadHashUnavailable: true,
              deliveredAt: '2026-12-01T10:00:05.000Z',
            },
          ],
        }),
      ),
    (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'invalid_input',
  );
  assert.throws(
    () =>
      buildRunProvenanceBundle(
        baseInput({
          callbacks: [
            {
              deliveryId: 'cb_bad_2',
              eventType: 'run.completed',
              status: 'pending',
              payloadSha256: null,
              payloadHashUnavailable: true,
              deliveredAt: null,
            },
          ],
        }),
      ),
    (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'invalid_input',
  );
});

test('callback status validation restricts status to explicit supported enumeration', () => {
  for (const status of ['failed', 'dead_letter', 'blocked', 'snapshot_blocked', 'dropped', 'skipped'] as const) {
    const validBundle = buildRunProvenanceBundle(
      baseInput({
        callbacks: [
          {
            deliveryId: `cb_${status}`,
            eventType: 'run.failed',
            status,
            payloadSha256: null,
            deliveredAt: null,
          },
        ],
      }),
    );
    assert.equal(verifyRunProvenanceBundle(clone(validBundle)).ok, true, status);
  }

  for (const badStatus of ['delivred', 'unknown', 'queued', 'retrying']) {
    assert.throws(
      () =>
        buildRunProvenanceBundle(
          baseInput({
            callbacks: [
              {
                deliveryId: 'cb_typo',
                eventType: 'run.completed',
                status: badStatus,
                payloadSha256: null,
                deliveredAt: null,
              },
            ],
          }),
        ),
      (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'invalid_input',
      badStatus,
    );
  }

  const base = buildRunProvenanceBundle(
    baseInput({
      callbacks: [
        {
          deliveryId: 'cb_valid',
          eventType: 'run.failed',
          status: 'dropped',
          payloadSha256: null,
          deliveredAt: null,
        },
      ],
    }),
  );
  const tamperedStatus = clone(base) as unknown as Record<string, any>;
  tamperedStatus.callbacks[0].status = 'delivred';
  assert.ok(codes(tamperedStatus).includes('invalid_callback_state'));
});

test('provenance bundle marks sanitized external child triggers and enforces flag coherence', () => {
  const sanitized = buildRunProvenanceBundle(
    baseInput({
      triggerPayloadSanitized: true,
      triggerHashUnavailable: true,
      signingKey: { keyId: 'k-san', secret: hmacKey },
    }),
  );
  assert.equal(sanitized.triggerPayloadSanitized, true);
  assert.equal(sanitized.triggerHashUnavailable, true);
  assert.equal(
    verifyRunProvenanceBundle(clone(sanitized), { hmacKey, expectedKeyId: 'k-san', requireSignature: true }).ok,
    true,
  );

  assert.throws(
    () => buildRunProvenanceBundle(baseInput({ triggerPayloadSanitized: true, triggerHashUnavailable: false })),
    (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'invalid_input',
  );

  const missingFlag = clone(sanitized) as unknown as Record<string, any>;
  delete missingFlag.triggerHashUnavailable;
  assert.ok(codes(missingFlag).includes('invalid_field'));
});

test('replayAudit preserves and verifies snapshotCutoffIso, seededStepsSha256 and capturedStepAttempts', () => {
  const seededDigest = hash({ lookup: { output: { total: 42 } } });
  const bundle = buildRunProvenanceBundle(
    baseInput({
      replayAudit: {
        sourceRunId: 'run_src_1',
        fromNodeId: 'notify',
        actorId: 'usr_auditor',
        orgRole: 'admin',
        overridePolicy: false,
        blockedNodes: ['notify'],
        snapshotCutoffIso: '2026-12-01T10:00:02.000Z',
        seededStepsSha256: seededDigest,
        seededStepsDigestEncoding: 'canonical_json',
        capturedStepAttempts: { lookup: 2, check: 1 },
      },
      signingKey: { keyId: 'k-rep', secret: hmacKey },
    }),
  );
  assert.equal(bundle.replayAudit?.snapshotCutoffIso, '2026-12-01T10:00:02.000Z');
  assert.equal(bundle.replayAudit?.seededStepsSha256, seededDigest);
  assert.equal(bundle.replayAudit?.seededStepsDigestEncoding, 'canonical_json');
  assert.deepEqual(bundle.replayAudit?.capturedStepAttempts, { check: 1, lookup: 2 });
  assert.equal(
    verifyRunProvenanceBundle(clone(bundle), { hmacKey, expectedKeyId: 'k-rep', requireSignature: true }).ok,
    true,
  );

  const tampered = clone(bundle) as unknown as Record<string, any>;
  tampered.replayAudit.capturedStepAttempts.lookup = 3;
  assert.ok(codes(tampered).includes('bundle_digest_mismatch'));

  const badCutoff = clone(bundle) as unknown as Record<string, any>;
  badCutoff.replayAudit.snapshotCutoffIso = 'not-a-timestamp';
  assert.ok(codes(badCutoff).includes('invalid_replay_audit'));
});

test('connectToolPins and step tool attribution ignore non-Connect nodes carrying tool and schemaHash', () => {
  const fakePin = `sha256:${'f'.repeat(64)}`;
  const def = {
    schema: 'archway.flows.definition.v1',
    slug: 'noop-metadata-filter',
    title: 'Noop metadata filter',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'noop_meta', type: 'noop', tool: 'fake_tool', schemaHash: fakePin },
      { id: 'tx_meta', type: 'transform', output: { ok: true }, tool: 'fake_tx', schemaHash: fakePin },
      { id: 'http_meta', type: 'http_request', method: 'GET', url: 'https://example.test/x', tool: 'fake_http', schemaHash: fakePin },
      { id: 'real_q', type: 'query', tool: 'shop_getOrder', schemaHash: pinA, args: {} },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'noop_meta' },
      { from: 'noop_meta', port: 'out', to: 'tx_meta' },
      { from: 'tx_meta', port: 'out', to: 'http_meta' },
      { from: 'http_meta', port: 'out', to: 'real_q' },
    ],
  };
  const bundle = buildRunProvenanceBundle(
    baseInput({
      definition: def,
      storedContentSha256: undefined,
      steps: [
        { nodeId: 'noop_meta', status: 'succeeded', startedAt: '2026-12-01T10:00:01.000Z', finishedAt: '2026-12-01T10:00:02.000Z', output: {} },
        { nodeId: 'real_q', status: 'succeeded', startedAt: '2026-12-01T10:00:03.000Z', finishedAt: '2026-12-01T10:00:04.000Z', output: { ok: true } },
      ],
    }),
  );
  assert.deepEqual(bundle.connectToolPins, [{ nodeId: 'real_q', tool: 'shop_getOrder', schemaHash: pinA }]);
  assert.equal(bundle.steps[0]?.toolName, undefined);
  assert.equal(bundle.steps[0]?.schemaHash, undefined);
  assert.equal(bundle.steps[1]?.toolName, 'shop_getOrder');
  assert.equal(bundle.steps[1]?.schemaHash, pinA);
  assert.equal(verifyRunProvenanceBundle(clone(bundle)).ok, true);
});

test('bundle builder rejects contradictory inline values and explicit digests across output, receipt and callback', () => {
  const wrongDigest = `sha256:${'9'.repeat(64)}`;
  assert.throws(
    () =>
      buildRunProvenanceBundle(
        baseInput({
          steps: [{ nodeId: 'lookup', status: 'succeeded', output: { total: 10 }, outputSha256: wrongDigest }],
        }),
      ),
    (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'step_output_hash_mismatch',
  );
  assert.throws(
    () =>
      buildRunProvenanceBundle(
        baseInput({
          steps: [{ nodeId: 'lookup', status: 'succeeded', output: { total: 10 }, receiptId: 'rcpt_1', receiptHash: wrongDigest }],
        }),
      ),
    (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'receipt_hash_mismatch',
  );
  assert.throws(
    () =>
      buildRunProvenanceBundle(
        baseInput({
          callbacks: [
            {
              deliveryId: 'cb_mismatch',
              eventType: 'run.completed',
              status: 'delivered',
              payload: { ok: true },
              payloadSha256: wrongDigest,
              deliveredAt: '2026-12-01T10:00:05.000Z',
            },
          ],
        }),
      ),
    (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'callback_payload_hash_mismatch',
  );

  const matching = buildRunProvenanceBundle(
    baseInput({
      steps: [
        {
          nodeId: 'lookup',
          status: 'succeeded',
          output: { total: 10 },
          outputSha256: hash({ total: 10 }),
          receiptId: 'rcpt_ok',
          receiptHash: `sha256:${sha256Hex('rcpt_ok')}`,
        },
      ],
      callbacks: [
        {
          deliveryId: 'cb_match',
          eventType: 'run.completed',
          status: 'delivered',
          payload: { ok: true },
          payloadSha256: hash({ ok: true }),
          deliveredAt: '2026-12-01T10:00:05.000Z',
        },
      ],
    }),
  );
  assert.equal(verifyRunProvenanceBundle(clone(matching)).ok, true);
});

test('verifyRunProvenanceBundle bounds oversized collections before traversal and caps verification errors', () => {
  const valid = buildRunProvenanceBundle(baseInput());
  const hugeStepsBundle = clone(valid) as unknown as Record<string, any>;
  hugeStepsBundle.steps = new Array(50_000).fill({ seq: 1, nodeId: 'a' });
  const t0 = Date.now();
  const hugeResult = verifyRunProvenanceBundle(hugeStepsBundle);
  const elapsedMs = Date.now() - t0;
  assert.equal(hugeResult.ok, false);
  assert.deepEqual(hugeResult.errors.map(e => e.code), ['too_many_steps']);
  assert.equal(hugeResult.summary.stepCount, 50_000);
  assert.equal(hugeResult.summary.actionCount, 0);
  assert.ok(elapsedMs < 1_000, `Expected fast rejection, took ${elapsedMs}ms`);

  const noisyBundle = clone(valid) as unknown as Record<string, any>;
  noisyBundle.steps = Array.from({ length: 200 }, () => ({ bad: true }));
  const noisyResult = verifyRunProvenanceBundle(noisyBundle);
  assert.equal(noisyResult.ok, false);
  assert.equal(noisyResult.errors.length, 64);
});

test('extractConnectToolPins captures agent schemaHashes from shipped templates and approval input aliases', async () => {
  const { readFileSync } = await import('node:fs');
  const triageTemplate = JSON.parse(
    readFileSync(new URL('../src/templates/helpdesk-vip-ai-triage.flow.json', import.meta.url), 'utf8'),
  );
  const triagePins = extractConnectToolPins(triageTemplate);
  assert.ok(
    triagePins.some(
      pin =>
        pin.nodeId === 'triage' &&
        pin.tool === 'helpdesk_get_ticket' &&
        pin.schemaHash === 'sha256:bd1e7db82926e67408a5bdc80ecb3331521d3282a08bbc130c9bbeb2b9a511ff',
    ),
  );
  assert.ok(
    triagePins.some(
      pin =>
        pin.nodeId === 'triage' &&
        pin.tool === 'helpdesk_get_customer_history' &&
        pin.schemaHash === 'sha256:fa88fa425ec8baace8625a3e5e449feb7a40baee8ededb0239ce71e537267a07',
    ),
  );

  const aliasDef = {
    schema: 'archway.flows.definition.v1',
    slug: 'approval-aliases',
    title: 'Approval aliases',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'ap1', type: 'approval', tool: 'tool_one', schemaHash: pinA },
      { id: 'ap2', type: 'approval', input: { _governed_tool: 'tool_two', _governed_schema_hash: pinB } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'ap1' },
      { from: 'ap1', port: 'approved', to: 'ap2' },
    ],
  };
  assert.deepEqual(extractConnectToolPins(aliasDef), [
    { nodeId: 'ap1', tool: 'tool_one', schemaHash: pinA },
    { nodeId: 'ap2', tool: 'tool_two', schemaHash: pinB },
  ]);
});

test('builder enforces collection limits before traversal, honors worker output.v1 digests, preserves microsecond cutoff, and rejects duplicate step attempts', () => {
  const t0 = Date.now();
  assert.throws(
    () => buildRunProvenanceBundle(baseInput({ steps: new Array(50_000).fill({ nodeId: 'x', status: 'succeeded' }) })),
    (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'too_many_steps',
  );
  assert.ok(Date.now() - t0 < 1_000);

  const workerOut = { total: 42, currency: 'USD' };
  const workerSha = `sha256:${canonicalDigest('archway.flows.output.v1', workerOut)}`;
  const workerBundle = buildRunProvenanceBundle(
    baseInput({
      replayAudit: {
        sourceRunId: 'run_prev',
        fromNodeId: 'lookup',
        snapshotCutoffIso: '2026-12-30T14:59:59.123456Z',
        seededStepsSha256: `sha256:${canonicalDigest('archway.flows.replay-seeds.v2', [['lookup', workerSha]])}`,
        seededStepsDigestEncoding: 'per_step_canonical_sha256',
      },
      steps: [
        {
          nodeId: 'lookup',
          attempt: 1,
          status: 'succeeded',
          startedAt: '2026-12-01T10:00:01.000Z',
          finishedAt: '2026-12-01T10:00:02.000Z',
          output: workerOut,
          outputSha256: workerSha,
        },
      ],
    }),
  );
  assert.equal(workerBundle.steps[0]?.outputSha256, workerSha);
  assert.equal(workerBundle.steps[0]?.outputDigestEncoding, 'archway.flows.output.v1');
  assert.equal(workerBundle.replayAudit?.snapshotCutoffIso, '2026-12-30T14:59:59.123456Z');
  assert.equal(workerBundle.replayAudit?.seededStepsDigestEncoding, 'per_step_canonical_sha256');
  assert.equal(verifyRunProvenanceBundle(clone(workerBundle)).ok, true);

  assert.throws(
    () =>
      buildRunProvenanceBundle(
        baseInput({
          steps: [
            { nodeId: 'lookup', attempt: 1, status: 'succeeded', startedAt: '2026-12-01T10:00:01.000Z', finishedAt: '2026-12-01T10:00:02.000Z', output: { a: 1 } },
            { nodeId: 'lookup', attempt: 1, status: 'failed', startedAt: '2026-12-01T10:00:03.000Z', finishedAt: '2026-12-01T10:00:04.000Z', errorCode: 'BOOM' },
          ],
        }),
      ),
    (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'duplicate_step_attempt',
  );

  const dupBase = buildRunProvenanceBundle(
    baseInput({
      steps: [
        { nodeId: 'lookup', attempt: 1, status: 'succeeded', startedAt: '2026-12-01T10:00:01.000Z', finishedAt: '2026-12-01T10:00:02.000Z', output: { a: 1 } },
        { nodeId: 'lookup', attempt: 2, status: 'failed', startedAt: '2026-12-01T10:00:03.000Z', finishedAt: '2026-12-01T10:00:04.000Z', errorCode: 'BOOM' },
      ],
    }),
  );
  const dupTampered = clone(dupBase) as unknown as Record<string, any>;
  dupTampered.steps[1].attempt = 1;
  assert.ok(codes(dupTampered).includes('duplicate_step_attempt'));

  assert.throws(
    () =>
      buildRunProvenanceBundle(
        baseInput({
          callbacks: [
            { deliveryId: 'cb_dup', eventType: 'run.completed', status: 'delivered', payload: { ok: true }, deliveredAt: '2026-12-01T10:00:05.000Z' },
            { deliveryId: 'cb_dup', eventType: 'run.completed', status: 'delivered', payload: { ok: true }, deliveredAt: '2026-12-01T10:00:06.000Z' },
          ],
        }),
      ),
    (error: unknown) => error instanceof ProvenanceBundleError && error.code === 'duplicate_callback_delivery',
  );

  const dupCbBase = buildRunProvenanceBundle(
    baseInput({
      callbacks: [
        { deliveryId: 'cb_1', eventType: 'run.completed', status: 'delivered', payload: { ok: 1 }, deliveredAt: '2026-12-01T10:00:05.000Z' },
        { deliveryId: 'cb_2', eventType: 'run.completed', status: 'delivered', payload: { ok: 2 }, deliveredAt: '2026-12-01T10:00:06.000Z' },
      ],
    }),
  );
  const dupCbTampered = clone(dupCbBase) as unknown as Record<string, any>;
  dupCbTampered.callbacks[1].deliveryId = 'cb_1';
  assert.ok(codes(dupCbTampered).includes('duplicate_callback_delivery'));
});
