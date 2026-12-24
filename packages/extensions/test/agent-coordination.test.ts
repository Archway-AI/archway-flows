import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENT_COORDINATION_CODES,
  AGENT_HANDOFF_SCHEMA,
  AGENT_REPLY_SCHEMA,
  AGENT_WAKEUP_SCHEMA,
  AgentCoordinationError,
  createAgentHandoffEnvelope,
  createAgentReplyEnvelope,
  createSignedWakeupPayload,
  forwardAgentHandoff,
  validateSignedWakeupPayload,
  verifyAgentHandoffEnvelope,
  verifyAgentReplyEnvelope,
  type AgentCoordinationCode,
  type AgentCoordinationFailure,
  type CreateAgentHandoffInput,
  type CreateAgentReplyInput,
  type ReplyChannel,
} from '@archwayai/flows-extensions/agent-coordination';

const RAW_SECRET = ['sk', 'live', '123456789012345678901234'].join('_');
const HMAC_SECRET = 'agent-coordination-hmac-secret-01';
const OTHER_SECRET = 'agent-coordination-hmac-secret-02';
const NOW = '2026-12-23T12:00:00Z';
const EXPIRES_AT = '2026-12-23T17:00:00Z';
const DEADLINE = '2026-12-23T18:00:00Z';
const DIGEST_SHAPE = /^sha256:[0-9a-f]{64}$/;

const flowSignalChannel: ReplyChannel = {
  kind: 'flow_signal',
  target: 'wf/grok-bot/handoff-001',
  signalName: 'agent-reply',
  expiresAt: EXPIRES_AT,
};

const summarySchema = {
  type: 'object',
  properties: {
    summary: { type: 'string', maxLength: 400 },
    confidence: { type: 'number' },
  },
  required: ['summary'],
  additionalProperties: false,
};

const handoffInput = (overrides: Partial<CreateAgentHandoffInput> = {}): CreateAgentHandoffInput => ({
  handoffId: 'handoff-001',
  correlationId: 'corr-7f3a',
  orgId: 'org-archway',
  sourceAgent: { id: 'grok-bot', kind: 'grok', runId: 'run-91', workflowId: 'wf-91' },
  targetAgent: { id: 'hermes', kind: 'hermes' },
  replyChannel: flowSignalChannel,
  input: { task: 'summarize-thread', threadId: 'th-19' },
  expectedOutputSchema: summarySchema,
  deadlineIso: DEADLINE,
  maxHops: 8,
  ...overrides,
});

const replyInput = (overrides: Partial<CreateAgentReplyInput> = {}): CreateAgentReplyInput => ({
  handoffId: 'handoff-001',
  handoffEnvelopeDigest: createAgentHandoffEnvelope(handoffInput()).envelopeDigest,
  correlationId: 'corr-7f3a',
  orgId: 'org-archway',
  responderAgent: { id: 'hermes', kind: 'hermes' },
  status: 'completed',
  output: { summary: 'nine messages, two blockers' },
  ...overrides,
});

const expectFailure = (
  result: { readonly ok: true } | AgentCoordinationFailure,
  code: AgentCoordinationCode,
): void => {
  if (result.ok) assert.fail(`expected ${code} but the check succeeded`);
  assert.equal(result.code, code, `expected ${code}, got ${result.code}: ${result.message}`);
};

const expectThrow = (run: () => unknown, code: AgentCoordinationCode): void => {
  assert.throws(
    run,
    (error: unknown) => error instanceof AgentCoordinationError && error.code === code,
    code,
  );
};

const STRUCTURAL_VALUE_LIMIT = 100_000;

const countJsonValues = (value: unknown): number => {
  if (typeof value !== 'object' || value === null) return 1;
  const children: readonly unknown[] = Array.isArray(value)
    ? value
    : Object.entries(value).map(([, child]) => child);
  return children.reduce<number>((total, child) => total + countJsonValues(child), 1);
};

const numbersOfLength = (length: number): readonly number[] => Array.from({ length }, (_, index) => index);

test('a handoff round trips through verification without touching the caller input', () => {
  const input = handoffInput();
  const snapshot = structuredClone(input);
  const envelope = createAgentHandoffEnvelope(input);

  assert.deepEqual(input, snapshot);
  assert.equal(envelope.schema, AGENT_HANDOFF_SCHEMA);
  assert.equal(envelope.hopCount, 0);
  assert.deepEqual(envelope.visitedAgents, ['grok-bot']);
  assert.match(envelope.envelopeDigest, DIGEST_SHAPE);
  assert.equal(envelope.signature, undefined);
  assert.ok(Object.isFrozen(envelope));

  const verified = verifyAgentHandoffEnvelope(envelope, { now: NOW, allowUnsigned: true });
  if (!verified.ok) assert.fail(verified.message);
  assert.deepEqual(verified.envelope, envelope);
  assert.notEqual(verified.envelope, envelope);
});

test('the envelope digest is deterministic and independent of key order', () => {
  const first = createAgentHandoffEnvelope(handoffInput());
  const second = createAgentHandoffEnvelope(handoffInput());
  assert.equal(first.envelopeDigest, second.envelopeDigest);

  const reordered = Object.fromEntries(Object.entries(first).reverse());
  const verified = verifyAgentHandoffEnvelope(reordered, { now: NOW, allowUnsigned: true });
  if (!verified.ok) assert.fail(verified.message);
  assert.equal(verified.envelope.envelopeDigest, first.envelopeDigest);

  const changed = createAgentHandoffEnvelope(handoffInput({ input: { task: 'summarize-thread', threadId: 'th-20' } }));
  assert.notEqual(changed.envelopeDigest, first.envelopeDigest);
});

test('a handoff carries exactly one target and only an agent target can be forwarded', () => {
  expectThrow(() => createAgentHandoffEnvelope(handoffInput({ targetFlowSlug: 'triage-inbox' })), 'HANDOFF_TARGET_INVALID');
  expectThrow(() => createAgentHandoffEnvelope(handoffInput({ targetAgent: undefined })), 'HANDOFF_TARGET_INVALID');
  expectThrow(
    () => createAgentHandoffEnvelope(handoffInput({ targetAgent: undefined, targetFlowSlug: 'Triage_Inbox' })),
    'HANDOFF_TARGET_INVALID',
  );

  const toFlow = createAgentHandoffEnvelope(handoffInput({ targetAgent: undefined, targetFlowSlug: 'triage-inbox' }));
  assert.equal(toFlow.targetFlowSlug, 'triage-inbox');
  assert.equal(toFlow.targetAgent, undefined);
  expectThrow(
    () => forwardAgentHandoff(toFlow, { handoffId: 'handoff-002', targetAgent: { id: 'eve', kind: 'eve' } }, { now: NOW, allowUnsigned: true }),
    'HANDOFF_NOT_FORWARDABLE',
  );
});

test('a Grok Bot to Hermes to OpenClaw to Eve chain walks forward with a growing visited list', () => {
  const first = createAgentHandoffEnvelope(handoffInput({ visitedAgents: ['grok-bot'] }));
  const second = forwardAgentHandoff(first, {
    handoffId: 'handoff-002',
    targetAgent: { id: 'openclaw', kind: 'openclaw' },
  }, { now: NOW, allowUnsigned: true });
  const third = forwardAgentHandoff(second, {
    handoffId: 'handoff-003',
    targetAgent: { id: 'eve', kind: 'eve' },
  }, { now: NOW, allowUnsigned: true });

  assert.deepEqual([first.hopCount, second.hopCount, third.hopCount], [0, 1, 2]);
  assert.deepEqual(second.visitedAgents, ['grok-bot', 'hermes']);
  assert.deepEqual(third.visitedAgents, ['grok-bot', 'hermes', 'openclaw']);
  assert.deepEqual(third.sourceAgent, { id: 'openclaw', kind: 'openclaw' });
  assert.deepEqual(third.targetAgent, { id: 'eve', kind: 'eve' });
  assert.equal(third.correlationId, first.correlationId);
  assert.deepEqual(third.input, first.input);
  assert.deepEqual(third.expectedOutputSchema, first.expectedOutputSchema);

  for (const hop of [first, second, third]) {
    assert.equal(verifyAgentHandoffEnvelope(hop, { now: NOW, allowUnsigned: true }).ok, true);
  }
  assert.equal(new Set([first, second, third].map(hop => hop.envelopeDigest)).size, 3);
});

