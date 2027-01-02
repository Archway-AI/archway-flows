import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { computeToolDigest } from '@archwayai/flows-extensions';
import {
  AGENT_TASK_QUEUE,
  loadAgentWorkerConfigFromEnv,
  signInternalRequest,
  startAgentWorkerServer,
} from '../dist/index.js';

async function startStubServer(
  handler: (req: { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }) => { status?: number; body: unknown },
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    const result = handler({
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      headers: req.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    });
    res.writeHead(result.status ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result.body));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  };
}

test('loadAgentWorkerConfigFromEnv validates required env vars cleanly', () => {
  assert.throws(() => loadAgentWorkerConfigFromEnv({}), /ARCHWAY_FLOWS_INTERNAL_SECRET/);
  assert.throws(
    () => loadAgentWorkerConfigFromEnv({ ARCHWAY_FLOWS_INTERNAL_SECRET: 'sec' }),
    /ARCHWAY_AGENT_LLM_BASE_URL/,
  );
  assert.throws(
    () => loadAgentWorkerConfigFromEnv({
      ARCHWAY_FLOWS_INTERNAL_SECRET: 'sec',
      ARCHWAY_AGENT_LLM_BASE_URL: 'https://api.openai.com/v1',
      ARCHWAY_CONNECT_URL: 'https://connect.example.com/api/mcp',
    }),
    /ARCHWAY_CONNECT_TOKEN/,
  );
  const cfg = loadAgentWorkerConfigFromEnv({
    ARCHWAY_FLOWS_INTERNAL_SECRET: 'sec-123',
    ARCHWAY_AGENT_LLM_BASE_URL: 'https://api.openai.com/v1',
    ARCHWAY_AGENT_LLM_MODEL: 'gpt-4o-mini',
    PORT: '4200',
  });
  assert.equal(cfg.port, 4200);
  assert.equal(cfg.host, '0.0.0.0');
  assert.equal(cfg.llmModel, 'gpt-4o-mini');
  assert.equal(cfg.allowLoopbackHttp, false);
  assert.equal(cfg.standaloneApprovals, true);
  assert.equal(cfg.actionLedgerUrl, undefined);
  assert.equal(cfg.actionLedgerApiKey, undefined);

  // Fail closed when only one of ACTION_LEDGER_URL / ACTION_LEDGER_API_KEY is set
  assert.throws(
    () => loadAgentWorkerConfigFromEnv({
      ARCHWAY_FLOWS_INTERNAL_SECRET: 'sec',
      ARCHWAY_AGENT_LLM_BASE_URL: 'https://api.openai.com/v1',
      ACTION_LEDGER_URL: 'https://ledger.example.com',
    }),
    /ACTION_LEDGER_URL and ACTION_LEDGER_API_KEY/,
  );
  assert.throws(
    () => loadAgentWorkerConfigFromEnv({
      ARCHWAY_FLOWS_INTERNAL_SECRET: 'sec',
      ARCHWAY_AGENT_LLM_BASE_URL: 'https://api.openai.com/v1',
      ACTION_LEDGER_API_KEY: 'ledger-key',
    }),
    /ACTION_LEDGER_URL and ACTION_LEDGER_API_KEY/,
  );
  assert.throws(
    () => loadAgentWorkerConfigFromEnv({
      ARCHWAY_FLOWS_INTERNAL_SECRET: 'sec',
      ARCHWAY_AGENT_LLM_BASE_URL: 'https://api.openai.com/v1',
      ARCHWAY_FLOWS_STANDALONE_APPROVALS: 'maybe',
    }),
    /ARCHWAY_FLOWS_STANDALONE_APPROVALS/,
  );

  // Explicit disabled standalone mode
  const disabled = loadAgentWorkerConfigFromEnv({
    ARCHWAY_FLOWS_INTERNAL_SECRET: 'sec-123',
    ARCHWAY_AGENT_LLM_BASE_URL: 'https://api.openai.com/v1',
    ARCHWAY_FLOWS_STANDALONE_APPROVALS: '0',
  });
  assert.equal(disabled.standaloneApprovals, false);

  // Action Ledger takes precedence over ARCHWAY_FLOWS_STANDALONE_APPROVALS=1
  const ledgerCfg = loadAgentWorkerConfigFromEnv({
    ARCHWAY_FLOWS_INTERNAL_SECRET: 'sec-123',
    ARCHWAY_AGENT_LLM_BASE_URL: 'https://api.openai.com/v1',
    ACTION_LEDGER_URL: 'https://ledger.example.com',
    ACTION_LEDGER_API_KEY: 'ledger-key-123',
    ARCHWAY_FLOWS_STANDALONE_APPROVALS: '1',
  });
  assert.equal(ledgerCfg.actionLedgerUrl, 'https://ledger.example.com');
  assert.equal(ledgerCfg.actionLedgerApiKey, 'ledger-key-123');
  assert.equal(ledgerCfg.standaloneApprovals, false);
});

