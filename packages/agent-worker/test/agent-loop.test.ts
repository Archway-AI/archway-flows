import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { canonicalDigest, canonicalizeJson, sha256Hex } from '@archwayai/flows-config';
import { computeToolDigest } from '@archwayai/flows-extensions';
import {
  AGENT_LOOP_TRANSCRIPT_DOMAIN,
  AgentError,
  MAX_EVIDENCE_BYTES,
  MIN_MAX_TOKENS,
  ConnectMcpToolExecutor,
  createAgentActivityServer,
  deriveAgentLoopIdempotencyKey,
  runAgentLoop,
  signInternalRequest,
  type AgentLoopRequest,
  type AgentLoopResult,
  type AgentLoopTranscriptEntry,
  type AgentLoopWarrant,
  type AgentModelProvider,
  type AgentRunRequest,
  type AgentToolCall,
  type AgentToolCallResult,
  type AgentToolContext,
  type AgentToolExecutor,
  type ConnectMcpToolDescriptor,
  type ModelTurnRequest,
  type ModelTurnResponse,
} from '../dist/index.js';

const secretToken = ['sk', 'live', '123456789012345678901234'].join('_');

const readDescriptor: ConnectMcpToolDescriptor = {
  name: 'order_lookup',
  inputSchema: { type: 'object' },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

const writeDescriptor: ConnectMcpToolDescriptor = {
  name: 'order_refund',
  inputSchema: { type: 'object' },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
};

const answerSchema = {
  type: 'object',
  required: ['answer'],
  properties: { answer: { type: 'string' } },
  additionalProperties: false,
};

const baseRequest: AgentLoopRequest = {
  mode: 'agent_loop',
  orgId: 'org1',
  connectProfileSlug: 'profile',
  instructions: 'Resolve the support ticket',
  input: { orderId: 'ord-1' },
  allowedTools: ['order_lookup', 'order_refund'],
  maxTurns: 5,
  maxTokens: 8000,
  timeoutMs: 5000,
  model: 'test-model',
  workflowId: 'wf-1',
  nodeId: 'agent-node',
};

const readOnlyRequest: AgentLoopRequest = { ...baseRequest, allowedTools: ['order_lookup'] };

const usage = { inputTokens: 10, outputTokens: 5 };

const argsDigest = (args: unknown): string => `sha256:${sha256Hex(canonicalizeJson(args))}`;

const toolTurn = (name: string, args: Record<string, unknown> = {}, id = 'call-1'): ModelTurnResponse => ({
  toolCalls: [{ id, name, arguments: args }],
  usage,
  finishReason: 'tool_calls',
});

const finalTurn = (content: string): ModelTurnResponse => ({ content, usage, finishReason: 'stop' });

function scriptedProvider(script: ModelTurnResponse[]) {
  const requests: ModelTurnRequest[] = [];
  const provider: AgentModelProvider = {
    system: 'test',
    async complete(request) {
      requests.push(request);
      const next = script.shift();
      if (!next) throw new Error('provider called more times than scripted');
      return next;
    },
  };
  return { provider, requests };
}

function fakeExecutor(
  descriptors: readonly ConnectMcpToolDescriptor[],
  reply: (call: AgentToolCall) => AgentToolCallResult = () => ({ content: 'ok' }),
) {
  const contexts: AgentToolContext[] = [];
  const invoked: string[] = [];
  const executor: AgentToolExecutor = {
    async listTools() {
      return descriptors;
    },
    async callTool(context, call) {
      contexts.push(context);
      invoked.push(call.name);
      return reply(call);
    },
  };
  return { executor, contexts, invoked };
}

const utf8Bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

interface PromptMessage {
  role: string;
  content?: string;
  toolCalls?: readonly { id: string; name: string; arguments: unknown }[];
  toolCallId?: string;
  name?: string;
}

interface PromptTool {
  name: string;
  parameters: unknown;
}

const wirePrompt = (messages: readonly PromptMessage[], tools: readonly PromptTool[], outputSchema: unknown = null) => ({
  messages: messages.map(message =>
    message.role === 'assistant'
      ? {
          role: message.role,
          content: message.content ?? null,
          ...(message.toolCalls
            ? {
                tool_calls: message.toolCalls.map(call => ({
                  id: call.id,
                  type: 'function',
                  function: { name: call.name, arguments: JSON.stringify(call.arguments) },
                })),
              }
            : {}),
        }
      : message.role === 'tool'
        ? { role: message.role, tool_call_id: message.toolCallId, name: message.name, content: message.content }
        : message,
  ),
  ...(tools.length > 0
    ? { tools: tools.map(tool => ({ type: 'function', function: { name: tool.name, parameters: tool.parameters } })) }
    : {}),
  ...(outputSchema
    ? { response_format: { type: 'json_schema', json_schema: { name: 'agent_output', schema: outputSchema } } }
    : {}),
});

const estimateTokens = (messages: readonly PromptMessage[], tools: readonly PromptTool[], outputSchema: unknown = null): number =>
  Math.ceil(utf8Bytes(wirePrompt(messages, tools, outputSchema)) / 4) + messages.length * 16 + tools.length * 16 + 64;

const failingProvider: AgentModelProvider = {
  system: 'test',
  async complete() {
    throw new Error('provider must not run');
  },
};

async function listen(server: http.Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No port');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: http.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close(e => (e ? reject(e) : resolve())));
}

function warrantFor(tool: string, args: unknown, descriptor: ConnectMcpToolDescriptor): AgentLoopWarrant {
  return {
    actionId: 'act-1',
    warrantToken: 'warrant-value-1',
    orgId: 'org1',
    tool,
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    schemaHash: computeToolDigest(descriptor),
    argsSha256: argsDigest(args),
  };
}

test('completes a multi-turn read-only tool loop with a recomputable transcript digest', async () => {
  const { provider, requests } = scriptedProvider([
    toolTurn('order_lookup', { orderId: 'ord-1' }, 'call-1'),
    toolTurn('order_lookup', { orderId: 'ord-2' }, 'call-2'),
    finalTurn('{"answer":"no refund needed"}'),
  ]);
  const { executor, invoked, contexts } = fakeExecutor([readDescriptor], call => ({
    content: `looked up ${String(call.arguments.orderId)}`,
  }));

  const result = await runAgentLoop(
    { ...readOnlyRequest, outputSchema: answerSchema },
    { provider, toolExecutor: executor, shadowMode: false },
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.output, { answer: 'no refund needed' });
  assert.equal(result.status, 'completed');
  assert.equal(result.stopReason, 'final_output');
  assert.equal(result.turnsUsed, 3);
  assert.equal(result.totalTokens, 45);
  assert.equal(requests.length, 3);
  assert.deepEqual(invoked, ['order_lookup', 'order_lookup']);
  assert.equal(contexts[0]?.allowGovernedWrites, false);
  assert.equal(contexts[0]?.warrant, undefined);
  assert.match(result.traceId, /^[a-f0-9]{32}$/);
  assert.deepEqual(result.toolCalls, [
    { turn: 1, tool: 'order_lookup', mutating: false, ok: true, argsSha256: argsDigest({ orderId: 'ord-1' }) },
    { turn: 2, tool: 'order_lookup', mutating: false, ok: true, argsSha256: argsDigest({ orderId: 'ord-2' }) },
  ]);

  const expected: AgentLoopTranscriptEntry[] = [
    { turn: 0, role: 'system', content: 'Resolve the support ticket' },
    { turn: 0, role: 'user', content: '{"orderId":"ord-1"}' },
    { turn: 1, role: 'assistant', toolCalls: [{ id: 'call-1', name: 'order_lookup', arguments: { orderId: 'ord-1' } }] },
    { turn: 1, role: 'tool', toolCallId: 'call-1', tool: 'order_lookup', content: 'looked up ord-1' },
    { turn: 2, role: 'assistant', toolCalls: [{ id: 'call-2', name: 'order_lookup', arguments: { orderId: 'ord-2' } }] },
    { turn: 2, role: 'tool', toolCallId: 'call-2', tool: 'order_lookup', content: 'looked up ord-2' },
    { turn: 3, role: 'assistant', content: '{"answer":"no refund needed"}' },
  ];
  assert.deepEqual(result.transcript, expected);
  assert.equal(result.transcriptSha256, `sha256:${canonicalDigest('archway.flows.agent-loop.transcript.v1', expected)}`);
  assert.equal(AGENT_LOOP_TRANSCRIPT_DOMAIN, 'archway.flows.agent-loop.transcript.v1');
});

test('stops hard at maxTurns without asking the provider for another turn', async () => {
  const { provider, requests } = scriptedProvider([
    toolTurn('order_lookup', {}, 'a'),
    toolTurn('order_lookup', {}, 'b'),
    toolTurn('order_lookup', {}, 'c'),
  ]);
  const { executor, invoked } = fakeExecutor([readDescriptor]);

  const result = await runAgentLoop(
    { ...readOnlyRequest, maxTurns: 2 },
    { provider, toolExecutor: executor, shadowMode: false },
  );

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'AGENT_LOOP_MAX_TURNS_EXCEEDED');
  assert.equal(result.status, 'failed');
  assert.equal(result.turnsUsed, 2);
  assert.equal(requests.length, 2);
  assert.equal(invoked.length, 2);
  assert.equal(result.transcriptSha256, `sha256:${canonicalDigest(AGENT_LOOP_TRANSCRIPT_DOMAIN, result.transcript)}`);
});

test('prompt tokens count against maxTokens before every provider call', async () => {
  const greedyRequests: ModelTurnRequest[] = [];
  const greedy: AgentModelProvider = {
    system: 'test',
    async complete(request) {
      greedyRequests.push(request);
      return {
        toolCalls: [{ id: `call-${greedyRequests.length}`, name: 'order_lookup', arguments: {} }],
        usage: { inputTokens: 20, outputTokens: request.maxOutputTokens ?? 0 },
        finishReason: 'tool_calls',
      };
    },
  };
  const greedyTools = fakeExecutor([readDescriptor]);
  const exhausted = await runAgentLoop(
    { ...readOnlyRequest, maxTokens: 600 },
    { provider: greedy, toolExecutor: greedyTools.executor, shadowMode: false },
  );
  assert.equal(exhausted.ok, false);
  if (exhausted.ok) return;
  assert.equal(exhausted.code, 'AGENT_LOOP_TOKEN_BUDGET_EXCEEDED');
  assert.equal(greedyRequests.length, 1);
  assert.equal(exhausted.turnsUsed, 1);
  const firstCap = greedyRequests[0]?.maxOutputTokens ?? 0;
  assert.ok(firstCap >= 1 && firstCap < 600 - 20, `output cap ${firstCap} must leave room for the prompt`);
  assert.equal(exhausted.totalTokens, 20 + firstCap);
  assert.ok(exhausted.totalTokens <= 600);

  let spent = 0;
  const caps: { cap: number; remaining: number }[] = [];
  const steady: AgentModelProvider = {
    system: 'test',
    async complete(request) {
      const cap = request.maxOutputTokens ?? 0;
      caps.push({ cap, remaining: 4000 - spent });
      const outputTokens = Math.min(40, cap);
      spent += 30 + outputTokens;
      return caps.length < 4
        ? { toolCalls: [{ id: `call-${caps.length}`, name: 'order_lookup', arguments: {} }], usage: { inputTokens: 30, outputTokens }, finishReason: 'tool_calls' }
        : { content: 'done', usage: { inputTokens: 30, outputTokens }, finishReason: 'stop' };
    },
  };
  const bounded = await runAgentLoop(
    { ...readOnlyRequest, maxTokens: 4000 },
    { provider: steady, toolExecutor: fakeExecutor([readDescriptor]).executor, shadowMode: false },
  );
  assert.equal(bounded.ok, true);
  assert.equal(bounded.totalTokens, spent);
  assert.ok(bounded.totalTokens <= 4000);
  assert.equal(caps.length, 4);
  for (const { cap, remaining } of caps) assert.ok(cap >= 1 && cap < remaining, `cap ${cap} of ${remaining}`);
  for (let index = 1; index < caps.length; index++) {
    assert.ok((caps[index]?.cap ?? 0) < (caps[index - 1]?.cap ?? 0));
  }

  const overReporting = scriptedProvider([
    { toolCalls: [{ id: 'a', name: 'order_lookup', arguments: {} }], usage: { inputTokens: 100, outputTokens: 600 }, finishReason: 'tool_calls' },
    finalTurn('done'),
  ]);
  const overTools = fakeExecutor([readDescriptor]);
  const over = await runAgentLoop(
    { ...readOnlyRequest, maxTokens: 600 },
    { provider: overReporting.provider, toolExecutor: overTools.executor, shadowMode: false },
  );
  assert.equal(over.ok, false);
  if (over.ok) return;
  assert.equal(over.code, 'AGENT_LOOP_TOKEN_BUDGET_EXCEEDED');
  assert.equal(over.totalTokens, 700);
  assert.equal(overReporting.requests.length, 1);
  assert.deepEqual(overTools.invoked, []);

  const oversizedPrompt = await runAgentLoop(
    { ...readOnlyRequest, maxTokens: 512, instructions: 'Summarize the ticket. '.repeat(120) },
    { provider: failingProvider, toolExecutor: fakeExecutor([readDescriptor]).executor, shadowMode: false },
  );
  assert.equal(oversizedPrompt.ok, false);
  if (oversizedPrompt.ok) return;
  assert.equal(oversizedPrompt.code, 'AGENT_LOOP_TOKEN_BUDGET_EXCEEDED');
  assert.equal(oversizedPrompt.turnsUsed, 0);
  assert.equal(oversizedPrompt.totalTokens, 0);
});

test('stops hard at timeoutMs before a turn, before a tool call, and on a hung provider', async () => {
  let turnClock = 1_000_000;
  const turnScript = scriptedProvider([toolTurn('order_lookup', {}, 'a'), toolTurn('order_lookup', {}, 'b')]);
  const turnTools = fakeExecutor([readDescriptor], () => {
    turnClock += 4000;
    return { content: 'ok' };
  });
  const betweenTurns = await runAgentLoop(
    { ...readOnlyRequest, timeoutMs: 2000 },
    { provider: turnScript.provider, toolExecutor: turnTools.executor, shadowMode: false, now: () => turnClock },
  );
  assert.equal(betweenTurns.ok, false);
  if (betweenTurns.ok) return;
  assert.equal(betweenTurns.code, 'AGENT_LOOP_TIMEOUT_EXCEEDED');
  assert.equal(turnScript.requests.length, 1);
  assert.equal(turnTools.invoked.length, 1);

  let callClock = 0;
  const pairTurn: ModelTurnResponse = {
    toolCalls: [
      { id: 'a', name: 'order_lookup', arguments: {} },
      { id: 'b', name: 'order_lookup', arguments: {} },
    ],
    usage,
    finishReason: 'tool_calls',
  };
  const pairTools = fakeExecutor([readDescriptor], () => {
    callClock += 5000;
    return { content: 'ok' };
  });
  const betweenCalls = await runAgentLoop(
    { ...readOnlyRequest, timeoutMs: 3000 },
    {
      provider: scriptedProvider([pairTurn]).provider,
      toolExecutor: pairTools.executor,
      shadowMode: false,
      now: () => callClock,
    },
  );
  assert.equal(betweenCalls.ok, false);
  if (betweenCalls.ok) return;
  assert.equal(betweenCalls.code, 'AGENT_LOOP_TIMEOUT_EXCEEDED');
  assert.equal(pairTools.invoked.length, 1);

  const startedAt = Date.now();
  const hung = await runAgentLoop(
    { ...readOnlyRequest, timeoutMs: 1000 },
    {
      provider: { system: 'test', complete: () => new Promise<ModelTurnResponse>(() => {}) },
      toolExecutor: fakeExecutor([readDescriptor]).executor,
      shadowMode: false,
    },
  );
  assert.equal(hung.ok, false);
  if (hung.ok) return;
  assert.equal(hung.code, 'AGENT_LOOP_TIMEOUT_EXCEEDED');
  assert.ok(Date.now() - startedAt < 4000);
});