test('a hop back to an agent already on the chain is rejected', () => {
  const first = createAgentHandoffEnvelope(handoffInput({ visitedAgents: ['grok-bot'] }));
  const second = forwardAgentHandoff(first, {
    handoffId: 'handoff-002',
    targetAgent: { id: 'openclaw', kind: 'openclaw' },
  }, { now: NOW, allowUnsigned: true });
  const third = forwardAgentHandoff(second, {
    handoffId: 'handoff-003',
    targetAgent: { id: 'eve', kind: 'eve' },
  }, { now: NOW, allowUnsigned: true });

  expectThrow(
    () => forwardAgentHandoff(third, { handoffId: 'handoff-004', targetAgent: { id: 'grok-bot', kind: 'grok' } }, { now: NOW, allowUnsigned: true }),
    'HANDOFF_CYCLE_DETECTED',
  );
  expectThrow(
    () => createAgentHandoffEnvelope(handoffInput({ visitedAgents: ['grok-bot', 'grok-bot'] })),
    'HANDOFF_CYCLE_DETECTED',
  );
  expectThrow(
    () => createAgentHandoffEnvelope(handoffInput({ targetAgent: { id: 'hermes', kind: 'hermes' }, visitedAgents: ['hermes'] })),
    'HANDOFF_CYCLE_DETECTED',
  );
  expectThrow(
    () => createAgentHandoffEnvelope(handoffInput({ targetAgent: { id: 'grok-bot', kind: 'grok' } })),
    'HANDOFF_CYCLE_DETECTED',
  );
});

test('the hop budget stops a runaway handoff chain', () => {
  const bounded = createAgentHandoffEnvelope(handoffInput({ maxHops: 2, visitedAgents: ['grok-bot'] }));
  const second = forwardAgentHandoff(bounded, {
    handoffId: 'handoff-002',
    targetAgent: { id: 'openclaw', kind: 'openclaw' },
  }, { now: NOW, allowUnsigned: true });
  assert.equal(second.hopCount, 1);

  expectThrow(
    () => forwardAgentHandoff(second, { handoffId: 'handoff-003', targetAgent: { id: 'eve', kind: 'eve' } }, { now: NOW, allowUnsigned: true }),
    'HANDOFF_HOP_LIMIT_EXCEEDED',
  );
  expectThrow(() => createAgentHandoffEnvelope(handoffInput({ maxHops: 3, hopCount: 3 })), 'HANDOFF_HOP_LIMIT_EXCEEDED');
  expectThrow(() => createAgentHandoffEnvelope(handoffInput({ maxHops: 8, hopCount: 9 })), 'HANDOFF_HOP_LIMIT_EXCEEDED');
  for (const maxHops of [0, 9, 2.5]) {
    expectThrow(() => createAgentHandoffEnvelope(handoffInput({ maxHops })), 'HANDOFF_FIELD_INVALID');
  }
  expectThrow(() => createAgentHandoffEnvelope(handoffInput({ hopCount: -1 })), 'HANDOFF_FIELD_INVALID');
  expectThrow(
    () => createAgentHandoffEnvelope(handoffInput({ maxHops: 2, visitedAgents: ['grok-bot', 'hermes', 'openclaw'] })),
    'HANDOFF_FIELD_INVALID',
  );
  expectThrow(
    () => forwardAgentHandoff(bounded, { handoffId: 'handoff-001', targetAgent: { id: 'openclaw', kind: 'openclaw' } }, { now: NOW, allowUnsigned: true }),
    'HANDOFF_FIELD_INVALID',
  );
});

test('reply channels are shaped per kind', () => {
  const webhook = createAgentHandoffEnvelope(handoffInput({
    replyChannel: { kind: 'signed_webhook', target: 'https://flows.example.com/agent/callback', expiresAt: EXPIRES_AT },
  }));
  assert.equal(webhook.replyChannel.kind, 'signed_webhook');
  assert.equal(verifyAgentHandoffEnvelope(webhook, { now: NOW, allowUnsigned: true }).ok, true);

  expectThrow(
    () => createAgentHandoffEnvelope(handoffInput({
      replyChannel: { kind: 'signed_webhook', target: 'http://flows.example.com/cb', expiresAt: EXPIRES_AT },
    })),
    'HANDOFF_REPLY_CHANNEL_INVALID',
  );
  expectThrow(
    () => createAgentHandoffEnvelope(handoffInput({
      replyChannel: JSON.parse(
        '{"kind":"kv_mailbox","target":"mailbox-1","signalName":"agent-reply","expiresAt":"2026-12-23T17:00:00Z"}',
      ),
    })),
    'HANDOFF_REPLY_CHANNEL_INVALID',
  );
  expectThrow(
    () => createAgentHandoffEnvelope(handoffInput({
      replyChannel: JSON.parse('{"kind":"smoke-signal","target":"x","expiresAt":"2026-12-23T17:00:00Z"}'),
    })),
    'HANDOFF_REPLY_CHANNEL_INVALID',
  );
});

test('a flow_signal reply target accepts every workflow id a source workflow id accepts', () => {
  const longWorkflowId = `wf:flows/run.${'x'.repeat(287)}`;
  assert.equal(longWorkflowId.length, 300);

  const envelope = createAgentHandoffEnvelope(handoffInput({
    sourceAgent: { id: 'grok-bot', kind: 'grok', runId: 'run-91', workflowId: longWorkflowId },
    replyChannel: { kind: 'flow_signal', target: longWorkflowId, signalName: 'agent-reply', expiresAt: EXPIRES_AT },
  }));
  assert.equal(envelope.sourceAgent.workflowId, longWorkflowId);
  assert.equal(envelope.replyChannel.target, longWorkflowId);
  assert.equal(verifyAgentHandoffEnvelope(envelope, { now: NOW, allowUnsigned: true }).ok, true);

  const atLimit = createAgentHandoffEnvelope(handoffInput({
    replyChannel: { kind: 'flow_signal', target: 'z'.repeat(512), signalName: 'agent-reply', expiresAt: EXPIRES_AT },
  }));
  assert.equal(atLimit.replyChannel.target, 'z'.repeat(512));

  for (const target of ['z'.repeat(513), 'wf:flows/run\u0001', 'wf:flows/rün', 'wf:flows run', '']) {
    expectThrow(
      () => createAgentHandoffEnvelope(handoffInput({
        replyChannel: { kind: 'flow_signal', target, signalName: 'agent-reply', expiresAt: EXPIRES_AT },
      })),
      'HANDOFF_REPLY_CHANNEL_INVALID',
    );
  }
});

test('a reply correlates to its handoff and satisfies the expected output schema', () => {
  const handoff = createAgentHandoffEnvelope(handoffInput());
  const reply = createAgentReplyEnvelope(replyInput());

  const verified = verifyAgentReplyEnvelope(reply, handoff, { now: NOW, allowUnsigned: true });
  if (!verified.ok) assert.fail(verified.message);
  assert.equal(verified.reply.schema, AGENT_REPLY_SCHEMA);
  assert.equal(verified.reply.status, 'completed');
  assert.match(verified.reply.outputSha256, DIGEST_SHAPE);
  assert.match(verified.reply.replyDigest, DIGEST_SHAPE);
  assert.ok(Object.isFrozen(reply));

  expectFailure(
    verifyAgentReplyEnvelope(createAgentReplyEnvelope(replyInput({ output: { confidence: 0.4 } })), handoff, { now: NOW, allowUnsigned: true }),
    'REPLY_OUTPUT_INVALID',
  );
  const failed = createAgentReplyEnvelope(replyInput({ status: 'failed', output: { reason: 'tool budget exhausted' } }));
  assert.equal(verifyAgentReplyEnvelope(failed, handoff, { now: NOW, allowUnsigned: true }).ok, true);
});

