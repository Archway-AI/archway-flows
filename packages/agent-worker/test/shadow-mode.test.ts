import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { computeToolDigest } from '@archwayai/flows-extensions';
import {
  ConnectMcpToolExecutor,
  runBoundedAgent,
  type AgentRunRequest,
  type ConnectMcpToolDescriptor,
} from '../dist/index.js';

const schema = {
  type: 'object',
  required: ['answer'],
  properties: { answer: { type: 'string' } },
  additionalProperties: false,
};

const baseRequest: AgentRunRequest = {
  orgId: 'org1',
  connectProfileSlug: 'profile',
  instructions: 'Handle support request',
  input: { orderId: 'ord-1' },
  allowedTools: ['order_refund', 'order_lookup'],
  maxSteps: 3,
  timeoutMs: 2000,
  outputSchema: schema,
  model: 'test-model',
  workflowId: 'wf-shadow-1',
  nodeId: 'agent-node',
};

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

async function startConnectFixture(tools: ConnectMcpToolDescriptor[]) {
  const methods: string[] = [];
  const calledTools: string[] = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += String(chunk);
    const parsed = JSON.parse(body);
    methods.push(parsed.method);
    if (parsed.method === 'tools/call') calledTools.push(parsed.params?.name ?? '');
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: parsed.id,
        result:
          parsed.method === 'tools/list'
            ? { tools }
            : { content: [{ type: 'text', text: JSON.stringify({ found: true }) }] },
      }),
    );
  });
  const baseUrl = await listen(server);
  const executor = new ConnectMcpToolExecutor({
    baseUrl,
    tokenResolver: () => 'mock-token',
    allowInsecureLocalhostForTests: true,
    warrantVerifier: async () => ({ ok: true, actionId: 'act_shadow_1' }),
    completeAction: async () => {},
  });
  return { server, executor, methods, calledTools };
}

test('ARCHWAY_FLOWS_SHADOW_MODE=1 forces allowGovernedWrites=false and refuses live governed writes while allowing read-only tools', async () => {
  const prev = process.env.ARCHWAY_FLOWS_SHADOW_MODE;
  process.env.ARCHWAY_FLOWS_SHADOW_MODE = '1';
  const fixture = await startConnectFixture([readDescriptor, writeDescriptor]);
  try {
    const pin = computeToolDigest(writeDescriptor);
    const warrant = {
      actionId: 'act_shadow_1',
      warrantToken: 'war_v1.shadow',
      orgId: 'org1',
      tool: 'order_refund',
      expiresAt: Date.now() + 60_000,
    };

    // 1. Governed write request is refused and NEVER reaches Connect tools/call!
    const denied = await runBoundedAgent(
      {
        ...baseRequest,
        allowGovernedWrites: true,
        warrant,
        schemaHashes: { order_refund: pin },
      },
      {
        provider: {
          async complete() {
            return {
              toolCalls: [{ id: 'c1', name: 'order_refund', arguments: {} }],
              usage: { inputTokens: 2, outputTokens: 1 },
              finishReason: 'tool_calls' as const,
            };
          },
        },
        toolExecutor: fixture.executor,
      },
    );
    assert.equal(denied.ok, false);
    if (!denied.ok) {
      assert.equal(denied.code, 'AGENT_TOOL_NOT_READ_ONLY');
    }
    assert.deepEqual(fixture.calledTools, [], 'mutating tool must never be invoked in shadow mode');

    // 2. Preloading tool schemas under shadow mode strips mutating tools even if allowGovernedWrites=true.
    let seenTools: string[] = [];
    const preloaded = await runBoundedAgent(
      {
        ...baseRequest,
        allowGovernedWrites: true,
        preloadToolSchemas: true,
        warrant,
        schemaHashes: { order_refund: pin },
      },
      {
        provider: {
          async complete(req) {
            seenTools = req.tools.map(t => t.name);
            return {
              content: '{"answer":"read-only"}',
              usage: { inputTokens: 2, outputTokens: 1 },
              finishReason: 'stop' as const,
            };
          },
        },
        toolExecutor: fixture.executor,
      },
    );
    assert.equal(preloaded.ok, true);
    assert.deepEqual(seenTools, ['order_lookup'], 'write tools must be excluded from preloaded schemas in shadow mode');

    // 3. Read-only tools still execute normally under ARCHWAY_FLOWS_SHADOW_MODE=1.
    let turn = 0;
    const readRun = await runBoundedAgent(baseRequest, {
      provider: {
        async complete() {
          if (turn++ === 0) {
            return {
              toolCalls: [{ id: 'c2', name: 'order_lookup', arguments: {} }],
              usage: { inputTokens: 2, outputTokens: 1 },
              finishReason: 'tool_calls' as const,
            };
          }
          return {
            content: '{"answer":"found"}',
            usage: { inputTokens: 2, outputTokens: 1 },
            finishReason: 'stop' as const,
          };
        },
      },
      toolExecutor: fixture.executor,
    });
    assert.equal(readRun.ok, true);
    assert.deepEqual(fixture.calledTools, ['order_lookup']);
  } finally {
    if (prev === undefined) delete process.env.ARCHWAY_FLOWS_SHADOW_MODE;
    else process.env.ARCHWAY_FLOWS_SHADOW_MODE = prev;
    await close(fixture.server);
  }
});