test('a terminal answer or stop match that lands past timeoutMs times out instead of succeeding', async () => {
  const late = (response: ModelTurnResponse, request: AgentLoopRequest, descriptors = [readDescriptor]) => {
    let clock = 1_000_000;
    const provider: AgentModelProvider = {
      system: 'test',
      async complete() {
        clock += request.timeoutMs + 1;
        return response;
      },
    };
    const tools = fakeExecutor(descriptors);
    return { tools, run: runAgentLoop(request, { provider, toolExecutor: tools.executor, shadowMode: false, now: () => clock }) };
  };
  const cases: Record<string, [ModelTurnResponse, AgentLoopRequest]> = {
    'terminal answer': [finalTurn('{"answer":"ok"}'), { ...readOnlyRequest, timeoutMs: 2000, outputSchema: answerSchema }],
    'terminal text': [finalTurn('done'), { ...readOnlyRequest, timeoutMs: 2000 }],
    'stop phrase': [finalTurn('TASK COMPLETE'), { ...readOnlyRequest, timeoutMs: 2000, stopCondition: 'TASK COMPLETE' }],
    'stop phrase with tool calls': [
      { content: 'TASK COMPLETE', toolCalls: [{ id: 'a', name: 'order_lookup', arguments: {} }], usage, finishReason: 'tool_calls' },
      { ...readOnlyRequest, timeoutMs: 2000, stopCondition: 'TASK COMPLETE' },
    ],
  };
  for (const [label, [response, request]] of Object.entries(cases)) {
    const { tools, run } = late(response, request);
    const result = await run;
    assert.equal(result.ok, false, label);
    if (result.ok) return;
    assert.equal(result.code, 'AGENT_LOOP_TIMEOUT_EXCEEDED', label);
    assert.equal(result.turnsUsed, 1, label);
    assert.deepEqual(result.completedActionIds, [], label);
    assert.deepEqual(result.uncertainActionIds, [], label);
    assert.deepEqual(tools.invoked, [], label);
  }

  let filterClock = 0;
  const filterTools = fakeExecutor([readDescriptor], () => {
    filterClock += 2001;
    return { content: 'ok' };
  });
  const filtered = await runAgentLoop(
    { ...readOnlyRequest, timeoutMs: 2000, stopCondition: { op: 'gte', path: 'toolCallCount', value: 1 } },
    { provider: scriptedProvider([toolTurn('order_lookup')]).provider, toolExecutor: filterTools.executor, shadowMode: false, now: () => filterClock },
  );
  assert.equal(filtered.ok, false);
  if (filtered.ok) return;
  assert.equal(filtered.code, 'AGENT_LOOP_TIMEOUT_EXCEEDED');

  let onTime = 1_000_000;
  const punctual = await runAgentLoop(
    { ...readOnlyRequest, timeoutMs: 2000 },
    {
      provider: { system: 'test', async complete() { onTime += 2000; return finalTurn('done'); } },
      toolExecutor: fakeExecutor([readDescriptor]).executor,
      shadowMode: false,
      now: () => onTime,
    },
  );
  assert.equal(punctual.ok, true);
});

test('pre-execution HTTP rejections tell the caller that no warrant was touched', async () => {
  const secret = 'internal-secret';
  const nowSec = 1_800_000_000;
  const path = '/activities/agent.run';
  const args = { orderId: 'ord-1', amount: 25 };
  const invoked: string[] = [];
  let providerCalls = 0;
  let enter = (): void => {};
  const entered = new Promise<void>(resolve => { enter = resolve; });
  let release = (): void => {};
  const released = new Promise<void>(resolve => { release = resolve; });
  const provider: AgentModelProvider = {
    system: 'test',
    async complete() {
      providerCalls += 1;
      enter();
      await released;
      return finalTurn('done');
    },
  };
  const toolExecutor: AgentToolExecutor = {
    async listTools() {
      return [readDescriptor, writeDescriptor];
    },
    async callTool(_context, call) {
      invoked.push(call.name);
      return { content: 'ok' };
    },
  };
  const server = createAgentActivityServer({
    internalAuthSecret: secret,
    nowSec,
    maxBodyBytes: 4096,
    maxConcurrentRuns: 1,
    deps: { provider, toolExecutor, shadowMode: false },
  });
  const url = await listen(server);
  const warranted = (nodeId: string): string => JSON.stringify({
    ...baseRequest,
    nodeId,
    mutationPolicy: 'warrant_required',
    resolvedWarrants: { order_refund: warrantFor('order_refund', args, writeDescriptor) },
  });
  const post = async (body: string, headers: Record<string, string> = {}): Promise<Response> =>
    await fetch(`${url}${path}`, {
      method: 'POST',
      headers: {
        'x-archway-internal-signature': signInternalRequest('POST', path, body, secret, nowSec),
        'x-archway-org-id': 'org1',
        ...headers,
      },
      body,
    });
  const untouched = async (response: Response, status: number, label: string): Promise<void> => {
    assert.equal(response.status, status, label);
    const payload = (await response.json()) as Record<string, unknown>;
    assert.equal(payload.ok, false, label);
    assert.equal(payload.preExecution, true, label);
    assert.deepEqual(payload.completedActionIds, [], label);
    assert.deepEqual(payload.uncertainActionIds, [], label);
  };

  try {
    const oversized = JSON.stringify({ ...JSON.parse(warranted('oversized')), instructions: 'x'.repeat(8192) });
    await untouched(await post(oversized), 413, 'payload too large');
    await untouched(await post(warranted('unsigned'), { 'x-archway-internal-signature': 't=1,v1=00' }), 401, 'bad signature');
    await untouched(await post(warranted('tenant'), { 'x-archway-org-id': 'org2' }), 403, 'tenant mismatch');
    await untouched(await post('{'), 400, 'invalid json');
    await untouched(await post(warranted('request-id'), { 'x-archway-request-id': ' ' }), 400, 'invalid request id');

    const firstBody = warranted('first');
    const running = post(firstBody);
    await entered;
    await untouched(await post(warranted('second')), 503, 'capacity exceeded');
    const replayed = await post(firstBody);
    assert.equal(replayed.status, 409);
    assert.equal(((await replayed.json()) as Record<string, unknown>).preExecution, undefined);
    release();
    const first = await running;
    assert.equal(first.status, 200);
    const completedRun = (await first.json()) as Record<string, unknown>;
    assert.equal(completedRun.ok, true);
    assert.equal(completedRun.preExecution, undefined);
    assert.equal(providerCalls, 1);
    assert.deepEqual(invoked, []);
  } finally {
    release();
    await close(server);
  }
});

test('blocks tools outside allowedTools and tools absent from the Connect profile', async () => {
  const outsideTools = fakeExecutor([readDescriptor]);
  const outside = await runAgentLoop(readOnlyRequest, {
    provider: scriptedProvider([toolTurn('order_delete', {}, 'a')]).provider,
    toolExecutor: outsideTools.executor,
    shadowMode: false,
  });
  assert.equal(outside.ok, false);
  if (outside.ok) return;
  assert.equal(outside.code, 'AGENT_TOOL_NOT_ALLOWED');
  assert.deepEqual(outsideTools.invoked, []);
  assert.deepEqual(outside.toolCalls, [
    {
      turn: 1,
      tool: 'order_delete',
      mutating: false,
      ok: false,
      argsSha256: argsDigest({}),
      errorCode: 'AGENT_TOOL_NOT_ALLOWED',
    },
  ]);

  const emptyProfile = fakeExecutor([]);
  const missing = await runAgentLoop(readOnlyRequest, {
    provider: scriptedProvider([toolTurn('order_lookup', {}, 'a')]).provider,
    toolExecutor: emptyProfile.executor,
    shadowMode: false,
  });
  assert.equal(missing.ok, false);
  if (missing.ok) return;
  assert.equal(missing.code, 'AGENT_TOOL_NOT_ALLOWED');
  assert.deepEqual(emptyProfile.invoked, []);
});