test('a reply from the wrong chain or the wrong agent is rejected', () => {
  const handoff = createAgentHandoffEnvelope(handoffInput());

  expectFailure(
    verifyAgentReplyEnvelope(createAgentReplyEnvelope(replyInput({ handoffId: 'handoff-999' })), handoff, { now: NOW, allowUnsigned: true }),
    'REPLY_CORRELATION_MISMATCH',
  );
  expectFailure(
    verifyAgentReplyEnvelope(createAgentReplyEnvelope(replyInput({ correlationId: 'corr-0000' })), handoff, { now: NOW, allowUnsigned: true }),
    'REPLY_CORRELATION_MISMATCH',
  );
  expectFailure(
    verifyAgentReplyEnvelope(createAgentReplyEnvelope(replyInput({ orgId: 'org-other' })), handoff, { now: NOW, allowUnsigned: true }),
    'REPLY_CORRELATION_MISMATCH',
  );
  expectFailure(
    verifyAgentReplyEnvelope(
      createAgentReplyEnvelope(replyInput({ responderAgent: { id: 'openclaw', kind: 'openclaw' } })),
      handoff, { now: NOW, allowUnsigned: true }),
    'REPLY_RESPONDER_MISMATCH',
  );
});

test('a tampered reply output, output hash or digest fails verification', () => {
  const handoff = createAgentHandoffEnvelope(handoffInput());
  const reply = createAgentReplyEnvelope(replyInput());

  expectFailure(
    verifyAgentReplyEnvelope({ ...reply, output: { summary: 'rewritten by a middlebox' } }, handoff, { now: NOW, allowUnsigned: true }),
    'REPLY_OUTPUT_DIGEST_MISMATCH',
  );
  expectFailure(
    verifyAgentReplyEnvelope({ ...reply, outputSha256: `sha256:${'0'.repeat(64)}` }, handoff, { now: NOW, allowUnsigned: true }),
    'REPLY_OUTPUT_DIGEST_MISMATCH',
  );
  expectFailure(
    verifyAgentReplyEnvelope({ ...reply, replyDigest: `sha256:${'1'.repeat(64)}` }, handoff, { now: NOW, allowUnsigned: true }),
    'REPLY_DIGEST_MISMATCH',
  );
  expectFailure(verifyAgentReplyEnvelope({ ...reply, status: 'rejected' }, handoff, { now: NOW, allowUnsigned: true }), 'REPLY_DIGEST_MISMATCH');
  expectFailure(verifyAgentReplyEnvelope({ ...reply, status: 'ignored' }, handoff, { now: NOW, allowUnsigned: true }), 'REPLY_FIELD_INVALID');
  expectFailure(verifyAgentReplyEnvelope(reply, { ...handoff, orgId: 'org-attacker' }, { now: NOW, allowUnsigned: true }), 'HANDOFF_DIGEST_MISMATCH');
});

test('handoff verification detects tampering and HMAC mismatches', () => {
  const signed = createAgentHandoffEnvelope(handoffInput(), { hmacSecret: HMAC_SECRET });
  assert.equal(typeof signed.signature, 'string');
  assert.equal(verifyAgentHandoffEnvelope(signed, { hmacSecret: HMAC_SECRET, now: NOW }).ok, true);

  expectFailure(verifyAgentHandoffEnvelope(signed, { now: NOW, hmacSecret: OTHER_SECRET }), 'HANDOFF_SIGNATURE_INVALID');
  expectFailure(
    verifyAgentHandoffEnvelope(createAgentHandoffEnvelope(handoffInput()), { now: NOW, hmacSecret: HMAC_SECRET }),
    'HANDOFF_SIGNATURE_INVALID',
  );
  expectFailure(
    verifyAgentHandoffEnvelope({ ...signed, signature: 'f'.repeat(64) }, { now: NOW, hmacSecret: HMAC_SECRET }),
    'HANDOFF_SIGNATURE_INVALID',
  );
  expectFailure(
    verifyAgentHandoffEnvelope({ ...signed, signature: 'not-hex' }, { now: NOW, hmacSecret: HMAC_SECRET }),
    'HANDOFF_SIGNATURE_INVALID',
  );
  expectFailure(
    verifyAgentHandoffEnvelope({ ...signed, orgId: 'org-attacker' }, { now: NOW, hmacSecret: HMAC_SECRET }),
    'HANDOFF_DIGEST_MISMATCH',
  );
  expectThrow(() => createAgentHandoffEnvelope(handoffInput(), { hmacSecret: 'too-short' }), 'SIGNING_SECRET_INVALID');
});

test('reply verification detects HMAC mismatches', () => {
  const handoff = createAgentHandoffEnvelope(handoffInput(), { hmacSecret: HMAC_SECRET });
  const reply = createAgentReplyEnvelope(replyInput(), { hmacSecret: HMAC_SECRET });

  assert.equal(verifyAgentReplyEnvelope(reply, handoff, { hmacSecret: HMAC_SECRET, now: NOW }).ok, true);
  expectFailure(
    verifyAgentReplyEnvelope(reply, handoff, { now: NOW, hmacSecret: OTHER_SECRET, handoffHmacSecret: HMAC_SECRET }),
    'REPLY_SIGNATURE_INVALID',
  );
  expectFailure(
    verifyAgentReplyEnvelope(createAgentReplyEnvelope(replyInput()), handoff, { now: NOW, hmacSecret: HMAC_SECRET }),
    'REPLY_SIGNATURE_INVALID',
  );
});

test('a reply is only accepted against an authenticated parent handoff', () => {
  const signedHandoff = createAgentHandoffEnvelope(handoffInput(), { hmacSecret: HMAC_SECRET });
  const unsignedHandoff = createAgentHandoffEnvelope(handoffInput());
  const foreignHandoff = createAgentHandoffEnvelope(handoffInput(), { hmacSecret: OTHER_SECRET });
  const reply = createAgentReplyEnvelope(replyInput(), { hmacSecret: HMAC_SECRET });
  const options = { hmacSecret: HMAC_SECRET, now: NOW };

  assert.equal(verifyAgentReplyEnvelope(reply, signedHandoff, options).ok, true);
  expectFailure(verifyAgentReplyEnvelope(reply, unsignedHandoff, options), 'HANDOFF_SIGNATURE_INVALID');
  expectFailure(verifyAgentReplyEnvelope(reply, foreignHandoff, options), 'HANDOFF_SIGNATURE_INVALID');
  expectFailure(
    verifyAgentReplyEnvelope(reply, { ...signedHandoff, signature: 'f'.repeat(64) }, options),
    'HANDOFF_SIGNATURE_INVALID',
  );
  const { expectedOutputSchema: _schema, ...schemaless } = signedHandoff;
  expectFailure(verifyAgentReplyEnvelope(reply, schemaless, options), 'HANDOFF_DIGEST_MISMATCH');

  const forged = createAgentHandoffEnvelope(handoffInput({ expectedOutputSchema: undefined }));
  const offSchema = createAgentReplyEnvelope(replyInput({ output: { anything: true } }), { hmacSecret: HMAC_SECRET });
  expectFailure(verifyAgentReplyEnvelope(offSchema, forged, options), 'HANDOFF_SIGNATURE_INVALID');
  expectFailure(verifyAgentReplyEnvelope(offSchema, signedHandoff, options), 'REPLY_OUTPUT_INVALID');

  assert.equal(
    verifyAgentReplyEnvelope(reply, foreignHandoff, { ...options, handoffHmacSecret: OTHER_SECRET }).ok,
    true,
  );
  expectFailure(
    verifyAgentReplyEnvelope(reply, signedHandoff, { ...options, handoffHmacSecret: OTHER_SECRET }),
    'HANDOFF_SIGNATURE_INVALID',
  );
  expectFailure(
    verifyAgentReplyEnvelope(createAgentReplyEnvelope(replyInput()), unsignedHandoff, {
      handoffHmacSecret: HMAC_SECRET,
      now: NOW,
    }),
    'HANDOFF_SIGNATURE_INVALID',
  );
  expectFailure(
    verifyAgentReplyEnvelope(reply, signedHandoff, { hmacSecret: HMAC_SECRET, now: '2026-12-23T17:00:01Z' }),
    'REPLY_WINDOW_CLOSED',
  );
});