test('startAgentWorkerServer serves /healthz and runs a signed bounded agent activity against OpenAI-compatible LLM + MCP Connect server', async (t) => {
  const orderTool = {
    name: 'shopify_get_order',
    description: 'Fetch a single Shopify order by ID.',
    inputSchema: {
      type: 'object',
      properties: { order_id: { type: 'string', minLength: 1, maxLength: 64 } },
      required: ['order_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  };
  const orderHash = computeToolDigest(orderTool);

  const mcpStub = await startStubServer(req => {
    assert.equal(req.url, '/api/mcp');
    assert.equal(req.headers.authorization, 'Bearer mcp-secret-tok');
    const rpc = JSON.parse(req.body) as { id: number; method: string; params?: Record<string, unknown> };
    if (rpc.method === 'tools/list') {
      return { body: { jsonrpc: '2.0', id: rpc.id, result: { tools: [orderTool] } } };
    }
    if (rpc.method === 'tools/call') {
      return {
        body: {
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ order_id: '5001', total_cents: 65000 }) }],
            structuredContent: { order_id: '5001', total_cents: 65000 },
            isError: false,
          },
        },
      };
    }
    return { status: 400, body: { error: 'unexpected' } };
  });
  t.after(() => mcpStub.close());

  let llmCalls = 0;
  const llmStub = await startStubServer(req => {
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer llm-key-123');
    llmCalls += 1;
    if (llmCalls === 1) {
      return {
        body: {
          model: 'gpt-4o-mini',
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'shopify_get_order', arguments: '{"order_id":"5001"}' } }],
            },
          }],
          usage: { prompt_tokens: 50, completion_tokens: 20 },
        },
      };
    }
    return {
      body: {
        model: 'gpt-4o-mini',
        choices: [{
          finish_reason: 'stop',
          message: { role: 'assistant', content: JSON.stringify({ vip: true, orderId: '5001' }) },
        }],
        usage: { prompt_tokens: 80, completion_tokens: 15 },
      },
    };
  });
  t.after(() => llmStub.close());

  const internalSecret = 'agent-worker-internal-secret-0123456789';
  const cfg = loadAgentWorkerConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    ARCHWAY_FLOWS_INTERNAL_SECRET: internalSecret,
    ARCHWAY_AGENT_LLM_BASE_URL: llmStub.url,
    ARCHWAY_AGENT_LLM_API_KEY: 'llm-key-123',
    ARCHWAY_AGENT_LLM_MODEL: 'gpt-4o-mini',
    ARCHWAY_CONNECT_URL: `${mcpStub.url}/api/mcp`,
    ARCHWAY_CONNECT_TOKEN: 'mcp-secret-tok',
    ARCHWAY_AGENT_ALLOW_LOOPBACK_HTTP: '1',
  });
  const started = await startAgentWorkerServer(cfg);
  t.after(() => started.close());

  const health = await fetch(`${started.url}/healthz`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), {
    ok: true,
    service: 'archway-flows-agent-worker',
    taskQueue: AGENT_TASK_QUEUE,
  });

  const body = JSON.stringify({
    orgId: 'org_demo',
    connectProfileSlug: 'store-primary',
    instructions: 'Check order 5001 and decide if VIP.',
    input: { order_id: '5001' },
    allowedTools: ['shopify_get_order'],
    schemaHashes: { shopify_get_order: orderHash },
    maxSteps: 4,
    timeoutMs: 10_000,
    outputSchema: {
      type: 'object',
      properties: { vip: { type: 'boolean' }, orderId: { type: 'string' } },
      required: ['vip', 'orderId'],
      additionalProperties: false,
    },
  });
  const nowSec = Math.floor(Date.now() / 1000);
  const sig = signInternalRequest('POST', '/activities/agent.run', body, internalSecret, nowSec);
  const runRes = await fetch(`${started.url}/activities/agent.run`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-archway-org-id': 'org_demo',
      'x-archway-internal-signature': sig,
      'x-archway-request-id': 'req_agent_main_1',
    },
    body,
  });
  assert.equal(runRes.status, 200);
  const result = (await runRes.json()) as { ok: boolean; output: Record<string, unknown> };
  assert.equal(result.ok, true);
  assert.deepEqual(result.output, { vip: true, orderId: '5001' });
  assert.equal(llmCalls, 2);
});