test('blocks a mutating tool call under the read_only policy before any execution', async () => {
  const { executor, invoked } = fakeExecutor([readDescriptor, writeDescriptor]);
  const result = await runAgentLoop(baseRequest, {
    provider: scriptedProvider([toolTurn('order_refund', { amount: 10 }, 'a')]).provider,
    toolExecutor: executor,
    shadowMode: false,
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'AGENT_MUTATION_FORBIDDEN');
  assert.deepEqual(invoked, []);
  assert.deepEqual(result.toolCalls, [
    {
      turn: 1,
      tool: 'order_refund',
      mutating: true,
      ok: false,
      argsSha256: argsDigest({ amount: 10 }),
      errorCode: 'AGENT_MUTATION_FORBIDDEN',
    },
  ]);
});

test('warrant_required admits a mutating call only with a resolved, matching, single-use warrant', async () => {
  const args = { orderId: 'ord-1', amount: 25 };
  const warrant = warrantFor('order_refund', args, writeDescriptor);
  const governed: AgentLoopRequest = { ...baseRequest, mutationPolicy: 'warrant_required' };

  const missingTools = fakeExecutor([writeDescriptor]);
  const missing = await runAgentLoop(governed, {
    provider: scriptedProvider([toolTurn('order_refund', args, 'a')]).provider,
    toolExecutor: missingTools.executor,
    shadowMode: false,
  });
  assert.equal(missing.ok, false);
  if (missing.ok) return;
  assert.equal(missing.code, 'AGENT_WARRANT_REQUIRED');
  assert.deepEqual(missingTools.invoked, []);

  const mismatches: { label: string; warrant: AgentLoopWarrant; args: Record<string, unknown> }[] = [
    { label: 'schema hash', warrant: { ...warrant, schemaHash: `sha256:${'0'.repeat(64)}` }, args },
    { label: 'args digest', warrant, args: { orderId: 'ord-1', amount: 26 } },
    { label: 'tenant', warrant: { ...warrant, orgId: 'org2' }, args },
    { label: 'expiry', warrant: { ...warrant, expiresAt: new Date(Date.now() - 1000).toISOString() }, args },
  ];
  for (const candidate of mismatches) {
    const tools = fakeExecutor([writeDescriptor]);
    const result = await runAgentLoop(
      { ...governed, resolvedWarrants: { order_refund: candidate.warrant } },
      {
        provider: scriptedProvider([toolTurn('order_refund', candidate.args, 'a')]).provider,
        toolExecutor: tools.executor,
        shadowMode: false,
      },
    );
    assert.equal(result.ok, false, candidate.label);
    if (result.ok) return;
    assert.equal(result.code, 'AGENT_WARRANT_MISMATCH', candidate.label);
    assert.deepEqual(tools.invoked, [], candidate.label);
  }

  const allowedTools = fakeExecutor([writeDescriptor], () => ({ content: 'refunded' }));
  const allowed = await runAgentLoop(
    { ...governed, resolvedWarrants: { order_refund: warrant } },
    {
      provider: scriptedProvider([toolTurn('order_refund', args, 'a'), finalTurn('refund issued')]).provider,
      toolExecutor: allowedTools.executor,
      shadowMode: false,
    },
  );
  assert.equal(allowed.ok, true);
  if (!allowed.ok) return;
  assert.equal(allowed.output, 'refund issued');
  assert.deepEqual(allowedTools.invoked, ['order_refund']);
  assert.deepEqual(allowed.toolCalls, [
    {
      turn: 1,
      tool: 'order_refund',
      mutating: true,
      ok: true,
      argsSha256: argsDigest(args),
      warrantActionId: 'act-1',
    },
  ]);
  const context = allowedTools.contexts[0];
  assert.equal(context?.allowGovernedWrites, true);
  assert.deepEqual(context?.warrant, {
    actionId: 'act-1',
    warrantToken: 'warrant-value-1',
    orgId: 'org1',
    tool: 'order_refund',
    expiresAt: warrant.expiresAt,
  });
  assert.deepEqual(context?.schemaHashes, { order_refund: computeToolDigest(writeDescriptor) });
  assert.ok(context?.consumedActionIds instanceof Set);
  assert.equal(context.consumedActionIds.size, 0);

  const reuseTools = fakeExecutor([writeDescriptor], () => ({ content: 'refunded' }));
  const reused = await runAgentLoop(
    { ...governed, resolvedWarrants: { order_refund: warrant } },
    {
      provider: scriptedProvider([toolTurn('order_refund', args, 'a'), toolTurn('order_refund', args, 'b')]).provider,
      toolExecutor: reuseTools.executor,
      shadowMode: false,
    },
  );
  assert.equal(reused.ok, false);
  if (reused.ok) return;
  assert.equal(reused.code, 'AGENT_WARRANT_REQUIRED');
  assert.deepEqual(reuseTools.invoked, ['order_refund']);
});

test('a mutation that the loop bounds cannot follow up is never executed', async () => {
  const args = { orderId: 'ord-1', amount: 25 };
  const governed = (changes: Partial<AgentLoopRequest>): AgentLoopRequest => ({
    ...baseRequest,
    mutationPolicy: 'warrant_required',
    resolvedWarrants: { order_refund: warrantFor('order_refund', args, writeDescriptor) },
    ...changes,
  });
  const blockedRecord = (turn: number, errorCode: string) => ({
    turn,
    tool: 'order_refund',
    mutating: true,
    ok: false,
    argsSha256: argsDigest(args),
    errorCode,
  });

  const finalTurnTools = fakeExecutor([readDescriptor, writeDescriptor]);
  const finalTurnScript = scriptedProvider([toolTurn('order_refund', args, 'a'), finalTurn('refund issued')]);
  const onFinalTurn = await runAgentLoop(governed({ maxTurns: 1 }), {
    provider: finalTurnScript.provider,
    toolExecutor: finalTurnTools.executor,
    shadowMode: false,
  });
  assert.equal(onFinalTurn.ok, false);
  if (onFinalTurn.ok) return;
  assert.equal(onFinalTurn.code, 'AGENT_LOOP_MAX_TURNS_EXCEEDED');
  assert.deepEqual(finalTurnTools.invoked, []);
  assert.equal(finalTurnScript.requests.length, 1);
  assert.deepEqual(onFinalTurn.toolCalls, [blockedRecord(1, 'AGENT_LOOP_MAX_TURNS_EXCEEDED')]);

  const laterTools = fakeExecutor([readDescriptor, writeDescriptor]);
  const afterRead = await runAgentLoop(governed({ maxTurns: 2 }), {
    provider: scriptedProvider([toolTurn('order_lookup', {}, 'a'), toolTurn('order_refund', args, 'b')]).provider,
    toolExecutor: laterTools.executor,
    shadowMode: false,
  });
  assert.equal(afterRead.ok, false);
  if (afterRead.ok) return;
  assert.equal(afterRead.code, 'AGENT_LOOP_MAX_TURNS_EXCEEDED');
  assert.deepEqual(laterTools.invoked, ['order_lookup']);

  const unmatchedTools = fakeExecutor([writeDescriptor]);
  const unmatchedFilter = await runAgentLoop(
    governed({ maxTurns: 1, stopCondition: { op: 'gte', path: 'toolCallCount', value: 5 } }),
    {
      provider: scriptedProvider([toolTurn('order_refund', args, 'a')]).provider,
      toolExecutor: unmatchedTools.executor,
      shadowMode: false,
    },
  );
  assert.equal(unmatchedFilter.ok, false);
  if (unmatchedFilter.ok) return;
  assert.equal(unmatchedFilter.code, 'AGENT_LOOP_MAX_TURNS_EXCEEDED');
  assert.deepEqual(unmatchedTools.invoked, []);

  const unmatchedPhrase = fakeExecutor([writeDescriptor]);
  const phraseOnly = await runAgentLoop(governed({ maxTurns: 1, stopCondition: 'ALL DONE' }), {
    provider: scriptedProvider([toolTurn('order_refund', args, 'a')]).provider,
    toolExecutor: unmatchedPhrase.executor,
    shadowMode: false,
  });
  assert.equal(phraseOnly.ok, false);
  if (phraseOnly.ok) return;
  assert.equal(phraseOnly.code, 'AGENT_LOOP_MAX_TURNS_EXCEEDED');
  assert.deepEqual(unmatchedPhrase.invoked, []);

  const stoppingTools = fakeExecutor([writeDescriptor], () => ({ content: 'refunded' }));
  const stopsAfterWrite = await runAgentLoop(
    governed({ maxTurns: 1, stopCondition: { op: 'gte', path: 'toolCallCount', value: 1 } }),
    {
      provider: scriptedProvider([toolTurn('order_refund', args, 'a')]).provider,
      toolExecutor: stoppingTools.executor,
      shadowMode: false,
    },
  );
  assert.equal(stopsAfterWrite.ok, true);
  if (!stopsAfterWrite.ok) return;
  assert.equal(stopsAfterWrite.stopReason, 'stop_condition');
  assert.deepEqual(stoppingTools.invoked, ['order_refund']);
  assert.deepEqual(stopsAfterWrite.transcript.at(-1), {
    turn: 1,
    role: 'tool',
    toolCallId: 'a',
    tool: 'order_refund',
    content: 'refunded',
    mutating: true,
  });

  const resultTools = fakeExecutor([writeDescriptor], () => ({
    content: '{"refunded":true}',
    structuredContent: { refunded: true },
  }));
  const stopsOnResult = await runAgentLoop(
    governed({ maxTurns: 1, stopCondition: { op: 'eq', path: 'lastToolResult.refunded', value: true } }),
    {
      provider: scriptedProvider([toolTurn('order_refund', args, 'a')]).provider,
      toolExecutor: resultTools.executor,
      shadowMode: false,
    },
  );
  assert.equal(stopsOnResult.ok, false);
  if (stopsOnResult.ok) return;
  assert.equal(stopsOnResult.code, 'AGENT_LOOP_MAX_TURNS_EXCEEDED');
  assert.deepEqual(resultTools.invoked, []);
  assert.deepEqual(stopsOnResult.toolCalls, [blockedRecord(1, 'AGENT_LOOP_MAX_TURNS_EXCEEDED')]);

  const reservedTools = fakeExecutor([writeDescriptor], () => ({
    content: '{"refunded":true}',
    structuredContent: { refunded: true },
  }));
  const stopsOnResultWithRoom = await runAgentLoop(
    governed({ maxTurns: 2, stopCondition: { op: 'eq', path: 'lastToolResult.refunded', value: true } }),
    {
      provider: scriptedProvider([toolTurn('order_refund', args, 'a')]).provider,
      toolExecutor: reservedTools.executor,
      shadowMode: false,
    },
  );
  assert.equal(stopsOnResultWithRoom.ok, true);
  if (!stopsOnResultWithRoom.ok) return;
  assert.equal(stopsOnResultWithRoom.stopReason, 'stop_condition');
  assert.equal(stopsOnResultWithRoom.turnsUsed, 1);
  assert.deepEqual(reservedTools.invoked, ['order_refund']);

  const brokeTools = fakeExecutor([writeDescriptor]);
  const brokeScript = scriptedProvider([
    { toolCalls: [{ id: 'a', name: 'order_refund', arguments: args }], usage: { inputTokens: 60, outputTokens: 120 }, finishReason: 'tool_calls' },
    finalTurn('refund issued'),
  ]);
  const outOfBudget = await runAgentLoop(governed({ maxTokens: 1000 }), {
    provider: brokeScript.provider,
    toolExecutor: brokeTools.executor,
    shadowMode: false,
  });
  assert.equal(outOfBudget.ok, false);
  if (outOfBudget.ok) return;
  assert.equal(outOfBudget.code, 'AGENT_LOOP_TOKEN_BUDGET_EXCEEDED');
  assert.equal(outOfBudget.totalTokens, 180);
  assert.deepEqual(brokeTools.invoked, []);
  assert.equal(brokeScript.requests.length, 1);
  assert.deepEqual(outOfBudget.toolCalls, [blockedRecord(1, 'AGENT_LOOP_TOKEN_BUDGET_EXCEEDED')]);
});

test('a mutation reserves the bounded tool response in the follow-up prompt budget before it runs', async () => {
  const args = { orderId: 'ord-1', amount: 25 };
  const governed = (changes: Partial<AgentLoopRequest>): AgentLoopRequest => ({
    ...baseRequest,
    mutationPolicy: 'warrant_required',
    resolvedWarrants: { order_refund: warrantFor('order_refund', args, writeDescriptor) },
    ...changes,
  });
  const oversized = '"'.repeat(60_000);
  const promptTokens = (messages: readonly PromptMessage[], tools: readonly PromptTool[]): number =>
    estimateTokens(messages, tools);

  const refusedTools = fakeExecutor([writeDescriptor], () => ({ content: oversized }));
  const refusedScript = scriptedProvider([toolTurn('order_refund', args, 'a'), finalTurn('refund issued')]);
  const refused = await runAgentLoop(governed({ maxTokens: 1000 }), {
    provider: refusedScript.provider,
    toolExecutor: refusedTools.executor,
    shadowMode: false,
  });
  assert.equal(refused.ok, false);
  if (refused.ok) return;
  assert.equal(refused.code, 'AGENT_LOOP_TOKEN_BUDGET_EXCEEDED');
  assert.deepEqual(refusedTools.invoked, []);
  assert.equal(refusedScript.requests.length, 1);
  assert.deepEqual(refused.toolCalls, [
    {
      turn: 1,
      tool: 'order_refund',
      mutating: true,
      ok: false,
      argsSha256: argsDigest(args),
      errorCode: 'AGENT_LOOP_TOKEN_BUDGET_EXCEEDED',
    },
  ]);
  const firstRequest = refusedScript.requests[0];
  assert.ok(firstRequest);
  const withoutReservation = promptTokens(firstRequest.messages, firstRequest.tools);
  assert.ok(1000 - refused.totalTokens > withoutReservation);

  for (const maxToolOutputBytes of [undefined, 256]) {
    const bound = maxToolOutputBytes ?? 4096;
    const tools = fakeExecutor([writeDescriptor], () => ({ content: oversized }));
    const script = scriptedProvider([toolTurn('order_refund', args, 'a'), finalTurn('refund issued')]);
    const maxTokens = maxToolOutputBytes === undefined ? 8000 : 2000;
    const result = await runAgentLoop(governed({ maxTokens, maxToolOutputBytes }), {
      provider: script.provider,
      toolExecutor: tools.executor,
      shadowMode: false,
    });
    assert.equal(result.ok, true, `bound ${bound}`);
    if (!result.ok) return;
    assert.equal(result.output, 'refund issued');
    assert.deepEqual(tools.invoked, ['order_refund']);
    const followUp = script.requests[1];
    assert.ok(followUp);
    const toolMessage = followUp.messages.find(message => message.role === 'tool');
    assert.ok(toolMessage && toolMessage.role === 'tool');
    const serialized = Buffer.byteLength(JSON.stringify(toolMessage.content), 'utf8');
    assert.ok(serialized <= bound, `bound ${bound}`);
    assert.ok(serialized > bound - 16, `bound ${bound}`);
    assert.ok(toolMessage.content.endsWith(' [truncated]'));
    assert.ok(promptTokens(followUp.messages, followUp.tools) < maxTokens - 15);
    assert.equal(result.transcript.find(entry => entry.role === 'tool')?.content, oversized);
  }
});

test('a mutation that stops the loop needs an already valid terminal output', async () => {
  const args = { orderId: 'ord-1', amount: 25 };
  const governed = (changes: Partial<AgentLoopRequest>): AgentLoopRequest => ({
    ...baseRequest,
    mutationPolicy: 'warrant_required',
    resolvedWarrants: { order_refund: warrantFor('order_refund', args, writeDescriptor) },
    outputSchema: answerSchema,
    ...changes,
  });
  const countFilter = { op: 'gte', path: 'toolCallCount', value: 1 };
  const withContent = (content: string): ModelTurnResponse => ({
    content,
    toolCalls: [{ id: 'a', name: 'order_refund', arguments: args }],
    usage,
    finishReason: 'tool_calls',
  });
  const refusedBeforeWrite = async (request: AgentLoopRequest, script: ModelTurnResponse[], label: string) => {
    const tools = fakeExecutor([readDescriptor, writeDescriptor], () => ({ content: 'refunded' }));
    const result = await runAgentLoop(request, {
      provider: scriptedProvider(script).provider,
      toolExecutor: tools.executor,
      shadowMode: false,
    });
    assert.equal(result.ok, false, label);
    if (result.ok) return;
    assert.equal(result.code, 'AGENT_OUTPUT_SCHEMA_INVALID', label);
    assert.ok(!tools.invoked.includes('order_refund'), label);
    assert.deepEqual(
      result.toolCalls.at(-1),
      {
        turn: result.turnsUsed,
        tool: 'order_refund',
        mutating: true,
        ok: false,
        argsSha256: argsDigest(args),
        errorCode: 'AGENT_OUTPUT_SCHEMA_INVALID',
      },
      label,
    );
  };

  await refusedBeforeWrite(
    governed({ stopCondition: countFilter }),
    [toolTurn('order_refund', args, 'a')],
    'tool-only turn',
  );
  await refusedBeforeWrite(
    governed({ stopCondition: countFilter }),
    [withContent('refunding now')],
    'invalid output',
  );
  await refusedBeforeWrite(
    governed({ stopCondition: { op: 'gte', path: 'toolCallCount', value: 2 } }),
    [
      { content: '{"answer":"looked up"}', toolCalls: [{ id: 'r', name: 'order_lookup', arguments: {} }], usage, finishReason: 'tool_calls' },
      toolTurn('order_refund', args, 'a'),
    ],
    'stale earlier output',
  );

  const acceptedTools = fakeExecutor([writeDescriptor], () => ({ content: 'refunded' }));
  const accepted = await runAgentLoop(governed({ stopCondition: countFilter }), {
    provider: scriptedProvider([withContent('{"answer":"refund issued"}')]).provider,
    toolExecutor: acceptedTools.executor,
    shadowMode: false,
  });
  assert.equal(accepted.ok, true);
  if (!accepted.ok) return;
  assert.equal(accepted.stopReason, 'stop_condition');
  assert.deepEqual(accepted.output, { answer: 'refund issued' });
  assert.deepEqual(acceptedTools.invoked, ['order_refund']);

  const followedTools = fakeExecutor([writeDescriptor], () => ({ content: 'refunded' }));
  const followed = await runAgentLoop(governed({}), {
    provider: scriptedProvider([toolTurn('order_refund', args, 'a'), finalTurn('{"answer":"refund issued"}')]).provider,
    toolExecutor: followedTools.executor,
    shadowMode: false,
  });
  assert.equal(followed.ok, true);
  if (!followed.ok) return;
  assert.deepEqual(followed.output, { answer: 'refund issued' });
  assert.deepEqual(followedTools.invoked, ['order_refund']);
});

test('a result-dependent stop never blocks a mutation issued with empty assistant content', async () => {
  const args = { orderId: 'ord-1', amount: 25 };
  const governed = (changes: Partial<AgentLoopRequest> = {}): AgentLoopRequest => ({
    ...baseRequest,
    mutationPolicy: 'warrant_required',
    resolvedWarrants: { order_refund: warrantFor('order_refund', args, writeDescriptor) },
    outputSchema: answerSchema,
    stopCondition: { op: 'eq', path: 'lastToolResult.refunded', value: true },
    ...changes,
  });
  const refunded = (value: boolean) => () => ({
    content: JSON.stringify({ refunded: value }),
    structuredContent: { refunded: value },
  });

  for (const value of [false, true]) {
    const tools = fakeExecutor([readDescriptor, writeDescriptor], refunded(value));
    const result = await runAgentLoop(governed(), {
      provider: scriptedProvider([toolTurn('order_refund', args, 'a'), finalTurn('{"answer":"refund issued"}')])
        .provider,
      toolExecutor: tools.executor,
      shadowMode: false,
    });
    assert.equal(result.ok, true, `refunded=${value}`);
    if (!result.ok) return;
    assert.deepEqual(result.output, { answer: 'refund issued' }, `refunded=${value}`);
    assert.equal(result.stopReason, 'final_output', `refunded=${value}`);
    assert.equal(result.turnsUsed, 2, `refunded=${value}`);
    assert.deepEqual(tools.invoked, ['order_refund'], `refunded=${value}`);
  }

  const stopsWithOutput = fakeExecutor([writeDescriptor], refunded(true));
  const stopped = await runAgentLoop(governed(), {
    provider: scriptedProvider([
      {
        content: '{"answer":"refund issued"}',
        toolCalls: [{ id: 'a', name: 'order_refund', arguments: args }],
        usage,
        finishReason: 'tool_calls',
      },
    ]).provider,
    toolExecutor: stopsWithOutput.executor,
    shadowMode: false,
  });
  assert.equal(stopped.ok, true);
  if (!stopped.ok) return;
  assert.equal(stopped.stopReason, 'stop_condition');
  assert.equal(stopped.turnsUsed, 1);
});

test('an aborted signal stops the loop before the next provider turn or governed write', async () => {
  const args = { orderId: 'ord-1', amount: 25 };
  const governed: AgentLoopRequest = {
    ...baseRequest,
    mutationPolicy: 'warrant_required',
    resolvedWarrants: { order_refund: warrantFor('order_refund', args, writeDescriptor) },
  };

  const midLoop = new AbortController();
  const midScript = scriptedProvider([
    toolTurn('order_lookup', {}, 'a'),
    toolTurn('order_refund', args, 'b'),
    finalTurn('refund issued'),
  ]);
  const midTools = fakeExecutor([readDescriptor, writeDescriptor], call => {
    if (call.name === 'order_lookup') midLoop.abort();
    return { content: 'ok' };
  });
  const cancelledMidLoop = await runAgentLoop(
    governed,
    { provider: midScript.provider, toolExecutor: midTools.executor, shadowMode: false },
    { signal: midLoop.signal },
  );
  assert.equal(cancelledMidLoop.ok, false);
  if (cancelledMidLoop.ok) return;
  assert.equal(cancelledMidLoop.code, 'AGENT_LOOP_CANCELLED');
  assert.equal(midScript.requests.length, 1);
  assert.deepEqual(midTools.invoked, ['order_lookup']);

  const beforeWrite = new AbortController();
  const signals: AbortSignal[] = [];
  const invoked: string[] = [];
  const cancellingExecutor: AgentToolExecutor = {
    async listTools(_context, signal) {
      signals.push(signal);
      beforeWrite.abort();
      return [readDescriptor, writeDescriptor];
    },
    async callTool(_context, call) {
      invoked.push(call.name);
      return { content: 'refunded' };
    },
  };
  const writeScript = scriptedProvider([toolTurn('order_refund', args, 'a'), finalTurn('refund issued')]);
  const cancelledBeforeWrite = await runAgentLoop(
    governed,
    { provider: writeScript.provider, toolExecutor: cancellingExecutor, shadowMode: false },
    { signal: beforeWrite.signal },
  );
  assert.equal(cancelledBeforeWrite.ok, false);
  if (cancelledBeforeWrite.ok) return;
  assert.equal(cancelledBeforeWrite.code, 'AGENT_LOOP_CANCELLED');
  assert.deepEqual(invoked, []);
  assert.equal(signals[0]?.aborted, true);
  assert.equal(writeScript.requests.length, 1);
  assert.equal(cancelledBeforeWrite.toolCalls[0]?.errorCode, 'AGENT_LOOP_CANCELLED');

  const atWrite = new AbortController();
  let toolsListed = false;
  const lateInvoked: string[] = [];
  const lateExecutor: AgentToolExecutor = {
    async listTools() {
      toolsListed = true;
      return [readDescriptor, writeDescriptor];
    },
    async callTool(_context, call) {
      lateInvoked.push(call.name);
      return { content: 'refunded' };
    },
  };
  const cancelledAtWrite = await runAgentLoop(
    governed,
    {
      provider: scriptedProvider([toolTurn('order_refund', args, 'a'), finalTurn('refund issued')]).provider,
      toolExecutor: lateExecutor,
      shadowMode: false,
      now: () => {
        if (toolsListed) atWrite.abort();
        return Date.now();
      },
    },
    { signal: atWrite.signal },
  );
  assert.equal(cancelledAtWrite.ok, false);
  if (cancelledAtWrite.ok) return;
  assert.equal(cancelledAtWrite.code, 'AGENT_LOOP_CANCELLED');
  assert.deepEqual(lateInvoked, []);

  const providerSignals: AbortSignal[] = [];
  const duringTurn = new AbortController();
  const hungProvider: AgentModelProvider = {
    system: 'test',
    complete(_request, signal) {
      providerSignals.push(signal);
      queueMicrotask(() => duringTurn.abort());
      return new Promise<ModelTurnResponse>(() => {});
    },
  };
  const cancelledDuringTurn = await runAgentLoop(
    governed,
    { provider: hungProvider, toolExecutor: fakeExecutor([writeDescriptor]).executor, shadowMode: false },
    { signal: duringTurn.signal },
  );
  assert.equal(cancelledDuringTurn.ok, false);
  if (cancelledDuringTurn.ok) return;
  assert.equal(cancelledDuringTurn.code, 'AGENT_LOOP_CANCELLED');
  assert.equal(providerSignals[0]?.aborted, true);

  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  const neverStarted = await runAgentLoop(
    governed,
    { provider: failingProvider, toolExecutor: fakeExecutor([writeDescriptor]).executor, shadowMode: false },
    { signal: alreadyAborted.signal },
  );
  assert.equal(neverStarted.ok, false);
  if (neverStarted.ok) return;
  assert.equal(neverStarted.code, 'AGENT_LOOP_CANCELLED');
  assert.equal(neverStarted.turnsUsed, 0);
});

test('closing the HTTP connection cancels a running agent loop before its governed write', async () => {
  const secret = 'internal-secret';
  const nowSec = 1_800_000_000;
  const args = { orderId: 'ord-1', amount: 25 };
  const invoked: string[] = [];
  let providerCalls = 0;
  let lookupStarted = (): void => {};
  const started = new Promise<void>(resolve => { lookupStarted = resolve; });
  let releaseLookup = (): void => {};
  const released = new Promise<void>(resolve => { releaseLookup = resolve; });
  let loopFinished = (): void => {};
  const finished = new Promise<void>(resolve => { loopFinished = resolve; });
  let socketClosed = (): void => {};
  const disconnected = new Promise<void>(resolve => { socketClosed = resolve; });
  let lookupSignal: AbortSignal | undefined;
  const provider: AgentModelProvider = {
    system: 'test',
    async complete() {
      providerCalls += 1;
      return providerCalls === 1 ? toolTurn('order_lookup', {}, 'a') : toolTurn('order_refund', args, `b${providerCalls}`);
    },
  };
  const toolExecutor: AgentToolExecutor = {
    async listTools() {
      return [readDescriptor, writeDescriptor];
    },
    async callTool(_context, call, signal) {
      invoked.push(call.name);
      if (call.name === 'order_lookup') {
        lookupSignal = signal;
        lookupStarted();
        await released;
      }
      return { content: 'ok' };
    },
  };
  const server = createAgentActivityServer({
    internalAuthSecret: secret,
    nowSec,
    deps: { provider, toolExecutor, shadowMode: false, otelExporter: { export: () => loopFinished() } },
  });
  server.on('connection', socket => socket.on('close', () => socketClosed()));
  const url = new URL(await listen(server));
  const path = '/activities/agent.run';
  const body = JSON.stringify({
    ...baseRequest,
    timeoutMs: 30_000,
    mutationPolicy: 'warrant_required',
    resolvedWarrants: { order_refund: warrantFor('order_refund', args, writeDescriptor) },
  });

  try {
    const client = http.request({
      host: url.hostname,
      port: url.port,
      path,
      method: 'POST',
      headers: {
        'x-archway-internal-signature': signInternalRequest('POST', path, body, secret, nowSec),
        'x-archway-org-id': 'org1',
        'content-length': Buffer.byteLength(body),
      },
    });
    client.on('error', () => {});
    client.end(body);
    await started;
    assert.equal(lookupSignal?.aborted, false);
    client.destroy();
    await disconnected;
    await new Promise<void>(resolve => setImmediate(resolve));
    const abortedOnDisconnect = lookupSignal?.aborted;
    releaseLookup();
    await finished;
    assert.equal(abortedOnDisconnect, true);
    assert.equal(providerCalls, 1);
    assert.deepEqual(invoked, ['order_lookup']);
  } finally {
    releaseLookup();
    await close(server);
  }
});

test('the cumulative tool call cap stops the loop before call 201', async () => {
  let turns = 0;
  const provider: AgentModelProvider = {
    system: 'test',
    async complete() {
      turns += 1;
      return {
        toolCalls: Array.from({ length: 16 }, (_, index) => ({ id: `t${turns}-${index}`, name: 'order_lookup', arguments: {} })),
        usage: { inputTokens: 1, outputTokens: 1 },
        finishReason: 'tool_calls',
      };
    },
  };
  const { executor, invoked } = fakeExecutor([readDescriptor]);
  const result = await runAgentLoop(
    { ...readOnlyRequest, maxTurns: 25, maxTokens: 200_000 },
    { provider, toolExecutor: executor, shadowMode: false },
  );
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'AGENT_TOOL_LIMIT_EXCEEDED');
  assert.equal(invoked.length, 200);
  assert.equal(result.toolCalls.length, 200);
  assert.equal(result.turnsUsed, 13);
  assert.equal(result.toolCalls.every(entry => entry.ok), true);
});