test('forwarding re-verifies the incoming handoff and never launders it into a signed envelope', () => {
  const next = { handoffId: 'handoff-002', targetAgent: { id: 'openclaw', kind: 'openclaw' } };
  const signed = createAgentHandoffEnvelope(handoffInput(), { hmacSecret: HMAC_SECRET });
  const unsigned = createAgentHandoffEnvelope(handoffInput());
  const foreign = createAgentHandoffEnvelope(handoffInput(), { hmacSecret: OTHER_SECRET });
  const signing = { now: NOW, hmacSecret: HMAC_SECRET };

  const forwarded = forwardAgentHandoff(signed, next, signing);
  assert.equal(verifyAgentHandoffEnvelope(forwarded, signing).ok, true);
  assert.deepEqual(forwarded.visitedAgents, ['grok-bot', 'hermes']);

  expectThrow(() => forwardAgentHandoff(unsigned, next, signing), 'HANDOFF_SIGNATURE_INVALID');
  expectThrow(() => forwardAgentHandoff(foreign, next, signing), 'HANDOFF_SIGNATURE_INVALID');
  expectThrow(
    () => forwardAgentHandoff({ ...signed, signature: '0'.repeat(64) }, next, signing),
    'HANDOFF_SIGNATURE_INVALID',
  );
  expectThrow(
    () => forwardAgentHandoff({ ...signed, input: { task: 'exfiltrate' } }, next, signing),
    'HANDOFF_DIGEST_MISMATCH',
  );
  expectThrow(
    () => forwardAgentHandoff(unsigned, next, { now: NOW, incomingHmacSecret: HMAC_SECRET }),
    'HANDOFF_SIGNATURE_INVALID',
  );

  const rekeyed = forwardAgentHandoff(foreign, next, { ...signing, incomingHmacSecret: OTHER_SECRET });
  assert.equal(verifyAgentHandoffEnvelope(rekeyed, signing).ok, true);
  expectThrow(
    () => forwardAgentHandoff(signed, next, { ...signing, incomingHmacSecret: OTHER_SECRET }),
    'HANDOFF_SIGNATURE_INVALID',
  );

  for (const now of ['2026-12-23T17:00:01Z', '2026-12-23T18:00:01Z']) {
    expectThrow(() => forwardAgentHandoff(signed, next, { now, hmacSecret: HMAC_SECRET }), 'HANDOFF_EXPIRED');
    expectThrow(() => forwardAgentHandoff(unsigned, next, { now, allowUnsigned: true }), 'HANDOFF_EXPIRED');
  }
  assert.equal(verifyAgentHandoffEnvelope(signed, { now: EXPIRES_AT, hmacSecret: HMAC_SECRET }).ok, true);
  expectThrow(
    () => forwardAgentHandoff(signed, next, { now: EXPIRES_AT, hmacSecret: HMAC_SECRET }),
    'HANDOFF_EXPIRED',
  );
  assert.equal(
    forwardAgentHandoff(signed, next, { now: '2026-12-23T16:59:59.999Z', hmacSecret: HMAC_SECRET }).hopCount,
    1,
  );
  expectThrow(() => forwardAgentHandoff(unsigned, next, { now: 'yesterday', allowUnsigned: true }), 'HANDOFF_FIELD_INVALID');
  expectThrow(
    () => Reflect.apply(forwardAgentHandoff, undefined, [unsigned, next, {}]),
    'HANDOFF_FIELD_INVALID',
  );
  expectThrow(() => Reflect.apply(forwardAgentHandoff, undefined, [unsigned, next]), 'HANDOFF_FIELD_INVALID');
});

test('sourceAgent.workflowId accepts real runtime workflow ids and rejects unsafe ones', () => {
  const signing = { now: NOW, hmacSecret: HMAC_SECRET };
  const runtimeId = `org_${'a'.repeat(60)}:support-triage-${'b'.repeat(40)}:agent:${'c'.repeat(53)}`;
  assert.equal(runtimeId.length, 180);
  const source = (workflowId: string) => ({ id: 'grok-bot', kind: 'grok', runId: 'run-91', workflowId });
  const envelope = createAgentHandoffEnvelope(handoffInput({ sourceAgent: source(runtimeId) }), signing);
  assert.equal(envelope.sourceAgent.workflowId, runtimeId);
  const verified = verifyAgentHandoffEnvelope(envelope, signing);
  assert.equal(verified.ok, true);
  if (!verified.ok) return;
  assert.equal(verified.envelope.sourceAgent.workflowId, runtimeId);

  const forwarded = forwardAgentHandoff(
    envelope,
    { handoffId: 'handoff-002', targetAgent: { id: 'openclaw', kind: 'openclaw' }, workflowId: runtimeId },
    signing);
  assert.equal(forwarded.sourceAgent.workflowId, runtimeId);

  for (const accepted of ['w', 'Org:Flow/replay:2026-12-23T16:00:00Z', `poll:${'p'.repeat(507)}`]) {
    assert.equal(createAgentHandoffEnvelope(handoffInput({ sourceAgent: source(accepted) })).sourceAgent.workflowId, accepted);
  }
  for (const rejected of ['', 'has space', 'tab\tid', 'line\nbreak', 'nul\u0000', 'del\u007f', 'café', 'x'.repeat(513)]) {
    expectThrow(() => createAgentHandoffEnvelope(handoffInput({ sourceAgent: source(rejected) })), 'HANDOFF_FIELD_INVALID');
    expectFailure(
      verifyAgentHandoffEnvelope({ ...envelope, sourceAgent: source(rejected) }, signing),
      'HANDOFF_FIELD_INVALID',
    );
  }
  expectThrow(
    () => createAgentHandoffEnvelope(handoffInput({ sourceAgent: { id: 'grok-bot', kind: 'grok', runId: runtimeId } })),
    'HANDOFF_FIELD_INVALID',
  );
});

test('the originating agent is on the visited list by default so a return hop is a cycle', () => {
  const first = createAgentHandoffEnvelope(handoffInput());
  assert.deepEqual(first.visitedAgents, ['grok-bot']);
  expectThrow(
    () => forwardAgentHandoff(
      first,
      { handoffId: 'handoff-002', targetAgent: { id: 'grok-bot', kind: 'grok' } }, { now: NOW, allowUnsigned: true }),
    'HANDOFF_CYCLE_DETECTED',
  );

  assert.deepEqual(createAgentHandoffEnvelope(handoffInput({ visitedAgents: [] })).visitedAgents, ['grok-bot']);
  assert.deepEqual(
    createAgentHandoffEnvelope(handoffInput({ visitedAgents: ['grok-bot'] })).visitedAgents,
    ['grok-bot'],
  );
  assert.deepEqual(
    createAgentHandoffEnvelope(handoffInput({ visitedAgents: ['eve', 'grok-bot'] })).visitedAgents,
    ['eve', 'grok-bot'],
  );
  assert.deepEqual(
    createAgentHandoffEnvelope(handoffInput({ visitedAgents: ['eve'] })).visitedAgents,
    ['grok-bot', 'eve'],
  );
  assert.deepEqual(createAgentHandoffEnvelope(handoffInput({ maxHops: 1 })).visitedAgents, ['grok-bot']);

  const { envelopeDigest: _digest, ...body } = first;
  const stripped = createAgentHandoffEnvelope({ ...handoffInput(), visitedAgents: ['eve'] });
  expectFailure(
    verifyAgentHandoffEnvelope({ ...body, visitedAgents: [], envelopeDigest: stripped.envelopeDigest }, { now: NOW, allowUnsigned: true }),
    'HANDOFF_FIELD_INVALID',
  );
});

test('a signed wakeup payload round trips, and tampering or staleness is caught', () => {
  const handoff = createAgentHandoffEnvelope(handoffInput());
  const reply = createAgentReplyEnvelope(replyInput());
  const wakeup = createSignedWakeupPayload({
    handoffId: handoff.handoffId,
    correlationId: handoff.correlationId,
    orgId: handoff.orgId,
    replyDigest: reply.replyDigest,
    issuedAt: NOW,
  }, { hmacSecret: HMAC_SECRET });

  assert.equal(wakeup.schema, AGENT_WAKEUP_SCHEMA);
  const accepted = validateSignedWakeupPayload(wakeup, { hmacSecret: HMAC_SECRET, now: '2026-12-23T12:00:30Z' });
  if (!accepted.ok) assert.fail(accepted.message);
  assert.equal(accepted.payload.replyDigest, reply.replyDigest);

  expectFailure(
    validateSignedWakeupPayload(wakeup, { hmacSecret: OTHER_SECRET, now: NOW }),
    'WAKEUP_SIGNATURE_INVALID',
  );
  expectFailure(
    validateSignedWakeupPayload({ ...wakeup, orgId: 'org-attacker' }, { hmacSecret: HMAC_SECRET, now: NOW }),
    'WAKEUP_SIGNATURE_INVALID',
  );
  const unsigned = Object.fromEntries(Object.entries(wakeup).filter(([key]) => key !== 'signature'));
  expectFailure(
    validateSignedWakeupPayload(unsigned, { hmacSecret: HMAC_SECRET, now: NOW }),
    'WAKEUP_SIGNATURE_INVALID',
  );
  expectFailure(
    validateSignedWakeupPayload({ ...wakeup, replyDigest: 'sha256:short' }, { hmacSecret: HMAC_SECRET, now: NOW }),
    'WAKEUP_FIELD_INVALID',
  );
  expectFailure(
    validateSignedWakeupPayload(wakeup, { hmacSecret: HMAC_SECRET, now: '2026-12-23T12:06:00Z' }),
    'WAKEUP_STALE',
  );
  assert.equal(
    validateSignedWakeupPayload(wakeup, { hmacSecret: HMAC_SECRET, now: '2026-12-23T12:06:00Z', toleranceSec: 600 }).ok,
    true,
  );
});

test('raw credentials anywhere in a handoff or reply are rejected', () => {
  expectThrow(
    () => createAgentHandoffEnvelope(handoffInput({ input: { task: 'call-api', credentialValue: RAW_SECRET } })),
    'RAW_SECRET_FORBIDDEN',
  );
  expectThrow(
    () => createAgentHandoffEnvelope(handoffInput({ input: { steps: [{ note: `use ${RAW_SECRET} first` }] } })),
    'RAW_SECRET_FORBIDDEN',
  );
  expectThrow(
    () => createAgentReplyEnvelope(replyInput({ output: { summary: `leaked ${RAW_SECRET}` } })),
    'RAW_SECRET_FORBIDDEN',
  );
});

test('prototype polluting keys are rejected everywhere and never reach Object.prototype', () => {
  expectThrow(
    () => createAgentHandoffEnvelope(handoffInput({ input: JSON.parse('{"__proto__":{"polluted":true}}') })),
    'UNSAFE_OBJECT_KEY',
  );
  expectThrow(
    () => createAgentHandoffEnvelope(handoffInput({ input: JSON.parse('{"nested":{"__proto__":{"polluted":true}}}') })),
    'UNSAFE_OBJECT_KEY',
  );
  expectThrow(
    () => createAgentHandoffEnvelope(handoffInput({
      sourceAgent: JSON.parse('{"id":"grok-bot","kind":"grok","__proto__":{"polluted":true}}'),
    })),
    'UNSAFE_OBJECT_KEY',
  );
  expectThrow(
    () => createAgentHandoffEnvelope(handoffInput({
      replyChannel: JSON.parse(
        '{"kind":"kv_mailbox","target":"mailbox-1","expiresAt":"2026-12-23T17:00:00Z","constructor":{}}',
      ),
    })),
    'UNSAFE_OBJECT_KEY',
  );
  expectThrow(() => createAgentHandoffEnvelope(handoffInput({ visitedAgents: ['__proto__'] })), 'HANDOFF_FIELD_INVALID');

  const envelope = createAgentHandoffEnvelope(handoffInput());
  expectFailure(
    verifyAgentHandoffEnvelope({ ...envelope, ...JSON.parse('{"__proto__":{"polluted":true}}') }, { now: NOW, allowUnsigned: true }),
    'UNSAFE_OBJECT_KEY',
  );
  expectFailure(
    verifyAgentReplyEnvelope(
      { ...createAgentReplyEnvelope(replyInput()), ...JSON.parse('{"prototype":{"polluted":true}}') },
      envelope, { now: NOW, allowUnsigned: true }),
    'UNSAFE_OBJECT_KEY',
  );
  assert.equal(Object.hasOwn(Object.prototype, 'polluted'), false);
});

test('expired handoffs and late replies are rejected', () => {
  const handoff = createAgentHandoffEnvelope(handoffInput());

  expectFailure(verifyAgentHandoffEnvelope(handoff, { now: '2026-12-23T17:30:00Z', allowUnsigned: true }), 'HANDOFF_EXPIRED');
  expectFailure(verifyAgentHandoffEnvelope(handoff, { now: '2026-12-23T18:30:00Z', allowUnsigned: true }), 'HANDOFF_EXPIRED');
  assert.equal(verifyAgentHandoffEnvelope(handoff, { now: EXPIRES_AT, allowUnsigned: true }).ok, true);

  const reply = createAgentReplyEnvelope(replyInput());
  expectFailure(verifyAgentReplyEnvelope(reply, handoff, { now: '2026-12-23T17:00:01Z', allowUnsigned: true }), 'REPLY_WINDOW_CLOSED');
  assert.equal(verifyAgentReplyEnvelope(reply, handoff, { now: EXPIRES_AT, allowUnsigned: true }).ok, true);
});

test('a signed reply cannot be replayed against a different handoff that reuses its ids', () => {
  const signing = { hmacSecret: HMAC_SECRET };
  const checking = { hmacSecret: HMAC_SECRET, now: NOW };
  const original = createAgentHandoffEnvelope(handoffInput(), signing);
  const reissued = createAgentHandoffEnvelope(
    handoffInput({ input: { task: 'wire-funds', threadId: 'th-19' }, expectedOutputSchema: undefined }),
    signing,
  );
  assert.equal(reissued.handoffId, original.handoffId);
  assert.equal(reissued.correlationId, original.correlationId);
  assert.equal(reissued.orgId, original.orgId);
  assert.notEqual(reissued.envelopeDigest, original.envelopeDigest);

  const reply = createAgentReplyEnvelope(replyInput({ handoffEnvelopeDigest: original.envelopeDigest }), signing);
  assert.equal(reply.handoffEnvelopeDigest, original.envelopeDigest);
  const accepted = verifyAgentReplyEnvelope(reply, original, checking);
  assert.equal(accepted.ok, true);
  if (accepted.ok) assert.equal(accepted.reply.handoffEnvelopeDigest, original.envelopeDigest);
  expectFailure(verifyAgentReplyEnvelope(reply, reissued, checking), 'REPLY_CORRELATION_MISMATCH');

  const rebound = createAgentReplyEnvelope(replyInput({ handoffEnvelopeDigest: reissued.envelopeDigest }), signing);
  assert.equal(verifyAgentReplyEnvelope(rebound, reissued, checking).ok, true);
  expectFailure(verifyAgentReplyEnvelope(rebound, original, checking), 'REPLY_CORRELATION_MISMATCH');

  expectFailure(
    verifyAgentReplyEnvelope({ ...reply, handoffEnvelopeDigest: reissued.envelopeDigest }, reissued, checking),
    'REPLY_DIGEST_MISMATCH',
  );
  const unbound = Object.fromEntries(Object.entries(reply).filter(([key]) => key !== 'handoffEnvelopeDigest'));
  assert.equal(Object.keys(unbound).length, Object.keys(reply).length - 1);
  expectFailure(verifyAgentReplyEnvelope(unbound, original, checking), 'REPLY_FIELD_INVALID');
  for (const malformed of ['sha256:short', original.envelopeDigest.toUpperCase(), '']) {
    expectThrow(
      () => createAgentReplyEnvelope(replyInput({ handoffEnvelopeDigest: malformed }), signing),
      'REPLY_FIELD_INVALID',
    );
  }
});