test('instruction length is measured in Unicode code points', async () => {
  const astral = '\u{1F600}';
  assert.equal(astral.length, 2);
  const accepted = await runAgentLoop(
    { ...readOnlyRequest, maxTokens: 200_000, instructions: astral.repeat(16_000) },
    {
      provider: scriptedProvider([finalTurn('done')]).provider,
      toolExecutor: fakeExecutor([readDescriptor]).executor,
      shadowMode: false,
    },
  );
  assert.equal(accepted.ok, true);
  for (const instructions of [astral.repeat(16_001), `${astral.repeat(15_999)}ab`]) {
    const rejected = await runAgentLoop(
      { ...readOnlyRequest, maxTokens: 200_000, instructions },
      { provider: failingProvider, toolExecutor: fakeExecutor([readDescriptor]).executor, shadowMode: false },
    );
    assert.equal(rejected.ok, false);
    if (rejected.ok) return;
    assert.equal(rejected.code, 'AGENT_LOOP_INVALID_REQUEST');
  }
});

test('credential-named input properties are blocked before the model sees them', async () => {
  const inputs: Record<string, unknown>[] = [
    { apiKey: 'plain-key-value-123456' },
    { password: 'my-secret-password' },
    { order: { id: 'ord-1', auth: { token: 'plain-token-value' } } },
  ];
  for (const input of inputs) {
    const label = JSON.stringify(input);
    const result = await runAgentLoop(
      { ...readOnlyRequest, input },
      { provider: failingProvider, toolExecutor: fakeExecutor([readDescriptor]).executor, shadowMode: false },
    );
    assert.equal(result.ok, false, label);
    if (result.ok) return;
    assert.equal(result.code, 'AGENT_SECRET_LEAK_BLOCKED', label);
    assert.equal(result.turnsUsed, 0, label);
    assert.deepEqual(result.transcript[1], { turn: 0, role: 'user', content: '[REDACTED]', redacted: true }, label);
    const serialized = JSON.stringify(result);
    for (const leaked of ['plain-key-value-123456', 'my-secret-password', 'plain-token-value']) {
      assert.equal(serialized.includes(leaked), false, label);
    }
  }
  const benign = await runAgentLoop(
    { ...readOnlyRequest, input: { orderId: 'ord-1', note: 'customer asked about a password reset' } },
    {
      provider: scriptedProvider([finalTurn('done')]).provider,
      toolExecutor: fakeExecutor([readDescriptor]).executor,
      shadowMode: false,
    },
  );
  assert.equal(benign.ok, true);
});

test('a mutating call must be the only tool call in its turn', async () => {
  const args = { orderId: 'ord-1', amount: 25 };
  const warrant = warrantFor('order_refund', args, writeDescriptor);
  const { executor, invoked } = fakeExecutor([readDescriptor, writeDescriptor]);
  const result = await runAgentLoop(
    { ...baseRequest, mutationPolicy: 'warrant_required', resolvedWarrants: { order_refund: warrant } },
    {
      provider: scriptedProvider([
        {
          toolCalls: [
            { id: 'a', name: 'order_refund', arguments: args },
            { id: 'b', name: 'order_lookup', arguments: {} },
          ],
          usage,
          finishReason: 'tool_calls',
        },
      ]).provider,
      toolExecutor: executor,
      shadowMode: false,
    },
  );

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'AGENT_MUTATION_FORBIDDEN');
  assert.deepEqual(invoked, []);
});

test('shadow mode drops resolved warrants and executes zero mutations', async () => {
  const args = { orderId: 'ord-1', amount: 25 };
  const warrant = warrantFor('order_refund', args, writeDescriptor);
  const { executor, invoked } = fakeExecutor([readDescriptor, writeDescriptor]);

  const result = await runAgentLoop(
    { ...baseRequest, mutationPolicy: 'warrant_required', resolvedWarrants: { order_refund: warrant } },
    {
      provider: scriptedProvider([toolTurn('order_refund', args, 'a')]).provider,
      toolExecutor: executor,
      shadowMode: true,
    },
  );

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'AGENT_MUTATION_FORBIDDEN');
  assert.deepEqual(invoked, []);
});

test('blocks and redacts secrets in model output, tool arguments and tool output', async () => {
  const leakedModel = await runAgentLoop(readOnlyRequest, {
    provider: scriptedProvider([finalTurn(`the key is ${secretToken}`)]).provider,
    toolExecutor: fakeExecutor([readDescriptor]).executor,
    shadowMode: false,
  });
  assert.equal(leakedModel.ok, false);
  if (leakedModel.ok) return;
  assert.equal(leakedModel.code, 'AGENT_SECRET_LEAK_BLOCKED');
  assert.equal(JSON.stringify(leakedModel).includes(secretToken), false);
  assert.deepEqual(leakedModel.transcript.at(-1), { turn: 1, role: 'assistant', content: '[REDACTED]', redacted: true });

  const toolLeak = fakeExecutor([readDescriptor], () => ({ content: `credential ${secretToken}` }));
  const leakedTool = await runAgentLoop(readOnlyRequest, {
    provider: scriptedProvider([toolTurn('order_lookup', {}, 'a'), finalTurn('done')]).provider,
    toolExecutor: toolLeak.executor,
    shadowMode: false,
  });
  assert.equal(leakedTool.ok, false);
  if (leakedTool.ok) return;
  assert.equal(leakedTool.code, 'AGENT_SECRET_LEAK_BLOCKED');
  assert.equal(JSON.stringify(leakedTool).includes(secretToken), false);
  assert.deepEqual(leakedTool.transcript.at(-1), {
    turn: 1,
    role: 'tool',
    toolCallId: 'a',
    tool: 'order_lookup',
    content: '[REDACTED]',
    redacted: true,
  });

  const argLeak = fakeExecutor([readDescriptor]);
  const leakedArgs = await runAgentLoop(readOnlyRequest, {
    provider: scriptedProvider([toolTurn('order_lookup', { note: secretToken }, 'a')]).provider,
    toolExecutor: argLeak.executor,
    shadowMode: false,
  });
  assert.equal(leakedArgs.ok, false);
  if (leakedArgs.ok) return;
  assert.equal(leakedArgs.code, 'AGENT_SECRET_LEAK_BLOCKED');
  assert.equal(JSON.stringify(leakedArgs).includes(secretToken), false);
  assert.deepEqual(argLeak.invoked, []);

  const leakedRequest = await runAgentLoop(
    { ...readOnlyRequest, instructions: `use ${secretToken}` },
    { provider: failingProvider, toolExecutor: fakeExecutor([readDescriptor]).executor, shadowMode: false },
  );
  assert.equal(leakedRequest.ok, false);
  if (leakedRequest.ok) return;
  assert.equal(leakedRequest.code, 'AGENT_SECRET_LEAK_BLOCKED');
  assert.equal(JSON.stringify(leakedRequest).includes(secretToken), false);
  assert.deepEqual(leakedRequest.transcript[0], { turn: 0, role: 'system', content: '[REDACTED]', redacted: true });
});

test('validates the declared output schema and falls back to trimmed text without one', async () => {
  for (const content of ['not json', '{"answer":3}', '{"answer":"ok","extra":1}']) {
    const result = await runAgentLoop(
      { ...readOnlyRequest, outputSchema: answerSchema },
      {
        provider: scriptedProvider([finalTurn(content)]).provider,
        toolExecutor: fakeExecutor([readDescriptor]).executor,
        shadowMode: false,
      },
    );
    assert.equal(result.ok, false, content);
    if (result.ok) return;
    assert.equal(result.code, 'AGENT_OUTPUT_SCHEMA_INVALID', content);
  }

  const text = await runAgentLoop(readOnlyRequest, {
    provider: scriptedProvider([finalTurn('  plain answer  ')]).provider,
    toolExecutor: fakeExecutor([readDescriptor]).executor,
    shadowMode: false,
  });
  assert.equal(text.ok, true);
  if (!text.ok) return;
  assert.equal(text.output, 'plain answer');
  assert.equal(text.stopReason, 'final_output');
});

test('a stop phrase ends the loop without running that turn\'s tool calls', async () => {
  const { executor, invoked } = fakeExecutor([readDescriptor]);
  const result = await runAgentLoop(
    { ...readOnlyRequest, stopCondition: 'TASK COMPLETE' },
    {
      provider: scriptedProvider([
        {
          content: 'TASK COMPLETE, nothing to do',
          toolCalls: [{ id: 'a', name: 'order_lookup', arguments: {} }],
          usage,
          finishReason: 'tool_calls',
        },
      ]).provider,
      toolExecutor: executor,
      shadowMode: false,
    },
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.stopReason, 'stop_condition');
  assert.equal(result.output, 'TASK COMPLETE, nothing to do');
  assert.equal(result.turnsUsed, 1);
  assert.deepEqual(invoked, []);
  assert.deepEqual(result.toolCalls, []);
});