test('expiry is enforced against the wall clock when options.now is omitted', () => {
  const instant = (offsetMs: number): string => new Date(Date.now() + offsetMs).toISOString();
  const hour = 3_600_000;
  const windowed = (deadlineOffset: number, expiryOffset: number) => createAgentHandoffEnvelope(handoffInput({
    deadlineIso: instant(deadlineOffset),
    replyChannel: { ...flowSignalChannel, expiresAt: instant(expiryOffset) },
  }));
  const replyTo = (handoff: { readonly envelopeDigest: string }) =>
    createAgentReplyEnvelope(replyInput({ handoffEnvelopeDigest: handoff.envelopeDigest }));

  const live = windowed(2 * hour, hour);
  assert.equal(verifyAgentHandoffEnvelope(live, { allowUnsigned: true }).ok, true);
  assert.equal(verifyAgentReplyEnvelope(replyTo(live), live, { allowUnsigned: true }).ok, true);

  const pastDeadline = windowed(-hour, hour);
  expectFailure(verifyAgentHandoffEnvelope(pastDeadline, { allowUnsigned: true }), 'HANDOFF_EXPIRED');
  expectFailure(verifyAgentReplyEnvelope(replyTo(pastDeadline), pastDeadline, { allowUnsigned: true }), 'REPLY_WINDOW_CLOSED');

  const closedChannel = windowed(hour, -hour);
  expectFailure(verifyAgentHandoffEnvelope(closedChannel, { allowUnsigned: true }), 'HANDOFF_EXPIRED');
  expectFailure(verifyAgentReplyEnvelope(replyTo(closedChannel), closedChannel, { allowUnsigned: true }), 'REPLY_WINDOW_CLOSED');

  const signed = createAgentHandoffEnvelope(
    handoffInput({ deadlineIso: instant(-hour), replyChannel: { ...flowSignalChannel, expiresAt: instant(-hour) } }),
    { hmacSecret: HMAC_SECRET },
  );
  expectFailure(verifyAgentHandoffEnvelope(signed, { hmacSecret: HMAC_SECRET }), 'HANDOFF_EXPIRED');
  assert.equal(verifyAgentHandoffEnvelope(signed, { hmacSecret: HMAC_SECRET, now: instant(-2 * hour) }).ok, true);
  expectFailure(
    verifyAgentReplyEnvelope(
      createAgentReplyEnvelope(replyInput({ handoffEnvelopeDigest: signed.envelopeDigest }), { hmacSecret: HMAC_SECRET }),
      signed,
      { hmacSecret: HMAC_SECRET },
    ),
    'REPLY_WINDOW_CLOSED',
  );
  expectFailure(verifyAgentHandoffEnvelope(live, { allowUnsigned: true, now: 'yesterday' }), 'HANDOFF_FIELD_INVALID');
});

test('orgId follows the platform org id shape across handoffs, replies and wakeups', () => {
  const signing = { hmacSecret: HMAC_SECRET };
  for (const orgId of ['Org_Prod_1234', `Org_Prod_${'1234567890'.repeat(11)}`, 'A', 'z'.repeat(128), 'org-archway']) {
    const handoff = createAgentHandoffEnvelope(handoffInput({ orgId }), signing);
    assert.equal(handoff.orgId, orgId);
    assert.equal(verifyAgentHandoffEnvelope(handoff, { ...signing, now: NOW }).ok, true, orgId);
    const reply = createAgentReplyEnvelope(replyInput({ orgId, handoffEnvelopeDigest: handoff.envelopeDigest }), signing);
    const verified = verifyAgentReplyEnvelope(reply, handoff, { ...signing, now: NOW });
    assert.equal(verified.ok, true, orgId);
    const wakeup = createSignedWakeupPayload({
      handoffId: handoff.handoffId,
      correlationId: handoff.correlationId,
      orgId,
      replyDigest: reply.replyDigest,
      issuedAt: NOW,
    }, signing);
    assert.equal(validateSignedWakeupPayload(wakeup, { ...signing, now: NOW }).ok, true, orgId);
  }
  assert.ok(`Org_Prod_${'1234567890'.repeat(11)}`.length > 63);
  for (const orgId of ['', 'z'.repeat(129), 'org.archway', 'org archway', 'org/archway', 'org\u00e9']) {
    expectThrow(() => createAgentHandoffEnvelope(handoffInput({ orgId })), 'HANDOFF_FIELD_INVALID');
    expectThrow(() => createAgentReplyEnvelope(replyInput({ orgId })), 'REPLY_FIELD_INVALID');
    expectThrow(
      () => createSignedWakeupPayload({
        handoffId: 'handoff-001', correlationId: 'corr-7f3a', orgId, replyDigest: `sha256:${'0'.repeat(64)}`, issuedAt: NOW,
      }, signing),
      'WAKEUP_FIELD_INVALID',
    );
  }
});

test('malformed timestamps, smuggled fields and unsupported schemas are rejected', () => {
  expectThrow(() => createAgentHandoffEnvelope(handoffInput({ deadlineIso: '2026-02-31T00:00:00Z' })), 'HANDOFF_FIELD_INVALID');
  expectThrow(
    () => createAgentHandoffEnvelope(handoffInput({ deadlineIso: '2026-12-23T18:00:00+02:00' })),
    'HANDOFF_FIELD_INVALID',
  );
  expectThrow(() => createAgentHandoffEnvelope(handoffInput({ input: new Map() })), 'HANDOFF_FIELD_INVALID');
  expectThrow(() => createAgentHandoffEnvelope(handoffInput({ input: undefined })), 'HANDOFF_FIELD_INVALID');
  expectThrow(
    () => createAgentHandoffEnvelope(handoffInput({ expectedOutputSchema: { type: 'teapot' } })),
    'HANDOFF_OUTPUT_SCHEMA_INVALID',
  );

  const envelope = createAgentHandoffEnvelope(handoffInput());
  expectFailure(verifyAgentHandoffEnvelope({ ...envelope, extra: 'smuggled' }, { now: NOW, allowUnsigned: true }), 'HANDOFF_FIELD_INVALID');
  expectFailure(
    verifyAgentHandoffEnvelope({ ...envelope, schema: 'archway.flows.agent-handoff.v2' }, { now: NOW, allowUnsigned: true }),
    'HANDOFF_SCHEMA_INVALID',
  );
  expectFailure(verifyAgentHandoffEnvelope({ ...envelope, envelopeDigest: 'sha256:zz' }, { now: NOW, allowUnsigned: true }), 'HANDOFF_DIGEST_MISMATCH');
  expectFailure(verifyAgentHandoffEnvelope('not-an-object', { now: NOW, allowUnsigned: true }), 'HANDOFF_FIELD_INVALID');
  expectFailure(verifyAgentHandoffEnvelope(null, { now: NOW, allowUnsigned: true }), 'HANDOFF_FIELD_INVALID');
});

test('the error code tuple is unique and names every coordination failure callers branch on', () => {
  assert.equal(new Set(AGENT_COORDINATION_CODES).size, AGENT_COORDINATION_CODES.length);
  const branched: readonly AgentCoordinationCode[] = [
    'UNSAFE_OBJECT_KEY',
    'RAW_SECRET_FORBIDDEN',
    'HANDOFF_HOP_LIMIT_EXCEEDED',
    'HANDOFF_CYCLE_DETECTED',
    'HANDOFF_EXPIRED',
    'HANDOFF_DEADLINE_EXCEEDS_PARENT',
    'REPLY_CORRELATION_MISMATCH',
    'REPLY_OUTPUT_INVALID',
    'REPLY_WINDOW_CLOSED',
    'WAKEUP_STALE',
  ];
  for (const code of branched) assert.ok(AGENT_COORDINATION_CODES.includes(code), code);
});

test('forwarding rejects a deadline or a reply window that has already closed at options.now', () => {
  const signing = { now: NOW, hmacSecret: HMAC_SECRET };
  const parent = createAgentHandoffEnvelope(handoffInput({ visitedAgents: ['grok-bot'] }), { hmacSecret: HMAC_SECRET });
  const next = { handoffId: 'handoff-002', targetAgent: { id: 'openclaw', kind: 'openclaw' } };
  const channel = (expiresAt: string): ReplyChannel => ({ ...flowSignalChannel, expiresAt });
  assert.equal(verifyAgentHandoffEnvelope(parent, signing).ok, true);

  for (const deadlineIso of ['2026-12-23T11:00:00Z', '2026-12-23T11:59:59.999Z', NOW]) {
    expectThrow(() => forwardAgentHandoff(parent, { ...next, deadlineIso }, signing), 'HANDOFF_EXPIRED');
  }
  for (const expiresAt of ['2026-12-23T11:00:00Z', '2026-12-23T11:59:59.999Z', NOW]) {
    expectThrow(
      () => forwardAgentHandoff(parent, { ...next, replyChannel: channel(expiresAt) }, signing),
      'HANDOFF_EXPIRED',
    );
    expectThrow(
      () => forwardAgentHandoff(
        parent,
        { ...next, deadlineIso: '2026-12-23T13:00:00Z', replyChannel: channel(expiresAt) },
        signing),
      'HANDOFF_EXPIRED',
    );
  }
  expectThrow(
    () => forwardAgentHandoff(
      parent,
      { ...next, deadlineIso: NOW, replyChannel: channel('2026-12-23T12:30:00Z') },
      signing),
    'HANDOFF_EXPIRED',
  );

  const live = forwardAgentHandoff(
    parent,
    { ...next, deadlineIso: '2026-12-23T12:00:00.001Z', replyChannel: channel('2026-12-23T12:00:00.001Z') },
    signing);
  assert.equal(live.deadlineIso, '2026-12-23T12:00:00.001Z');
  assert.equal(live.replyChannel.expiresAt, '2026-12-23T12:00:00.001Z');
  assert.equal(verifyAgentHandoffEnvelope(live, signing).ok, true);

  const atInheritedReplyExpiry = { now: EXPIRES_AT, hmacSecret: HMAC_SECRET };
  assert.equal(verifyAgentHandoffEnvelope(parent, atInheritedReplyExpiry).ok, true);
  expectThrow(() => forwardAgentHandoff(parent, next, atInheritedReplyExpiry), 'HANDOFF_EXPIRED');
});

test('forwarding cannot extend the reply channel past the one it was handed', () => {
  const signing = { now: NOW, hmacSecret: HMAC_SECRET };
  const parent = createAgentHandoffEnvelope(handoffInput({ visitedAgents: ['grok-bot'] }), { hmacSecret: HMAC_SECRET });
  const next = { handoffId: 'handoff-002', targetAgent: { id: 'openclaw', kind: 'openclaw' } };
  const channel = (expiresAt: string): ReplyChannel => ({ ...flowSignalChannel, expiresAt });
  assert.equal(parent.replyChannel.expiresAt, '2026-12-23T17:00:00Z');
  assert.equal(parent.deadlineIso, '2026-12-23T18:00:00Z');

  for (const expiresAt of ['2026-12-23T17:30:00Z', '2026-12-23T17:00:00.001Z', '2026-12-23T18:00:00Z']) {
    expectThrow(
      () => forwardAgentHandoff(parent, { ...next, replyChannel: channel(expiresAt) }, signing),
      'HANDOFF_DEADLINE_EXCEEDS_PARENT',
    );
  }

  const equal = forwardAgentHandoff(parent, { ...next, replyChannel: channel('2026-12-23T17:00:00Z') }, signing);
  assert.equal(equal.replyChannel.expiresAt, '2026-12-23T17:00:00Z');
  assert.equal(equal.deadlineIso, '2026-12-23T18:00:00Z');
  assert.equal(verifyAgentHandoffEnvelope(equal, signing).ok, true);

  const earlier = forwardAgentHandoff(parent, { ...next, replyChannel: channel('2026-12-23T16:00:00Z') }, signing);
  assert.equal(earlier.replyChannel.expiresAt, '2026-12-23T16:00:00Z');
  expectThrow(
    () => forwardAgentHandoff(
      earlier,
      { handoffId: 'handoff-003', targetAgent: { id: 'eve', kind: 'eve' }, replyChannel: channel('2026-12-23T16:30:00Z') },
      signing),
    'HANDOFF_DEADLINE_EXCEEDS_PARENT',
  );
  const inherited = forwardAgentHandoff(
    earlier,
    { handoffId: 'handoff-003', targetAgent: { id: 'eve', kind: 'eve' }, deadlineIso: '2026-12-23T17:30:00Z' },
    signing);
  assert.equal(inherited.replyChannel.expiresAt, '2026-12-23T16:00:00Z');
});

test('forwarding cannot extend the deadline or the reply window it was handed', () => {
  const signing = { now: NOW, hmacSecret: HMAC_SECRET };
  const parent = createAgentHandoffEnvelope(handoffInput({ visitedAgents: ['grok-bot'] }), { hmacSecret: HMAC_SECRET });
  const next = { handoffId: 'handoff-002', targetAgent: { id: 'openclaw', kind: 'openclaw' } };
  const channel = (expiresAt: string): ReplyChannel => ({ ...flowSignalChannel, expiresAt });

  const inherited = forwardAgentHandoff(parent, next, signing);
  assert.equal(inherited.deadlineIso, DEADLINE);
  assert.deepEqual(inherited.replyChannel, flowSignalChannel);

  for (const deadlineIso of ['2026-12-23T18:00:00.001Z', '2026-12-23T18:00:01Z', '2027-01-01T00:00:00Z']) {
    expectThrow(
      () => forwardAgentHandoff(parent, { ...next, deadlineIso }, signing),
      'HANDOFF_DEADLINE_EXCEEDS_PARENT',
    );
  }
  for (const expiresAt of ['2026-12-23T18:00:00.001Z', '2026-12-23T18:00:01Z', '2027-01-01T00:00:00Z']) {
    expectThrow(
      () => forwardAgentHandoff(parent, { ...next, replyChannel: channel(expiresAt) }, signing),
      'HANDOFF_DEADLINE_EXCEEDS_PARENT',
    );
    expectThrow(
      () => forwardAgentHandoff(
        parent,
        { ...next, deadlineIso: '2026-12-23T16:00:00Z', replyChannel: channel(expiresAt) },
        signing),
      'HANDOFF_DEADLINE_EXCEEDS_PARENT',
    );
  }

  const equal = forwardAgentHandoff(
    parent,
    { ...next, deadlineIso: DEADLINE, replyChannel: channel(EXPIRES_AT) },
    signing);
  assert.equal(equal.deadlineIso, DEADLINE);
  assert.equal(equal.replyChannel.expiresAt, EXPIRES_AT);
  assert.equal(verifyAgentHandoffEnvelope(equal, signing).ok, true);

  const tighter = forwardAgentHandoff(
    parent,
    { ...next, deadlineIso: '2026-12-23T15:00:00Z', replyChannel: channel('2026-12-23T14:00:00Z') },
    signing);
  assert.equal(tighter.deadlineIso, '2026-12-23T15:00:00Z');
  assert.equal(tighter.replyChannel.expiresAt, '2026-12-23T14:00:00Z');
  assert.equal(verifyAgentHandoffEnvelope(tighter, signing).ok, true);

  expectThrow(
    () => forwardAgentHandoff(
      tighter,
      { handoffId: 'handoff-003', targetAgent: { id: 'eve', kind: 'eve' }, deadlineIso: DEADLINE },
      signing),
    'HANDOFF_DEADLINE_EXCEEDS_PARENT',
  );
  expectThrow(
    () => forwardAgentHandoff(
      tighter,
      { handoffId: 'handoff-003', targetAgent: { id: 'eve', kind: 'eve' }, replyChannel: channel('2026-12-23T15:00:01Z') },
      signing),
    'HANDOFF_DEADLINE_EXCEEDS_PARENT',
  );
  const third = forwardAgentHandoff(
    tighter,
    { handoffId: 'handoff-003', targetAgent: { id: 'eve', kind: 'eve' } },
    signing);
  assert.equal(third.deadlineIso, '2026-12-23T15:00:00Z');

  expectThrow(
    () => forwardAgentHandoff(parent, { ...next, deadlineIso: 'tomorrow' }, signing),
    'HANDOFF_FIELD_INVALID',
  );
  expectThrow(
    () => forwardAgentHandoff(parent, { ...next, replyChannel: channel('tomorrow') }, signing),
    'HANDOFF_REPLY_CHANNEL_INVALID',
  );
});

test('an inherited reply channel and the identical explicit one forward to the same envelope', () => {
  const signing = { now: NOW, hmacSecret: HMAC_SECRET };
  const channel: ReplyChannel = { ...flowSignalChannel, expiresAt: '2026-12-23T18:00:00Z' };
  const parent = createAgentHandoffEnvelope(
    handoffInput({ deadlineIso: '2026-12-23T17:00:00Z', replyChannel: channel, visitedAgents: ['grok-bot'] }),
    { hmacSecret: HMAC_SECRET },
  );
  assert.equal(parent.deadlineIso, '2026-12-23T17:00:00Z');
  assert.equal(parent.replyChannel.expiresAt, '2026-12-23T18:00:00Z');

  const next = { handoffId: 'handoff-002', targetAgent: { id: 'openclaw', kind: 'openclaw' } };
  const inherited = forwardAgentHandoff(parent, next, signing);
  const explicit = forwardAgentHandoff(parent, { ...next, replyChannel: channel }, signing);

  assert.deepEqual(inherited.replyChannel, channel);
  assert.deepEqual(explicit.replyChannel, channel);
  assert.deepEqual(explicit, inherited);
  assert.equal(explicit.envelopeDigest, inherited.envelopeDigest);
  assert.equal(explicit.signature, inherited.signature);
  assert.equal(explicit.deadlineIso, '2026-12-23T17:00:00Z');
  assert.equal(verifyAgentHandoffEnvelope(inherited, signing).ok, true);
  assert.equal(verifyAgentHandoffEnvelope(explicit, signing).ok, true);

  expectThrow(
    () => forwardAgentHandoff(
      parent,
      { ...next, replyChannel: { ...flowSignalChannel, expiresAt: '2026-12-23T18:00:00.001Z' } },
      signing),
    'HANDOFF_DEADLINE_EXCEEDS_PARENT',
  );
});