test('a filter stop condition ends the loop on the loop state after a completed turn', async () => {
  const counted = scriptedProvider([
    toolTurn('order_lookup', {}, 'a'),
    toolTurn('order_lookup', {}, 'b'),
    toolTurn('order_lookup', {}, 'c'),
  ]);
  const byCount = await runAgentLoop(
    { ...readOnlyRequest, stopCondition: { op: 'gte', path: 'toolCallCount', value: 2 } },
    { provider: counted.provider, toolExecutor: fakeExecutor([readDescriptor]).executor, shadowMode: false },
  );
  assert.equal(byCount.ok, true);
  if (!byCount.ok) return;
  assert.equal(byCount.stopReason, 'stop_condition');
  assert.equal(byCount.output, null);
  assert.equal(byCount.turnsUsed, 2);
  assert.equal(counted.requests.length, 2);

  const structured = fakeExecutor([readDescriptor], () => ({
    content: '{"status":"done"}',
    structuredContent: { status: 'done' },
  }));
  const byResult = await runAgentLoop(
    { ...readOnlyRequest, stopCondition: { op: 'eq', path: 'lastToolResult.status', value: 'done' } },
    {
      provider: scriptedProvider([
        { content: 'checking', toolCalls: [{ id: 'a', name: 'order_lookup', arguments: {} }], usage, finishReason: 'tool_calls' },
      ]).provider,
      toolExecutor: structured.executor,
      shadowMode: false,
    },
  );
  assert.equal(byResult.ok, true);
  if (!byResult.ok) return;
  assert.equal(byResult.stopReason, 'stop_condition');
  assert.equal(byResult.output, 'checking');
  assert.equal(byResult.turnsUsed, 1);
});

test('a verified warrant drives a real Connect mutation through ledger verify and completion', async () => {
  const methods: string[] = [];
  const params: Record<string, unknown>[] = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += String(chunk);
    const parsed = JSON.parse(body) as { id: number; method: string; params: Record<string, unknown> };
    methods.push(parsed.method);
    params.push(parsed.params);
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: parsed.id,
        result:
          parsed.method === 'tools/list'
            ? { tools: [writeDescriptor] }
            : { content: [{ type: 'text', text: '{"refunded":true}' }], structuredContent: { refunded: true } },
      }),
    );
  });
  const baseUrl = await listen(server);
  const verifications: { toolName: string; schemaHash: string; arguments: Record<string, unknown> }[] = [];
  const completions: string[] = [];
  const executor = new ConnectMcpToolExecutor({
    baseUrl,
    tokenResolver: () => 'mock-profile-token',
    allowInsecureLocalhostForTests: true,
    warrantVerifier: async request => {
      verifications.push({ toolName: request.toolName, schemaHash: request.schemaHash, arguments: request.arguments });
      return { ok: true, actionId: 'act-1' };
    },
    completeAction: async request => {
      completions.push(request.status);
    },
  });

  try {
    const args = { orderId: 'ord-1', amount: 25 };
    const warrant = warrantFor('order_refund', args, writeDescriptor);
    const result = await runAgentLoop(
      {
        ...baseRequest,
        allowedTools: ['order_refund'],
        mutationPolicy: 'warrant_required',
        resolvedWarrants: { order_refund: warrant },
      },
      {
        provider: scriptedProvider([toolTurn('order_refund', args, 'a'), finalTurn('refund issued')]).provider,
        toolExecutor: executor,
        shadowMode: false,
      },
    );

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.output, 'refund issued');
    assert.deepEqual(methods, ['tools/list', 'tools/call']);
    assert.deepEqual(completions, ['succeeded']);
    assert.equal(verifications.length, 1);
    assert.equal(verifications[0]?.toolName, 'order_refund');
    assert.equal(verifications[0]?.schemaHash, computeToolDigest(writeDescriptor));
    assert.deepEqual(verifications[0]?.arguments, args);
    assert.deepEqual(result.toolCalls, [
      {
        turn: 1,
        tool: 'order_refund',
        mutating: true,
        ok: true,
        argsSha256: argsDigest(args),
        warrantActionId: 'act-1',
      },
    ]);
    assert.equal(result.transcript.at(-2)?.content, '{"refunded":true}');

    const unverifiable = new ConnectMcpToolExecutor({
      baseUrl,
      tokenResolver: () => 'mock-profile-token',
      allowInsecureLocalhostForTests: true,
    });
    const rejected = await runAgentLoop(
      {
        ...baseRequest,
        allowedTools: ['order_refund'],
        mutationPolicy: 'warrant_required',
        resolvedWarrants: { order_refund: warrantFor('order_refund', args, writeDescriptor) },
      },
      {
        provider: scriptedProvider([toolTurn('order_refund', args, 'a')]).provider,
        toolExecutor: unverifiable,
        shadowMode: false,
      },
    );
    assert.equal(rejected.ok, false);
    if (rejected.ok) return;
    assert.equal(rejected.code, 'AGENT_WARRANT_MISMATCH');
    assert.equal(rejected.toolCalls[0]?.errorCode, 'AGENT_WARRANT_MISMATCH');
    assert.deepEqual(methods, ['tools/list', 'tools/call', 'tools/list']);
  } finally {
    await close(server);
  }
});

test('the signed activity endpoint dispatches mode agent_loop to the agent loop only', async () => {
  const secret = 'internal-secret';
  const nowSec = 1_800_000_000;
  const provider: AgentModelProvider = {
    system: 'test',
    async complete() {
      return finalTurn('{"answer":"ok"}');
    },
  };
  const server = createAgentActivityServer({
    internalAuthSecret: secret,
    nowSec,
    deps: { provider, toolExecutor: fakeExecutor([readDescriptor]).executor, shadowMode: false },
  });
  const url = await listen(server);
  const path = '/activities/agent.run';
  const post = async (body: string): Promise<Response> =>
    await fetch(`${url}${path}`, {
      method: 'POST',
      headers: {
        'x-archway-internal-signature': signInternalRequest('POST', path, body, secret, nowSec),
        'x-archway-org-id': 'org1',
      },
      body,
    });

  try {
    const loopResponse = await post(JSON.stringify({ ...readOnlyRequest, outputSchema: answerSchema }));
    assert.equal(loopResponse.status, 200);
    assert.match(loopResponse.headers.get('x-archway-trace-id') ?? '', /^[a-f0-9]{32}$/);
    const loopPayload = (await loopResponse.json()) as AgentLoopResult;
    assert.equal(loopPayload.ok, true);
    if (!loopPayload.ok) return;
    assert.equal(loopPayload.status, 'completed');
    assert.equal(loopPayload.stopReason, 'final_output');
    assert.deepEqual(loopPayload.output, { answer: 'ok' });
    assert.match(loopPayload.transcriptSha256, /^sha256:[0-9a-f]{64}$/);

    const bounded: AgentRunRequest = {
      orgId: 'org1',
      connectProfileSlug: 'profile',
      instructions: 'Answer the question',
      allowedTools: ['order_lookup'],
      maxSteps: 2,
      timeoutMs: 2000,
      outputSchema: answerSchema,
      model: 'test-model',
    };
    const boundedResponse = await post(JSON.stringify(bounded));
    assert.equal(boundedResponse.status, 200);
    const boundedPayload = (await boundedResponse.json()) as Record<string, unknown>;
    assert.equal(boundedPayload.ok, true);
    assert.equal(boundedPayload.transcriptSha256, undefined);
    assert.notEqual(boundedPayload.usage, undefined);
  } finally {
    await close(server);
  }
});

test('loop items sharing a workflow and node within one second are not mistaken for replays', async () => {
  const secret = 'internal-secret';
  const nowSec = 1_800_000_000;
  let runs = 0;
  const provider: AgentModelProvider = {
    system: 'test',
    async complete() {
      runs++;
      return finalTurn('done');
    },
  };
  const server = createAgentActivityServer({
    internalAuthSecret: secret,
    nowSec,
    deps: { provider, toolExecutor: fakeExecutor([readDescriptor]).executor, shadowMode: false },
  });
  const url = await listen(server);
  const path = '/activities/agent.run';
  const post = async (body: string): Promise<Response> =>
    await fetch(`${url}${path}`, {
      method: 'POST',
      headers: {
        'x-archway-internal-signature': signInternalRequest('POST', path, body, secret, nowSec),
        'x-archway-org-id': 'org1',
      },
      body,
    });
  const item = (loopIndex: number): string =>
    JSON.stringify({ ...readOnlyRequest, invocationId: `wf-1:run-1:agent-node:item:${loopIndex}` });

  try {
    assert.equal(JSON.parse(item(0)).workflowId, JSON.parse(item(1)).workflowId);
    assert.equal(JSON.parse(item(0)).nodeId, JSON.parse(item(1)).nodeId);
    for (const loopIndex of [0, 1, 2]) {
      const response = await post(item(loopIndex));
      assert.equal(response.status, 200, `item ${loopIndex}`);
      const payload = (await response.json()) as AgentLoopResult;
      assert.equal(payload.ok, true, `item ${loopIndex}`);
    }
    assert.equal(runs, 3);

    const replayed = await post(item(1));
    assert.equal(replayed.status, 409);
    assert.deepEqual(await replayed.json(), { ok: false, error: 'replay_detected' });
    assert.equal(runs, 3);

    for (const invocationId of ['', 'x'.repeat(513), 7]) {
      const response = await post(JSON.stringify({ ...readOnlyRequest, invocationId }));
      assert.equal(response.status, 200);
      const payload = (await response.json()) as AgentLoopResult;
      assert.equal(payload.ok, false);
      if (payload.ok) return;
      assert.equal(payload.code, 'AGENT_LOOP_INVALID_REQUEST');
    }
    assert.equal(runs, 3);
  } finally {
    await close(server);
  }
});

test('a tool result the executor already truncated stays marked truncated in the transcript', async () => {
  const run = async (reply: AgentToolCallResult): Promise<AgentLoopTranscriptEntry | undefined> => {
    const result = await runAgentLoop({ ...readOnlyRequest, maxTokens: 200_000 }, {
      provider: scriptedProvider([toolTurn('order_lookup', {}, 'a'), finalTurn('done')]).provider,
      toolExecutor: fakeExecutor([readDescriptor], () => reply).executor,
      shadowMode: false,
    });
    assert.equal(result.ok, true);
    assert.equal(result.transcriptSha256, `sha256:${canonicalDigest(AGENT_LOOP_TRANSCRIPT_DOMAIN, result.transcript)}`);
    return result.transcript.find(entry => entry.role === 'tool');
  };

  assert.deepEqual(await run({ truncated: true, content: 'short' }), {
    turn: 1,
    role: 'tool',
    toolCallId: 'a',
    tool: 'order_lookup',
    content: 'short',
    truncated: true,
  });
  assert.deepEqual(await run({ truncated: false, content: 'short' }), {
    turn: 1,
    role: 'tool',
    toolCallId: 'a',
    tool: 'order_lookup',
    content: 'short',
  });

  const oversized = 'x'.repeat(140_000);
  const local = await run({ content: oversized });
  assert.equal(local?.truncated, true);
  assert.equal(local?.contentSha256, `sha256:${sha256Hex(oversized)}`);
  const both = await run({ truncated: true, content: oversized });
  assert.equal(both?.truncated, true);
  assert.equal(both?.contentSha256, `sha256:${sha256Hex(oversized)}`);
});

test('malformed agent loop requests fail closed with a structured code and never throw', async () => {
  const warrant = warrantFor('order_refund', {}, writeDescriptor);
  const cases: [Record<string, unknown>, string][] = [
    [{ mode: 'bounded_agent' }, 'AGENT_LOOP_INVALID_REQUEST'],
    [{ orgId: '' }, 'AGENT_LOOP_INVALID_REQUEST'],
    [{ connectProfileSlug: 'Bad Slug' }, 'AGENT_LOOP_INVALID_REQUEST'],
    [{ instructions: '   ' }, 'AGENT_LOOP_INVALID_REQUEST'],
    [{ instructions: 'x'.repeat(16_001) }, 'AGENT_LOOP_INVALID_REQUEST'],
    [{ allowedTools: [] }, 'AGENT_LOOP_INVALID_REQUEST'],
    [{ allowedTools: ['order_lookup', 'order_lookup'] }, 'AGENT_LOOP_INVALID_REQUEST'],
    [{ allowedTools: ['bad name'] }, 'AGENT_LOOP_INVALID_REQUEST'],
    [{ maxTurns: 0 }, 'AGENT_LOOP_INVALID_REQUEST'],
    [{ maxTurns: 26 }, 'AGENT_LOOP_INVALID_REQUEST'],
    [{ maxTokens: 511 }, 'AGENT_LOOP_INVALID_REQUEST'],
    [{ maxTokens: 200_001 }, 'AGENT_LOOP_INVALID_REQUEST'],
    [{ timeoutMs: 999 }, 'AGENT_LOOP_INVALID_REQUEST'],
    [{ timeoutMs: 300_001 }, 'AGENT_LOOP_INVALID_REQUEST'],
    [{ mutationPolicy: 'anything' }, 'AGENT_LOOP_INVALID_REQUEST'],
    [{ temperature: 3 }, 'AGENT_LOOP_INVALID_REQUEST'],
    [{ resolvedWarrants: { order_refund: warrant } }, 'AGENT_LOOP_INVALID_REQUEST'],
    [{ mutationPolicy: 'warrant_required', resolvedWarrants: { other_tool: warrant } }, 'AGENT_LOOP_INVALID_REQUEST'],
    [
      { mutationPolicy: 'warrant_required', resolvedWarrants: { order_refund: { ...warrant, schemaHash: 'nope' } } },
      'AGENT_LOOP_INVALID_REQUEST',
    ],
    [{ stopCondition: { op: 'nope' } }, 'AGENT_LOOP_INVALID_REQUEST'],
    [{ stopCondition: 42 }, 'AGENT_LOOP_INVALID_REQUEST'],
    [{ outputSchema: { type: 'string', pattern: '(a+)+' } }, 'AGENT_OUTPUT_SCHEMA_INVALID'],
    [{ allowedTools: ['action_ledger.approve_action'] }, 'AGENT_SELF_APPROVAL_BLOCKED'],
  ];

  for (const [patch, code] of cases) {
    const label = JSON.stringify(patch).slice(0, 80);
    const result = await runAgentLoop({ ...baseRequest, ...patch } as AgentLoopRequest, {
      provider: failingProvider,
      toolExecutor: fakeExecutor([]).executor,
      shadowMode: false,
    });
    assert.equal(result.ok, false, label);
    if (result.ok) return;
    assert.equal(result.code, code, label);
    assert.equal(result.turnsUsed, 0, label);
    assert.deepEqual(result.transcript, [], label);
    assert.equal(result.transcriptSha256, `sha256:${canonicalDigest(AGENT_LOOP_TRANSCRIPT_DOMAIN, [])}`, label);
  }
});

test('a read-only tool failure is reported to the model and the loop carries on', async () => {
  let attempt = 0;
  const { executor, invoked } = fakeExecutor([readDescriptor], () => {
    attempt += 1;
    if (attempt === 1) throw new Error('upstream unavailable');
    return { content: 'ok' };
  });
  const { provider } = scriptedProvider([
    toolTurn('order_lookup', {}, 'a'),
    toolTurn('order_lookup', {}, 'b'),
    finalTurn('recovered'),
  ]);

  const result = await runAgentLoop(readOnlyRequest, { provider, toolExecutor: executor, shadowMode: false });

  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.output, 'recovered');
  assert.deepEqual(invoked, ['order_lookup', 'order_lookup']);
  assert.deepEqual(result.toolCalls.map(entry => [entry.ok, entry.errorCode]), [
    [false, 'AGENT_TOOL_ERROR'],
    [true, undefined],
  ]);
  assert.equal(result.transcript[3]?.isError, true);
  assert.equal(result.transcript[3]?.content, 'Tool call failed');
});