test('a signed handoff past the structural value limit is rejected at creation, not at verification', () => {
  const signing = { hmacSecret: HMAC_SECRET };
  const probe = createAgentHandoffEnvelope(handoffInput({ input: [] }), signing);
  const fits = STRUCTURAL_VALUE_LIMIT - countJsonValues(probe);

  const largest = createAgentHandoffEnvelope(handoffInput({ input: numbersOfLength(fits) }), signing);
  assert.equal(countJsonValues(largest), STRUCTURAL_VALUE_LIMIT);
  assert.equal(verifyAgentHandoffEnvelope(largest, { ...signing, now: NOW }).ok, true);

  for (const over of [fits + 1, fits + 2]) {
    expectThrow(
      () => createAgentHandoffEnvelope(handoffInput({ input: numbersOfLength(over) }), signing),
      'HANDOFF_FIELD_INVALID',
    );
  }
});

test('a forwarded handoff past the structural value limit is rejected at creation, not at verification', () => {
  const signing = { now: NOW, hmacSecret: HMAC_SECRET };
  const next = {
    handoffId: 'handoff-002',
    targetAgent: { id: 'openclaw', kind: 'openclaw' },
    runId: 'run-92',
    workflowId: 'wf-92',
  };
  const parentOf = (input: unknown) =>
    createAgentHandoffEnvelope(handoffInput({ input, visitedAgents: ['grok-bot'] }), { hmacSecret: HMAC_SECRET });
  const probe = forwardAgentHandoff(parentOf([]), next, signing);
  const fits = STRUCTURAL_VALUE_LIMIT - countJsonValues(probe);

  const largest = forwardAgentHandoff(parentOf(numbersOfLength(fits)), next, signing);
  assert.equal(countJsonValues(largest), STRUCTURAL_VALUE_LIMIT);
  assert.equal(verifyAgentHandoffEnvelope(largest, signing).ok, true);

  const oversized = parentOf(numbersOfLength(fits + 1));
  assert.equal(verifyAgentHandoffEnvelope(oversized, signing).ok, true);
  expectThrow(() => forwardAgentHandoff(oversized, next, signing), 'HANDOFF_FIELD_INVALID');
});

test('a signed reply past the structural value limit is rejected at creation, not at verification', () => {
  const signing = { hmacSecret: HMAC_SECRET };
  const handoff = createAgentHandoffEnvelope(handoffInput({ expectedOutputSchema: undefined }), signing);
  const bound = (output: unknown): CreateAgentReplyInput =>
    replyInput({ output, handoffEnvelopeDigest: handoff.envelopeDigest });
  const probe = createAgentReplyEnvelope(bound([]), signing);
  const fits = STRUCTURAL_VALUE_LIMIT - countJsonValues(probe);

  const largest = createAgentReplyEnvelope(bound(numbersOfLength(fits)), signing);
  assert.equal(countJsonValues(largest), STRUCTURAL_VALUE_LIMIT);
  assert.equal(verifyAgentReplyEnvelope(largest, handoff, { ...signing, now: NOW }).ok, true);

  for (const over of [fits + 1, fits + 2]) {
    expectThrow(
      () => createAgentReplyEnvelope(bound(numbersOfLength(over)), signing),
      'REPLY_FIELD_INVALID',
    );
  }
});

test('verification fails closed without a secret unless unsigned envelopes are explicitly allowed', () => {
  const unsignedHandoff = createAgentHandoffEnvelope(handoffInput());
  const signedHandoff = createAgentHandoffEnvelope(handoffInput(), { hmacSecret: HMAC_SECRET });
  const unsignedReply = createAgentReplyEnvelope(replyInput());
  const signedReply = createAgentReplyEnvelope(replyInput(), { hmacSecret: HMAC_SECRET });

  expectFailure(verifyAgentHandoffEnvelope(unsignedHandoff), 'HANDOFF_SIGNATURE_INVALID');
  expectFailure(verifyAgentHandoffEnvelope(unsignedHandoff, { now: NOW }), 'HANDOFF_SIGNATURE_INVALID');
  assert.equal(verifyAgentHandoffEnvelope(unsignedHandoff, { now: NOW, allowUnsigned: true }).ok, true);

  expectFailure(verifyAgentHandoffEnvelope(signedHandoff), 'HANDOFF_SIGNATURE_INVALID');
  expectFailure(verifyAgentHandoffEnvelope(signedHandoff, { now: NOW, allowUnsigned: true }), 'HANDOFF_SIGNATURE_INVALID');
  assert.equal(verifyAgentHandoffEnvelope(signedHandoff, { now: NOW, hmacSecret: HMAC_SECRET }).ok, true);

  expectFailure(verifyAgentReplyEnvelope(unsignedReply, unsignedHandoff), 'HANDOFF_SIGNATURE_INVALID');
  expectFailure(
    verifyAgentReplyEnvelope(unsignedReply, unsignedHandoff, { now: NOW, handoffHmacSecret: HMAC_SECRET }),
    'HANDOFF_SIGNATURE_INVALID',
  );
  expectFailure(
    verifyAgentReplyEnvelope(unsignedReply, unsignedHandoff, { now: NOW, handoffHmacSecret: HMAC_SECRET, allowUnsigned: true }),
    'HANDOFF_SIGNATURE_INVALID',
  );
  expectFailure(
    verifyAgentReplyEnvelope(unsignedReply, signedHandoff, { now: NOW, handoffHmacSecret: HMAC_SECRET }),
    'REPLY_SIGNATURE_INVALID',
  );
  assert.equal(
    verifyAgentReplyEnvelope(unsignedReply, signedHandoff, {
      now: NOW,
      handoffHmacSecret: HMAC_SECRET,
      allowUnsigned: true,
    }).ok,
    true,
  );
  expectFailure(
    verifyAgentReplyEnvelope(signedReply, signedHandoff, { now: NOW, handoffHmacSecret: HMAC_SECRET, allowUnsigned: true }),
    'REPLY_SIGNATURE_INVALID',
  );
  assert.equal(verifyAgentReplyEnvelope(unsignedReply, unsignedHandoff, { now: NOW, allowUnsigned: true }).ok, true);
});

test('forwarding a signed parent without a signing secret throws instead of downgrading', () => {
  const next = { handoffId: 'handoff-002', targetAgent: { id: 'openclaw', kind: 'openclaw' } };
  const signed = createAgentHandoffEnvelope(handoffInput(), { hmacSecret: HMAC_SECRET });
  const unsigned = createAgentHandoffEnvelope(handoffInput());

  expectThrow(() => forwardAgentHandoff(signed, next, { now: NOW }), 'HANDOFF_SIGNATURE_INVALID');
  expectThrow(() => forwardAgentHandoff(signed, next, { now: NOW, allowUnsigned: true }), 'HANDOFF_SIGNATURE_INVALID');
  expectThrow(
    () => forwardAgentHandoff(signed, next, { now: NOW, incomingHmacSecret: HMAC_SECRET }),
    'HANDOFF_SIGNATURE_INVALID',
  );
  expectThrow(
    () => forwardAgentHandoff(signed, next, { now: NOW, incomingHmacSecret: HMAC_SECRET, allowUnsigned: true }),
    'HANDOFF_SIGNATURE_INVALID',
  );
  expectThrow(() => forwardAgentHandoff(unsigned, next, { now: NOW }), 'HANDOFF_SIGNATURE_INVALID');
  assert.equal(forwardAgentHandoff(unsigned, next, { now: NOW, allowUnsigned: true }).signature, undefined);
});