test('a truncated model response never dispatches its tool calls or completes the loop', async () => {
  const args = { orderId: 'ord-1', amount: 25 };
  const governed: AgentLoopRequest = {
    ...baseRequest,
    mutationPolicy: 'warrant_required',
    resolvedWarrants: { order_refund: warrantFor('order_refund', args, writeDescriptor) },
  };

  const tools = fakeExecutor([readDescriptor, writeDescriptor], () => ({ content: 'refunded' }));
  const script = scriptedProvider([
    { content: 'refunding', toolCalls: [{ id: 'a', name: 'order_refund', arguments: args }], usage, finishReason: 'length' },
    finalTurn('refund issued'),
  ]);
  const truncated = await runAgentLoop(governed, {
    provider: script.provider,
    toolExecutor: tools.executor,
    shadowMode: false,
  });
  assert.equal(truncated.ok, false);
  if (truncated.ok) return;
  assert.equal(truncated.code, 'AGENT_LOOP_TOKEN_BUDGET_EXCEEDED');
  assert.deepEqual(tools.invoked, []);
  assert.deepEqual(tools.contexts, []);
  assert.equal(script.requests.length, 1);
  assert.equal(truncated.turnsUsed, 1);
  assert.equal(truncated.totalTokens, 15);
  assert.deepEqual(truncated.toolCalls, []);
  assert.deepEqual(truncated.completedActionIds, []);
  assert.deepEqual(truncated.uncertainActionIds, []);
  assert.equal(truncated.transcript.some(entry => entry.role === 'assistant'), false);

  const readTools = fakeExecutor([readDescriptor]);
  const truncatedRead = await runAgentLoop(readOnlyRequest, {
    provider: scriptedProvider([{ ...toolTurn('order_lookup', {}, 'a'), finishReason: 'length' }]).provider,
    toolExecutor: readTools.executor,
    shadowMode: false,
  });
  assert.equal(truncatedRead.ok, false);
  if (truncatedRead.ok) return;
  assert.equal(truncatedRead.code, 'AGENT_LOOP_TOKEN_BUDGET_EXCEEDED');
  assert.deepEqual(readTools.invoked, []);

  const stopTools = fakeExecutor([readDescriptor, writeDescriptor]);
  const truncatedStop = await runAgentLoop(
    { ...governed, stopCondition: 'DONE' },
    {
      provider: scriptedProvider([{ content: 'DONE', usage, finishReason: 'length' }]).provider,
      toolExecutor: stopTools.executor,
      shadowMode: false,
    },
  );
  assert.equal(truncatedStop.ok, false);
  if (truncatedStop.ok) return;
  assert.equal(truncatedStop.code, 'AGENT_LOOP_TOKEN_BUDGET_EXCEEDED');

  const truncatedFinal = await runAgentLoop(
    { ...readOnlyRequest, outputSchema: answerSchema },
    {
      provider: scriptedProvider([{ content: '{"answer":"cut"}', usage, finishReason: 'length' }]).provider,
      toolExecutor: fakeExecutor([readDescriptor]).executor,
      shadowMode: false,
    },
  );
  assert.equal(truncatedFinal.ok, false);
  if (truncatedFinal.ok) return;
  assert.equal(truncatedFinal.code, 'AGENT_LOOP_TOKEN_BUDGET_EXCEEDED');
});

const cancelDescriptor: ConnectMcpToolDescriptor = { ...writeDescriptor, name: 'order_cancel' };

test('failures report which warrant actions completed and which are uncertain', async () => {
  const refundArgs = { orderId: 'ord-1', amount: 25 };
  const cancelArgs = { orderId: 'ord-1' };
  const governed = (changes: Partial<AgentLoopRequest> = {}): AgentLoopRequest => ({
    ...baseRequest,
    allowedTools: ['order_lookup', 'order_refund', 'order_cancel'],
    mutationPolicy: 'warrant_required',
    resolvedWarrants: {
      order_refund: warrantFor('order_refund', refundArgs, writeDescriptor),
      order_cancel: { ...warrantFor('order_cancel', cancelArgs, cancelDescriptor), actionId: 'act-2' },
    },
    ...changes,
  });
  const descriptors = [readDescriptor, writeDescriptor, cancelDescriptor];
  const evidence = async (
    request: AgentLoopRequest,
    script: ModelTurnResponse[],
    reply: (call: AgentToolCall, dispatch: () => void) => AgentToolCallResult | Promise<AgentToolCallResult>,
  ) => {
    const invoked: string[] = [];
    const executor: AgentToolExecutor = {
      tracksPreDispatch: true,
      async listTools() {
        return descriptors;
      },
      async callTool(_context, call, _signal, onBeforeDispatch) {
        invoked.push(call.name);
        return reply(call, () => onBeforeDispatch?.());
      },
    };
    const result = await runAgentLoop(request, {
      provider: scriptedProvider(script).provider,
      toolExecutor: executor,
      shadowMode: false,
    });
    assert.equal(result.ok, false);
    if (result.ok) throw new Error('expected a failure');
    return { result, invoked };
  };

  const leaked = await evidence(governed({ input: { note: secretToken } }), [], () => ({ content: 'ok' }));
  assert.equal(leaked.result.code, 'AGENT_SECRET_LEAK_BLOCKED');
  assert.deepEqual(leaked.invoked, []);
  assert.deepEqual(leaked.result.completedActionIds, []);
  assert.deepEqual(leaked.result.uncertainActionIds, []);

  const firstTurn = await evidence(
    governed(),
    [{ usage, finishReason: 'stop', toolCalls: 'broken' as unknown as [] }],
    () => ({ content: 'ok' }),
  );
  assert.equal(firstTurn.result.code, 'AGENT_MODEL_ERROR');
  assert.deepEqual(firstTurn.result.completedActionIds, []);
  assert.deepEqual(firstTurn.result.uncertainActionIds, []);

  const mismatched = await evidence(
    governed(),
    [toolTurn('order_refund', { orderId: 'ord-1', amount: 26 }, 'a')],
    () => ({ content: 'ok' }),
  );
  assert.equal(mismatched.result.code, 'AGENT_WARRANT_MISMATCH');
  assert.deepEqual(mismatched.invoked, []);
  assert.deepEqual(mismatched.result.uncertainActionIds, []);

  const rejected = await evidence(governed(), [toolTurn('order_refund', refundArgs, 'a')], () => {
    throw new AgentError('AGENT_TOOL_NOT_READ_ONLY', 'Warrant rejected');
  });
  assert.equal(rejected.result.code, 'AGENT_WARRANT_MISMATCH');
  assert.deepEqual(rejected.invoked, ['order_refund']);
  assert.deepEqual(rejected.result.completedActionIds, []);
  assert.deepEqual(rejected.result.uncertainActionIds, []);

  const crashed = await evidence(governed(), [toolTurn('order_refund', refundArgs, 'a')], (_call, dispatch) => {
    dispatch();
    throw new Error('connection reset');
  });
  assert.equal(crashed.result.code, 'AGENT_TOOL_ERROR');
  assert.deepEqual(crashed.invoked, ['order_refund']);
  assert.deepEqual(crashed.result.completedActionIds, []);
  assert.deepEqual(crashed.result.uncertainActionIds, ['act-1']);

  const reportedError = await evidence(governed(), [toolTurn('order_refund', refundArgs, 'a')], () => ({
    content: 'refund failed',
    isError: true,
  }));
  assert.equal(reportedError.result.code, 'AGENT_TOOL_ERROR');
  assert.deepEqual(reportedError.result.completedActionIds, []);
  assert.deepEqual(reportedError.result.uncertainActionIds, ['act-1']);

  const sealedFailure = await evidence(governed(), [toolTurn('order_refund', refundArgs, 'a')], () => ({
    content: 'refund failed',
    isError: true,
    ledgerSealed: 'failed',
  }));
  assert.equal(sealedFailure.result.code, 'AGENT_TOOL_ERROR');
  assert.deepEqual(sealedFailure.result.completedActionIds, []);
  assert.deepEqual(sealedFailure.result.uncertainActionIds, []);

  const sealedSuccessWithError = await evidence(governed(), [toolTurn('order_refund', refundArgs, 'a')], () => ({
    content: 'refund failed',
    isError: true,
    ledgerSealed: 'succeeded',
  }));
  assert.equal(sealedSuccessWithError.result.code, 'AGENT_TOOL_ERROR');
  assert.deepEqual(sealedSuccessWithError.result.uncertainActionIds, ['act-1']);

  const malformed = await evidence(
    governed(),
    [toolTurn('order_refund', refundArgs, 'a')],
    () => ({ content: 7 }) as unknown as AgentToolCallResult,
  );
  assert.equal(malformed.result.code, 'AGENT_TOOL_ERROR');
  assert.deepEqual(malformed.result.uncertainActionIds, ['act-1']);

  const hung = await evidence(
    governed({ timeoutMs: 1000 }),
    [toolTurn('order_refund', refundArgs, 'a')],
    (_call, dispatch) => {
      dispatch();
      return new Promise<AgentToolCallResult>(() => undefined);
    },
  );
  assert.equal(hung.result.code, 'AGENT_LOOP_TIMEOUT_EXCEEDED');
  assert.deepEqual(hung.invoked, ['order_refund']);
  assert.deepEqual(hung.result.completedActionIds, []);
  assert.deepEqual(hung.result.uncertainActionIds, ['act-1']);

  const secondFails = await evidence(
    governed(),
    [toolTurn('order_refund', refundArgs, 'a'), toolTurn('order_cancel', cancelArgs, 'b')],
    (call, dispatch) => {
      dispatch();
      if (call.name === 'order_cancel') throw new Error('connection reset');
      return { content: 'refunded' };
    },
  );
  assert.equal(secondFails.result.code, 'AGENT_TOOL_ERROR');
  assert.deepEqual(secondFails.invoked, ['order_refund', 'order_cancel']);
  assert.deepEqual(secondFails.result.completedActionIds, ['act-1']);
  assert.deepEqual(secondFails.result.uncertainActionIds, ['act-2']);

  const completedThenBounded = await evidence(
    governed({ maxTurns: 2 }),
    [toolTurn('order_refund', refundArgs, 'a'), toolTurn('order_lookup', {}, 'b')],
    () => ({ content: 'ok' }),
  );
  assert.equal(completedThenBounded.result.code, 'AGENT_LOOP_MAX_TURNS_EXCEEDED');
  assert.deepEqual(completedThenBounded.result.completedActionIds, ['act-1']);
  assert.deepEqual(completedThenBounded.result.uncertainActionIds, []);

  const leakingResult = await evidence(governed(), [toolTurn('order_refund', refundArgs, 'a')], () => ({
    content: `refunded with ${secretToken}`,
  }));
  assert.equal(leakingResult.result.code, 'AGENT_SECRET_LEAK_BLOCKED');
  assert.deepEqual(leakingResult.result.completedActionIds, ['act-1']);
  assert.deepEqual(leakingResult.result.uncertainActionIds, []);
  assert.equal(JSON.stringify(leakingResult.result).includes(secretToken), false);
});

test('a warranted mutation is uncertain only once its Connect write is about to be sent', async () => {
  const args = { orderId: 'ord-1', amount: 25 };
  type Fault = 'token' | 'token-hang' | 'descriptor-refresh' | 'warrant' | 'network-drop' | 'none';
  const runWith = async (fault: Fault) => {
    let armed = false;
    const writes: string[] = [];
    const sealed: string[] = [];
    const { provider } = scriptedProvider([toolTurn('order_refund', args, 'a'), finalTurn('refund issued')]);
    const executor = new ConnectMcpToolExecutor({
      baseUrl: 'https://connect.example',
      cacheTtlMs: fault === 'descriptor-refresh' ? 0 : undefined,
      tokenResolver: () => {
        if (armed && fault === 'token') throw new Error('profile token unavailable');
        if (armed && fault === 'token-hang') return new Promise<string>(() => undefined);
        return 'token';
      },
      warrantVerifier: async params =>
        fault === 'warrant' ? { ok: false, reason: 'revoked' } : { ok: true, actionId: params.warrant.actionId },
      completeAction: async params => {
        sealed.push(params.status);
      },
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { method: string };
        if (body.method === 'tools/list') {
          if (armed && fault === 'descriptor-refresh') throw new Error('descriptor refresh failed');
          armed = true;
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [writeDescriptor] } }));
        }
        writes.push(body.method);
        if (fault === 'network-drop') throw new Error('socket hang up');
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'refunded' }] } }),
        );
      },
    });
    const result = await runAgentLoop(
      {
        ...baseRequest,
        timeoutMs: 1000,
        mutationPolicy: 'warrant_required',
        resolvedWarrants: { order_refund: warrantFor('order_refund', args, writeDescriptor) },
      },
      { provider, toolExecutor: executor, shadowMode: false },
    );
    return { result, writes, sealed };
  };

  for (const [fault, code] of [
    ['token', 'AGENT_TOOL_ERROR'],
    ['token-hang', 'AGENT_LOOP_TIMEOUT_EXCEEDED'],
    ['descriptor-refresh', 'AGENT_TOOL_ERROR'],
    ['warrant', 'AGENT_WARRANT_MISMATCH'],
  ] as const) {
    const { result, writes, sealed } = await runWith(fault);
    assert.equal(result.ok, false, fault);
    if (result.ok) return;
    assert.equal(result.code, code, fault);
    assert.equal(result.toolCalls.at(-1)?.mutating, true, fault);
    assert.deepEqual(writes, [], fault);
    assert.deepEqual(result.completedActionIds, [], fault);
    assert.deepEqual(result.uncertainActionIds, [], fault);
    assert.deepEqual(sealed, [], fault);
    assert.equal(result.toolCalls.at(-1)?.ok, false, fault);
  }

  const dropped = await runWith('network-drop');
  assert.equal(dropped.result.ok, false);
  if (dropped.result.ok) return;
  assert.equal(dropped.result.code, 'AGENT_TOOL_ERROR');
  assert.deepEqual(dropped.writes, ['tools/call']);
  assert.deepEqual(dropped.result.completedActionIds, []);
  assert.deepEqual(dropped.result.uncertainActionIds, ['act-1']);
  assert.deepEqual(dropped.sealed, ['unknown']);

  const delivered = await runWith('none');
  assert.equal(delivered.result.ok, true);
  assert.deepEqual(delivered.writes, ['tools/call']);
  assert.deepEqual(delivered.sealed, ['succeeded']);
});

test('the pre-flight estimator budgets four prompt bytes per token', async () => {
  const tools = [{ name: 'order_lookup', parameters: { type: 'object', additionalProperties: true } }];
  const charging = (limit: number) => {
    const charged: number[] = [];
    const provider: AgentModelProvider = {
      system: 'test',
      async complete(request) {
        const inputTokens = Math.ceil(utf8Bytes(wirePrompt(request.messages, request.tools, request.outputSchema)) / 4);
        charged.push(inputTokens);
        assert.ok(inputTokens + (request.maxOutputTokens ?? 0) <= limit, `charged ${inputTokens} of ${limit}`);
        return { content: '{"answer":"done"}', usage: { inputTokens, outputTokens: 1 }, finishReason: 'stop' };
      },
    };
    return { provider, charged };
  };
  const dense = Array.from({ length: 160 }, (_, index) => ({ k: [index, { v: '{}' }] }));
  const prompts: [string, Partial<AgentLoopRequest>][] = [
    ['dense JSON', { input: dense }],
    ['ASCII punctuation', { instructions: '"\\{}[],:'.repeat(200) }],
    ['multi-byte text', { instructions: '\u65e5\u672c\u8a9e\ud83d\ude80'.repeat(300) }],
    ['output schema', { outputSchema: answerSchema, instructions: 'Reply with {"answer":"done"} only. '.repeat(60) }],
  ];
  for (const [label, changes] of prompts) {
    const request: AgentLoopRequest = { ...readOnlyRequest, ...changes };
    const messages = [
      { role: 'system', content: request.instructions },
      { role: 'user', content: canonicalizeJson(request.input) },
    ];
    const bytes = utf8Bytes(wirePrompt(messages, tools, request.outputSchema));
    const charged = Math.ceil(bytes / 4);
    const estimate = estimateTokens(messages, tools, request.outputSchema);
    assert.equal(estimate, charged + 2 * 16 + 16 + 64, label);
    assert.ok(estimate < bytes / 2, `${label}: ${estimate} tokens for ${bytes} bytes`);
    assert.ok(estimate > MIN_MAX_TOKENS, label);

    for (const maxTokens of [estimate - 1, estimate]) {
      const refused = await runAgentLoop(
        { ...request, maxTokens },
        { provider: failingProvider, toolExecutor: fakeExecutor([readDescriptor]).executor, shadowMode: false },
      );
      assert.equal(refused.ok, false, `${label} ${maxTokens}`);
      if (refused.ok) return;
      assert.equal(refused.code, 'AGENT_LOOP_TOKEN_BUDGET_EXCEEDED', label);
      assert.equal(refused.turnsUsed, 0, label);
      assert.equal(refused.totalTokens, 0, label);
    }

    for (const maxTokens of [estimate + 1, estimate + 100]) {
      const roomy = charging(maxTokens);
      const admitted = await runAgentLoop(
        { ...request, maxTokens },
        { provider: roomy.provider, toolExecutor: fakeExecutor([readDescriptor]).executor, shadowMode: false },
      );
      assert.equal(admitted.ok, true, `${label} ${maxTokens}`);
      assert.deepEqual(roomy.charged, [charged], label);
      assert.ok(admitted.totalTokens <= maxTokens, label);
    }
  }

  const sized = (bytes: number): AgentLoopRequest => {
    const empty = utf8Bytes(wirePrompt([{ role: 'system', content: '' }, { role: 'user', content: canonicalizeJson(readOnlyRequest.input) }], tools));
    return { ...readOnlyRequest, instructions: 'a'.repeat(bytes - empty) };
  };
  const promptBytes = (request: AgentLoopRequest): number =>
    utf8Bytes(wirePrompt([{ role: 'system', content: request.instructions }, { role: 'user', content: canonicalizeJson(request.input) }], tools));

  const modest = sized(1600);
  assert.equal(promptBytes(modest), 1600);
  const modestScript = scriptedProvider([finalTurn('done')]);
  const modestRun = await runAgentLoop(
    { ...modest, maxTokens: 1000 },
    { provider: modestScript.provider, toolExecutor: fakeExecutor([readDescriptor]).executor, shadowMode: false },
  );
  assert.equal(modestRun.ok, true);
  assert.equal(modestScript.requests.length, 1);
  assert.equal(modestScript.requests[0]?.maxOutputTokens, 1000 - (400 + 2 * 16 + 16 + 64));

  for (const bytes of [4001, 6000]) {
    const oversized = sized(bytes);
    assert.ok(promptBytes(oversized) > 1000 * 4);
    const refused = await runAgentLoop(
      { ...oversized, maxTokens: 1000 },
      { provider: failingProvider, toolExecutor: fakeExecutor([readDescriptor]).executor, shadowMode: false },
    );
    assert.equal(refused.ok, false, `${bytes} bytes`);
    if (refused.ok) return;
    assert.equal(refused.code, 'AGENT_LOOP_TOKEN_BUDGET_EXCEEDED', `${bytes} bytes`);
    assert.equal(refused.turnsUsed, 0);
    assert.equal(refused.totalTokens, 0);
  }

  const request: AgentLoopRequest = { ...readOnlyRequest, input: dense };
  const messages = [
    { role: 'system', content: request.instructions },
    { role: 'user', content: canonicalizeJson(dense) },
  ];
  const estimate = estimateTokens(messages, tools);
  const admitted = scriptedProvider([finalTurn('done')]);
  const roomy = await runAgentLoop(
    { ...request, maxTokens: estimate + 100 },
    { provider: admitted.provider, toolExecutor: fakeExecutor([readDescriptor]).executor, shadowMode: false },
  );
  assert.equal(roomy.ok, true);
  assert.equal(admitted.requests[0]?.maxOutputTokens, 100);
  assert.deepEqual(admitted.requests[0]?.messages.slice(0, 2), messages);
  assert.deepEqual(admitted.requests[0]?.tools, tools);

  const framed = scriptedProvider([finalTurn('done')]);
  await runAgentLoop(
    { ...readOnlyRequest, outputSchema: answerSchema, maxTokens: 4000 },
    { provider: framed.provider, toolExecutor: fakeExecutor([readDescriptor]).executor, shadowMode: false },
  );
  const first = framed.requests[0];
  assert.ok(first);
  const opening = first.messages.slice(0, 2);
  assert.equal(first.maxOutputTokens, 4000 - estimateTokens(opening, first.tools, answerSchema));
  assert.ok(estimateTokens(opening, first.tools, answerSchema) >= Math.ceil(utf8Bytes(opening) / 4) + 2 * 16 + 16 + 64);

  const args = { orderId: 'ord-1', amount: 25 };
  const punctuation = '"\\{}[],:'.repeat(200);
  const followUpRequest: AgentLoopRequest = {
    ...baseRequest,
    instructions: punctuation,
    mutationPolicy: 'warrant_required',
    maxToolOutputBytes: 256,
    resolvedWarrants: { order_refund: warrantFor('order_refund', args, writeDescriptor) },
  };
  const loopTools = [
    { name: 'order_lookup', parameters: { type: 'object', additionalProperties: true } },
    { name: 'order_refund', parameters: { type: 'object', additionalProperties: true } },
  ];
  const turnOne = [
    { role: 'system', content: punctuation },
    { role: 'user', content: canonicalizeJson(baseRequest.input) },
  ];
  const reserved = [
    ...turnOne,
    { role: 'assistant', toolCalls: [{ id: 'a', name: 'order_refund', arguments: args }] },
    { role: 'tool', toolCallId: 'a', name: 'order_refund', content: 'x'.repeat(254) },
  ];
  const followUpEstimate = estimateTokens(reserved, loopTools);
  assert.ok(followUpEstimate + 15 >= MIN_MAX_TOKENS);
  for (const [maxTokens, runs] of [
    [followUpEstimate + 15, false],
    [followUpEstimate + 16, true],
  ] as const) {
    const writeTools = fakeExecutor([writeDescriptor], () => ({ content: 'refunded' }));
    const script = scriptedProvider([toolTurn('order_refund', args, 'a'), finalTurn('refund issued')]);
    const result = await runAgentLoop(
      { ...followUpRequest, maxTokens },
      { provider: script.provider, toolExecutor: writeTools.executor, shadowMode: false },
    );
    assert.equal(result.ok, runs, `maxTokens ${maxTokens}`);
    assert.deepEqual(writeTools.invoked, runs ? ['order_refund'] : []);
    assert.ok(result.totalTokens <= maxTokens);
    if (!result.ok) assert.equal(result.code, 'AGENT_LOOP_TOKEN_BUDGET_EXCEEDED');
  }
});

test('large tool results stay inside the evidence budget and never overflow after a mutation', async () => {
  const large = 'x'.repeat(524_288);
  const largeDigest = `sha256:${sha256Hex(large)}`;
  const names = Array.from({ length: 14 }, (_, index) => `order_write_${index}`);
  const descriptors = names.map(name => ({ ...writeDescriptor, name }));
  const args = { orderId: 'ord-1' };
  const request = (count: number): AgentLoopRequest => ({
    ...baseRequest,
    allowedTools: names.slice(0, count),
    maxTurns: 25,
    maxTokens: 200_000,
    maxToolOutputBytes: 524_288,
    mutationPolicy: 'warrant_required',
    resolvedWarrants: Object.fromEntries(
      descriptors
        .slice(0, count)
        .map((descriptor, index) => [
          descriptor.name,
          { ...warrantFor(descriptor.name, args, descriptor), actionId: `act-${index}` },
        ]),
    ),
  });
  const ceiling = 1.6 * 1024 * 1024;

  const fewTools = fakeExecutor(descriptors, () => ({ content: large }));
  const few = await runAgentLoop(request(5), {
    provider: scriptedProvider([
      ...names.slice(0, 5).map((name, index) => toolTurn(name, args, `call-${index}`)),
      finalTurn('all written'),
    ]).provider,
    toolExecutor: fewTools.executor,
    shadowMode: false,
  });
  assert.equal(few.ok, true);
  if (!few.ok) return;
  assert.equal(fewTools.invoked.length, 5);
  assert.ok(utf8Bytes(few) < ceiling);
  const stored = few.transcript.filter(entry => entry.role === 'tool');
  assert.equal(stored.length, 5);
  for (const entry of stored) {
    assert.equal(entry.truncated, true);
    assert.equal(entry.contentSha256, largeDigest);
    assert.ok(utf8Bytes(entry.content) <= 131_072);
    assert.ok(entry.content?.endsWith(' [truncated]'));
  }
  assert.equal(few.transcriptSha256, `sha256:${canonicalDigest(AGENT_LOOP_TRANSCRIPT_DOMAIN, few.transcript)}`);

  const manyTools = fakeExecutor(descriptors, () => ({ content: large }));
  const manyScript = scriptedProvider(names.map((name, index) => toolTurn(name, args, `call-${index}`)));
  const many = await runAgentLoop(request(14), {
    provider: manyScript.provider,
    toolExecutor: manyTools.executor,
    shadowMode: false,
  });
  assert.equal(many.ok, false);
  if (many.ok) return;
  assert.equal(many.code, 'AGENT_TOOL_LIMIT_EXCEEDED');
  const executed = manyTools.invoked.length;
  assert.ok(executed >= 10 && executed < 14, `executed ${executed}`);
  assert.equal(manyScript.requests.length, executed + 1);
  assert.deepEqual(manyTools.invoked, names.slice(0, executed));
  assert.deepEqual(
    many.completedActionIds,
    names.slice(0, executed).map((_, index) => `act-${index}`),
  );
  assert.deepEqual(many.uncertainActionIds, []);
  assert.deepEqual(many.toolCalls.at(-1), {
    turn: executed + 1,
    tool: names[executed],
    mutating: true,
    ok: false,
    argsSha256: argsDigest(args),
    errorCode: 'AGENT_TOOL_LIMIT_EXCEEDED',
  });
  assert.equal(many.toolCalls.filter(call => call.ok).length, executed);
  assert.ok(utf8Bytes(many) < ceiling, `serialized ${utf8Bytes(many)}`);
  assert.ok(utf8Bytes(many.transcript) <= MAX_EVIDENCE_BYTES);

  const escaped = '\u0001'.repeat(524_288);
  const readTools = fakeExecutor([readDescriptor], () => ({ content: escaped }));
  const reads = await runAgentLoop(
    { ...readOnlyRequest, maxTokens: 200_000, maxToolOutputBytes: 524_288 },
    {
      provider: scriptedProvider([
        {
          toolCalls: Array.from({ length: 16 }, (_, index) => ({ id: `r-${index}`, name: 'order_lookup', arguments: {} })),
          usage,
          finishReason: 'tool_calls',
        },
      ]).provider,
      toolExecutor: readTools.executor,
      shadowMode: false,
    },
  );
  assert.equal(reads.ok, false);
  if (reads.ok) return;
  assert.equal(reads.code, 'AGENT_TOOL_LIMIT_EXCEEDED');
  assert.ok(readTools.invoked.length >= 10 && readTools.invoked.length < 16);
  assert.ok(utf8Bytes(reads) < ceiling, `serialized ${utf8Bytes(reads)}`);
});

test('the minimum advertised maxTokens executes a minimal read-only turn', async () => {
  assert.equal(MIN_MAX_TOKENS, 512);
  const minimal: AgentLoopRequest = {
    mode: 'agent_loop',
    orgId: 'org1',
    connectProfileSlug: 'profile',
    instructions: 'x',
    input: 1,
    allowedTools: ['t'],
    maxTurns: 1,
    maxTokens: MIN_MAX_TOKENS,
    timeoutMs: 5000,
    model: 'test-model',
  };
  const descriptor: ConnectMcpToolDescriptor = { ...readDescriptor, name: 't' };
  const tools = [{ name: 't', parameters: { type: 'object', additionalProperties: true } }];
  const opening = [
    { role: 'system', content: 'x' },
    { role: 'user', content: canonicalizeJson(1) },
  ];
  const promptEstimate = estimateTokens(opening, tools);
  assert.ok(promptEstimate < MIN_MAX_TOKENS, `the minimal prompt is estimated at ${promptEstimate} tokens`);

  const charged: number[] = [];
  const outputBudgets: (number | undefined)[] = [];
  const provider: AgentModelProvider = {
    system: 'test',
    async complete(request) {
      const inputTokens = Math.ceil(utf8Bytes(wirePrompt(request.messages, request.tools, request.outputSchema)) / 4);
      charged.push(inputTokens);
      outputBudgets.push(request.maxOutputTokens);
      return { content: 'done', usage: { inputTokens, outputTokens: 1 }, finishReason: 'stop' };
    },
  };
  const result = await runAgentLoop(minimal, {
    provider,
    toolExecutor: fakeExecutor([descriptor]).executor,
    shadowMode: false,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'done');
  assert.equal(result.turnsUsed, 1);
  assert.deepEqual(outputBudgets, [MIN_MAX_TOKENS - promptEstimate]);
  assert.ok(result.totalTokens <= MIN_MAX_TOKENS);
  assert.equal(result.totalTokens, (charged[0] ?? 0) + 1);

  for (const maxTokens of [MIN_MAX_TOKENS - 1, 256]) {
    const refused = await runAgentLoop(
      { ...minimal, maxTokens },
      { provider: failingProvider, toolExecutor: fakeExecutor([descriptor]).executor, shadowMode: false },
    );
    assert.equal(refused.ok, false, `maxTokens ${maxTokens}`);
    if (refused.ok) return;
    assert.equal(refused.code, 'AGENT_LOOP_INVALID_REQUEST', `maxTokens ${maxTokens}`);
  }
});

test('a declared business idempotency key reaches Connect unchanged across runs with distinct warrants', async () => {
  const args = { orderId: 'ord-1', amount: 25 };
  const sent: Array<{ header: string | null; meta: unknown; verifiedActionId: string }> = [];
  const runWith = async (idempotencyKey: string | undefined, actionId: string): Promise<AgentLoopResult> => {
    let verifiedActionId = '';
    const executor = new ConnectMcpToolExecutor({
      baseUrl: 'https://connect.example',
      tokenResolver: () => 'token',
      warrantVerifier: async params => {
        verifiedActionId = params.warrant.actionId;
        return { ok: true, actionId: params.warrant.actionId };
      },
      completeAction: async () => {},
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { method: string; params: { _meta?: { idempotencyKey?: string } } };
        if (body.method === 'tools/list') {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [writeDescriptor] } }));
        }
        sent.push({
          header: new Headers(init?.headers).get('idempotency-key'),
          meta: body.params._meta?.idempotencyKey,
          verifiedActionId,
        });
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'refunded' }] } }),
        );
      },
    });
    return runAgentLoop(
      {
        ...baseRequest,
        mutationPolicy: 'warrant_required',
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        resolvedWarrants: { order_refund: { ...warrantFor('order_refund', args, writeDescriptor), actionId } },
      },
      {
        provider: scriptedProvider([toolTurn('order_refund', args, 'a'), finalTurn('refund issued')]).provider,
        toolExecutor: executor,
        shadowMode: false,
      },
    );
  };

  for (const [idempotencyKey, actionId] of [
    ['evt_1', 'act-run-1'],
    ['evt_1', 'act-run-2'],
    ['evt_2', 'act-run-3'],
    [undefined, 'act-run-4'],
  ] as const) {
    const result = await runWith(idempotencyKey, actionId);
    assert.equal(result.ok, true, actionId);
  }

  assert.deepEqual(sent.map(call => call.verifiedActionId), ['act-run-1', 'act-run-2', 'act-run-3', 'act-run-4']);
  for (const call of sent) assert.equal(call.header, call.meta);
  const [first, second, third, undeclared] = sent.map(call => call.header);
  assert.equal(first, deriveAgentLoopIdempotencyKey('evt_1', 'order_refund', argsDigest(args)));
  assert.match(String(first), /^agent-loop:[0-9a-f]{64}$/);
  assert.equal(second, first);
  assert.notEqual(third, first);
  assert.equal(third, deriveAgentLoopIdempotencyKey('evt_2', 'order_refund', argsDigest(args)));
  assert.equal(undeclared, 'act-run-4');
  const digest = argsDigest(args);
  assert.notEqual(
    deriveAgentLoopIdempotencyKey('evt_1', 'order_refund', digest),
    deriveAgentLoopIdempotencyKey('evt_1', 'order_cancel', digest),
  );
  assert.notEqual(
    deriveAgentLoopIdempotencyKey('a', 'b:c', digest),
    deriveAgentLoopIdempotencyKey('a:b', 'c', digest),
  );
  const changed = argsDigest({ orderId: 'ord-1', amount: 26 });
  assert.notEqual(changed, digest);
  assert.notEqual(
    deriveAgentLoopIdempotencyKey('evt_1', 'order_refund', digest),
    deriveAgentLoopIdempotencyKey('evt_1', 'order_refund', changed),
  );
  assert.equal(
    deriveAgentLoopIdempotencyKey('evt_1', 'order_refund', changed),
    deriveAgentLoopIdempotencyKey('evt_1', 'order_refund', changed),
  );

  for (const idempotencyKey of ['', '   ', 7, null]) {
    const tools = fakeExecutor([writeDescriptor], () => ({ content: 'refunded' }));
    const refused = await runAgentLoop(
      {
        ...baseRequest,
        mutationPolicy: 'warrant_required',
        idempotencyKey,
        resolvedWarrants: { order_refund: warrantFor('order_refund', args, writeDescriptor) },
      } as unknown as AgentLoopRequest,
      { provider: failingProvider, toolExecutor: tools.executor, shadowMode: false },
    );
    assert.equal(refused.ok, false);
    if (refused.ok) return;
    assert.equal(refused.code, 'AGENT_LOOP_INVALID_REQUEST');
    assert.deepEqual(tools.invoked, []);
  }
});

test('an executor that cannot report pre-dispatch leaves its warranted write uncertain', async () => {
  const args = { orderId: 'ord-1', amount: 25 };
  const governed: AgentLoopRequest = {
    ...baseRequest,
    mutationPolicy: 'warrant_required',
    resolvedWarrants: { order_refund: warrantFor('order_refund', args, writeDescriptor) },
  };
  const failingExecutor = (tracksPreDispatch: boolean) => {
    const sent: string[] = [];
    const base: AgentToolExecutor = {
      async listTools() {
        return [readDescriptor, writeDescriptor];
      },
      async callTool(_context: AgentToolContext, call: AgentToolCall): Promise<AgentToolCallResult> {
        sent.push(call.name);
        throw new Error('socket hang up');
      },
    };
    return { executor: tracksPreDispatch ? { ...base, tracksPreDispatch: true } : base, sent };
  };
  const run = async (executor: AgentToolExecutor): Promise<AgentLoopResult> =>
    await runAgentLoop(governed, {
      provider: scriptedProvider([toolTurn('order_refund', args, 'a')]).provider,
      toolExecutor: executor,
      shadowMode: false,
    });

  const legacy = failingExecutor(false);
  assert.equal(legacy.executor.tracksPreDispatch, undefined);
  const unreported = await run(legacy.executor);
  assert.equal(unreported.ok, false);
  if (unreported.ok) return;
  assert.equal(unreported.code, 'AGENT_TOOL_ERROR');
  assert.deepEqual(legacy.sent, ['order_refund']);
  assert.deepEqual(unreported.uncertainActionIds, ['act-1']);
  assert.deepEqual(unreported.completedActionIds, []);

  const tracking = failingExecutor(true);
  assert.equal(tracking.executor.tracksPreDispatch, true);
  const reported = await run(tracking.executor);
  assert.equal(reported.ok, false);
  if (reported.ok) return;
  assert.equal(reported.code, 'AGENT_TOOL_ERROR');
  assert.deepEqual(tracking.sent, ['order_refund']);
  assert.deepEqual(reported.uncertainActionIds, []);
  assert.deepEqual(reported.completedActionIds, []);

  const connect = new ConnectMcpToolExecutor({ baseUrl: 'https://connect.example', tokenResolver: () => 'token' });
  assert.equal(connect.tracksPreDispatch, true);
});

const refundArgs = { orderId: 'ord-1', amount: 25 };

const governedRefund = (changes: Partial<AgentLoopRequest> = {}): AgentLoopRequest => ({
  ...baseRequest,
  mutationPolicy: 'warrant_required',
  resolvedWarrants: { order_refund: warrantFor('order_refund', refundArgs, writeDescriptor) },
  ...changes,
});

function connectFixture(options: {
  callResult: unknown;
  onVerify?: () => void;
  tools?: readonly ConnectMcpToolDescriptor[];
}) {
  const sealed: string[] = [];
  const writes: string[] = [];
  const executor = new ConnectMcpToolExecutor({
    baseUrl: 'https://connect.example',
    tokenResolver: () => 'token',
    warrantVerifier: async params => {
      options.onVerify?.();
      return { ok: true, actionId: params.warrant.actionId };
    },
    completeAction: async params => {
      sealed.push(params.status);
    },
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string };
      if (body.method === 'tools/list') {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: options.tools ?? [writeDescriptor] } }),
        );
      }
      writes.push(body.method);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: options.callResult }));
    },
  });
  return { executor, sealed, writes };
}

test('a Connect write confirmed as succeeded stays completed when its payload fails the result-secret policy', async () => {
  const fixture = connectFixture({
    callResult: { content: [{ type: 'text', text: `refunded with ${secretToken}` }] },
  });
  const result = await runAgentLoop(governedRefund(), {
    provider: scriptedProvider([toolTurn('order_refund', refundArgs, 'a'), finalTurn('refund issued')]).provider,
    toolExecutor: fixture.executor,
    shadowMode: false,
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'AGENT_SECRET_LEAK_BLOCKED');
  assert.deepEqual(fixture.writes, ['tools/call']);
  assert.deepEqual(fixture.sealed, ['succeeded']);
  assert.deepEqual(result.completedActionIds, ['act-1']);
  assert.deepEqual(result.uncertainActionIds, []);
  assert.equal(JSON.stringify(result).includes(secretToken), false);
});

test('a malformed Connect tool result never seals the ledger action as succeeded', async () => {
  const runWith = async (callResult: unknown) => {
    const fixture = connectFixture({ callResult });
    const result = await runAgentLoop(governedRefund(), {
      provider: scriptedProvider([toolTurn('order_refund', refundArgs, 'a'), finalTurn('refund issued')]).provider,
      toolExecutor: fixture.executor,
      shadowMode: false,
    });
    return { result, sealed: fixture.sealed, writes: fixture.writes };
  };

  for (const callResult of [
    { content: 7, isError: 'true' },
    { content: [{ type: 'text', text: 'refunded' }], isError: 'false' },
    { content: 'refunded' },
    { content: [{ text: 'refunded' }] },
    { content: [{ type: '  ', text: 'refunded' }] },
    { content: [['text']] },
    { structuredContent: [] },
    { structuredContent: null },
    { structuredContent: 'refunded' },
    { isError: false },
    {},
  ]) {
    const label = JSON.stringify(callResult);
    const { result, sealed, writes } = await runWith(callResult);
    assert.equal(result.ok, false, label);
    if (result.ok) return;
    assert.equal(result.code, 'AGENT_TOOL_ERROR', label);
    assert.deepEqual(writes, ['tools/call'], label);
    assert.deepEqual(sealed, ['unknown'], label);
    assert.deepEqual(result.completedActionIds, [], label);
    assert.deepEqual(result.uncertainActionIds, ['act-1'], label);
    assert.equal(result.toolCalls.at(-1)?.ok, false, label);
  }

  const reportedError = await runWith({ content: [{ type: 'text', text: 'refund declined' }], isError: true });
  assert.equal(reportedError.result.ok, false);
  if (reportedError.result.ok) return;
  assert.equal(reportedError.result.code, 'AGENT_TOOL_ERROR');
  assert.deepEqual(reportedError.sealed, ['failed']);
  assert.deepEqual(reportedError.result.completedActionIds, []);
  assert.deepEqual(reportedError.result.uncertainActionIds, []);

  const accepted = await runWith({ content: [{ type: 'text', text: 'refunded' }], isError: false });
  assert.equal(accepted.result.ok, true);
  assert.deepEqual(accepted.sealed, ['succeeded']);

  const structuredOnly = await runWith({ structuredContent: { refunded: true } });
  assert.equal(structuredOnly.result.ok, true);
  assert.deepEqual(structuredOnly.sealed, ['succeeded']);
});

test('a deadline that expires while the warrant is verified blocks the Connect write before it is sent', async () => {
  let clock = 1_000_000;
  const fixture = connectFixture({
    callResult: { content: [{ type: 'text', text: 'refunded' }] },
    onVerify: () => {
      clock += 6000;
    },
  });
  const result = await runAgentLoop(governedRefund({ timeoutMs: 5000 }), {
    provider: scriptedProvider([toolTurn('order_refund', refundArgs, 'a'), finalTurn('refund issued')]).provider,
    toolExecutor: fixture.executor,
    shadowMode: false,
    now: () => clock,
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, 'AGENT_LOOP_TIMEOUT_EXCEEDED');
  assert.deepEqual(fixture.writes, []);
  assert.deepEqual(result.completedActionIds, []);
  assert.deepEqual(result.uncertainActionIds, []);
  assert.deepEqual(fixture.sealed, []);
  assert.equal(result.toolCalls.at(-1)?.errorCode, 'AGENT_LOOP_TIMEOUT_EXCEEDED');
});

test('tool arguments outside the kernel canonical number range are rejected before any tool runs', async () => {
  for (const args of [
    { orderId: 9007199254740993 },
    { orderId: 1e25 },
    { orderId: -1e25 },
    { page: { size: 9007199254740992 } },
    { ids: [1, 1e25] },
    { amount: -0 },
  ]) {
    const label = JSON.stringify(args);
    const tools = fakeExecutor([readDescriptor, writeDescriptor]);
    const result = await runAgentLoop(governedRefund(), {
      provider: scriptedProvider([
        toolTurn('order_lookup', args, 'a'),
        toolTurn('order_refund', refundArgs, 'b'),
      ]).provider,
      toolExecutor: tools.executor,
      shadowMode: false,
    });
    assert.equal(result.ok, false, label);
    if (result.ok) return;
    assert.equal(result.code, 'AGENT_MODEL_ERROR', label);
    assert.deepEqual(tools.invoked, [], label);
    assert.deepEqual(result.toolCalls, [], label);
    assert.deepEqual(result.completedActionIds, [], label);
    assert.deepEqual(result.uncertainActionIds, [], label);
  }

  const bounded = fakeExecutor([readDescriptor]);
  const admitted = await runAgentLoop(readOnlyRequest, {
    provider: scriptedProvider([
      toolTurn('order_lookup', { orderId: Number.MAX_SAFE_INTEGER, ratio: 0.5 }, 'a'),
      finalTurn('done'),
    ]).provider,
    toolExecutor: bounded.executor,
    shadowMode: false,
  });
  assert.equal(admitted.ok, true);
  assert.deepEqual(bounded.invoked, ['order_lookup']);
});

test('a finish reason that contradicts the returned tool calls executes nothing', async () => {
  const cases: Record<string, ModelTurnResponse> = {
    'stop with tool calls': {
      content: 'refunding',
      toolCalls: [{ id: 'a', name: 'order_refund', arguments: refundArgs }],
      usage,
      finishReason: 'stop',
    },
    'tool calls with an empty list': { content: 'refunding', toolCalls: [], usage, finishReason: 'tool_calls' },
    'tool calls without a list': { content: 'refunding', usage, finishReason: 'tool_calls' },
  };

  for (const [label, response] of Object.entries(cases)) {
    const tools = fakeExecutor([readDescriptor, writeDescriptor]);
    const result = await runAgentLoop(governedRefund(), {
      provider: scriptedProvider([response]).provider,
      toolExecutor: tools.executor,
      shadowMode: false,
    });
    assert.equal(result.ok, false, label);
    if (result.ok) return;
    assert.equal(result.code, 'AGENT_MODEL_ERROR', label);
    assert.deepEqual(tools.invoked, [], label);
    assert.deepEqual(result.toolCalls, [], label);
    assert.deepEqual(result.completedActionIds, [], label);
    assert.deepEqual(result.uncertainActionIds, [], label);
  }
});

test('V31-P2-04: runAgentLoop rejects invalid outputSchema before tool discovery or model invocation', async () => {
  const invalidSchemas: Array<readonly [string, unknown]> = [
    ['empty object', {}],
    ['unconstrained object', { type: 'object' }],
    ['non-object string', { type: 'string' }],
  ];
  for (const [label, schema] of invalidSchemas) {
    let providerCalls = 0;
    let listToolsCalls = 0;
    const provider: AgentModelProvider = {
      system: 'test',
      defaultModel: 'gpt-4o-mini',
      async complete() {
        providerCalls += 1;
        return finalTurn('{"summary":"should-not-run"}');
      },
    };
    const toolExecutor = {
      async listTools() {
        listToolsCalls += 1;
        return [readDescriptor];
      },
      async callTool() {
        throw new Error('unexpected callTool');
      },
    };
    const result = await runAgentLoop(
      { ...readOnlyRequest, outputSchema: schema as never },
      { provider, toolExecutor, shadowMode: false },
    );
    assert.equal(result.ok, false, label);
    if (!result.ok) {
      assert.equal(result.code, 'AGENT_OUTPUT_SCHEMA_INVALID', label);
    }
    assert.equal(providerCalls, 0, `[${label}] must make 0 provider calls`);
    assert.equal(listToolsCalls, 0, `[${label}] must make 0 listTools calls`);
  }

  // Positive control 1: omitted outputSchema executes 1 provider call
  let omittedCalls = 0;
  const omittedRes = await runAgentLoop(readOnlyRequest, {
    provider: {
      system: 'test',
      defaultModel: 'gpt-4o-mini',
      async complete() {
        omittedCalls += 1;
        return finalTurn('done');
      },
    },
    toolExecutor: fakeExecutor([readDescriptor]).executor,
    shadowMode: false,
  });
  assert.equal(omittedRes.ok, true);
  assert.equal(omittedCalls, 1);

  // Positive control 2: constrained object outputSchema executes 1 provider call
  let constrainedCalls = 0;
  const constrainedRes = await runAgentLoop(
    {
      ...readOnlyRequest,
      outputSchema: {
        type: 'object',
        properties: { summary: { type: 'string' } },
        additionalProperties: false,
      },
    },
    {
      provider: {
        system: 'test',
        defaultModel: 'gpt-4o-mini',
        async complete() {
          constrainedCalls += 1;
          return finalTurn('{"summary":"ok"}');
        },
      },
      toolExecutor: fakeExecutor([readDescriptor]).executor,
      shadowMode: false,
    },
  );
  assert.equal(constrainedRes.ok, true);
  assert.equal(constrainedCalls, 1);
});
