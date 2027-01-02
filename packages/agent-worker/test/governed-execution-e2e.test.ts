import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { canonicalizeJson, evaluateKernelExpr, sha256Hex } from '@archwayai/flows-config';
import { computeToolDigest, TOP25_CONNECTOR_PACK } from '@archwayai/flows-extensions';
import {
  createActionLedgerGovernance,
  createStandaloneGovernance,
  deriveStandaloneApprovalSecret,
  loadAgentWorkerConfigFromEnv,
  signInternalRequest,
  signStandaloneWarrant,
  signWarrantToken,
  STANDALONE_WARRANT_AGENT_ID,
  startAgentWorkerServer,
  verifyWarrantToken,
  type WarrantClaims,
} from '../dist/index.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const GUIDE_PATH = path.resolve(THIS_DIR, '../../../docs/AGENT-FIRST-GUIDE.md');
const VECTORS_PATH = path.resolve(THIS_DIR, '../../../tests/conformance/action-ledger-vectors.json');

interface StubRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface StubResponse {
  status?: number;
  body: unknown;
}

async function startStubServer(
  handler: (req: StubRequest) => StubResponse | Promise<StubResponse>,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    const result = await handler({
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

interface ParsedDocWorkflow {
  slug: string;
  tenant: { connectProfileSlug: string };
  nodes: Array<Record<string, unknown>>;
}

function loadDocumentedWorkflows(): { agentFlow: ParsedDocWorkflow; agentLoopFlow: ParsedDocWorkflow } {
  const markdown = readFileSync(GUIDE_PATH, 'utf8');
  const fenceRe = /^```json[ \t]*\n([\s\S]*?)^```[ \t]*$/gm;
  let agentFlow: ParsedDocWorkflow | undefined;
  let agentLoopFlow: ParsedDocWorkflow | undefined;
  for (const match of markdown.matchAll(fenceRe)) {
    const parsed = JSON.parse(match[1] ?? '{}') as Record<string, unknown>;
    if (!Array.isArray(parsed.nodes)) continue;
    if (parsed.nodes.some(n => typeof n === 'object' && n !== null && (n as { type?: unknown }).type === 'agent')) {
      agentFlow = parsed as unknown as ParsedDocWorkflow;
    }
    if (parsed.nodes.some(n => typeof n === 'object' && n !== null && (n as { type?: unknown }).type === 'agent_loop')) {
      agentLoopFlow = parsed as unknown as ParsedDocWorkflow;
    }
  }
  assert.ok(agentFlow, 'Expected agent workflow example in docs/AGENT-FIRST-GUIDE.md');
  assert.ok(agentLoopFlow, 'Expected agent_loop workflow example in docs/AGENT-FIRST-GUIDE.md');
  return { agentFlow, agentLoopFlow };
}

function getRealShopifyDescriptors() {
  const shopifyPack = TOP25_CONNECTOR_PACK.find(p => p.slug === 'shopify');
  assert.ok(shopifyPack, 'Expected shopify connector pack');
  const getOrder = shopifyPack.tools.find(t => t.name === 'shopify_get_order');
  const capturePayment = shopifyPack.tools.find(t => t.name === 'shopify_capture_payment');
  assert.ok(getOrder && capturePayment, 'Expected shopify_get_order and shopify_capture_payment');
  const toMcpDescriptor = (tool: typeof getOrder) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    annotations: tool.annotations,
  });
  return {
    getOrder: toMcpDescriptor(getOrder),
    capturePayment: toMcpDescriptor(capturePayment),
    getOrderHash: computeToolDigest(getOrder),
    capturePaymentHash: computeToolDigest(capturePayment),
  };
}

function evalInputObject(template: Record<string, unknown>, context: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(template)) {
    if (val && typeof val === 'object' && !Array.isArray(val) && '$expr' in val && typeof (val as { $expr: unknown }).$expr === 'string') {
      out[key] = evaluateKernelExpr((val as { $expr: string }).$expr, context);
    } else {
      out[key] = val;
    }
  }
  return out;
}

async function postSignedActivity(
  baseUrl: string,
  internalSecret: string,
  requestId: string,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const rawBody = JSON.stringify(payload);
  const nowSec = Math.floor(Date.now() / 1000);
  const sig = signInternalRequest('POST', '/activities/agent.run', rawBody, internalSecret, nowSec);
  const res = await fetch(`${baseUrl}/activities/agent.run`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-archway-org-id': String(payload.orgId),
      'x-archway-internal-signature': sig,
      'x-archway-request-id': requestId,
    },
    body: rawBody,
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test('warrant signing and verification match Rust Action Ledger conformance vectors bit-for-bit', () => {
  const vectors = JSON.parse(readFileSync(VECTORS_PATH, 'utf8')) as {
    warrants: {
      secret: string;
      valid: { claims: WarrantClaims; expectedToken: string; verifyNow: string };
      invalidCases: Array<{
        name: string;
        token: string;
        now: string;
        expectedOrgId?: string;
        expectedAgentId?: string;
        expectedPayloadSha256?: string;
        expectedReason: string;
      }>;
    };
  };

  const { secret, valid, invalidCases } = vectors.warrants;
  const signed = signWarrantToken(valid.claims, secret);
  assert.equal(signed, valid.expectedToken);

  const okResult = verifyWarrantToken(valid.expectedToken, secret, {
    nowMs: Date.parse(valid.verifyNow),
    expectedOrgId: valid.claims.orgId,
    expectedActionId: valid.claims.actionId,
    expectedAgentId: valid.claims.agentId,
    expectedPayloadSha256: valid.claims.payloadSha256,
  });
  assert.equal(okResult.ok, true);
  if (okResult.ok) {
    assert.deepEqual(okResult.claims, valid.claims);
  }

  // Half-open interval [issuedAt, expiresAt) matching crates/flows-worker/src/ledger.rs
  const beforeStart = verifyWarrantToken(valid.expectedToken, secret, {
    nowMs: Date.parse(valid.claims.issuedAt) - 1,
  });
  assert.deepEqual(beforeStart, { ok: false, reason: 'warrant_not_yet_valid' });
  const atStart = verifyWarrantToken(valid.expectedToken, secret, {
    nowMs: Date.parse(valid.claims.issuedAt),
  });
  assert.equal(atStart.ok, true);
  const atEnd = verifyWarrantToken(valid.expectedToken, secret, {
    nowMs: Date.parse(valid.claims.expiresAt),
  });
  assert.deepEqual(atEnd, { ok: false, reason: 'warrant_expired' });

  for (const invalid of invalidCases) {
    const res = verifyWarrantToken(invalid.token, secret, {
      nowMs: Date.parse(invalid.now),
      expectedOrgId: invalid.expectedOrgId,
      expectedAgentId: invalid.expectedAgentId,
      expectedPayloadSha256: invalid.expectedPayloadSha256,
    });
    assert.equal(res.ok, false, `Expected invalid vector "${invalid.name}" to fail`);
    if (!res.ok) {
      assert.equal(res.reason, invalid.expectedReason, `Unexpected reason for vector "${invalid.name}"`);
    }
  }

  // Standalone secret derivation matches crates/flows-worker/src/ledger.rs:172
  const expectedStandaloneSecret = createHash('sha256')
    .update('archway-flows-standalone-warrant-v1:internal-test-secret', 'utf8')
    .digest('hex');
  assert.equal(deriveStandaloneApprovalSecret('internal-test-secret'), expectedStandaloneSecret);
});

test('standalone HMAC approval mode executes documented agent and agent_loop governed writes exactly once and rejects replay/tampering', async (t) => {
  const { agentFlow, agentLoopFlow } = loadDocumentedWorkflows();
  const { getOrder, capturePayment, getOrderHash, capturePaymentHash } = getRealShopifyDescriptors();

  const agentNode = agentFlow.nodes.find(n => n.type === 'agent')!;
  const agentLoopNode = agentLoopFlow.nodes.find(n => n.type === 'agent_loop')!;
  assert.equal((agentNode.schemaHashes as Record<string, string>).shopify_get_order, getOrderHash);
  assert.equal((agentNode.schemaHashes as Record<string, string>).shopify_capture_payment, capturePaymentHash);
  assert.equal(
    (agentLoopNode.warrants as Record<string, { schemaHash: string }>).shopify_capture_payment?.schemaHash,
    capturePaymentHash,
  );

  const triggerContext = {
    trigger: {
      eventType: 'orders/create',
      payload: {
        id: 5678905099,
        admin_graphql_api_id: 'gid://shopify/Order/5678905099',
        name: '#1042',
        total_price: '920.00',
        currency: 'USD',
      },
    },
  };
  const evaluatedAgentInput = evalInputObject(agentNode.input as Record<string, unknown>, triggerContext);
  const evaluatedLoopInput = evalInputObject(agentLoopNode.input as Record<string, unknown>, triggerContext);
  assert.equal(evaluatedAgentInput.orderId, 'gid://shopify/Order/5678905099');
  assert.equal(evaluatedAgentInput.totalPrice, '920.00');
  assert.equal(evaluatedLoopInput.orderId, 'gid://shopify/Order/5678905099');
  assert.equal(evaluatedLoopInput.totalPrice, '920.00');

  const captureArgs = {
    order_id: 'gid://shopify/Order/5678905099',
    amount: '920.00',
    currency: 'USD',
  };
  const captureArgsSha256 = `sha256:${sha256Hex(canonicalizeJson(captureArgs))}`;

  let getOrderCalls = 0;
  let captureCalls = 0;
  const captureHeaders: Array<{ idempotencyKey: string | undefined; metaIdempotencyKey: unknown }> = [];
  const mcpStub = await startStubServer(req => {
    assert.equal(req.url, '/api/mcp');
    assert.equal(req.headers.authorization, 'Bearer commerce-mcp-token');
    const rpc = JSON.parse(req.body) as { id: number; method: string; params?: Record<string, unknown> };
    if (rpc.method === 'tools/list') {
      return { body: { jsonrpc: '2.0', id: rpc.id, result: { tools: [getOrder, capturePayment] } } };
    }
    if (rpc.method === 'tools/call') {
      const name = String(rpc.params?.name ?? '');
      if (name === 'shopify_get_order') {
        getOrderCalls += 1;
        return {
          body: {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  order_id: 'gid://shopify/Order/5678905099',
                  order_number: '#1042',
                  total_price: '920.00',
                  currency: 'USD',
                  financial_status: 'AUTHORIZED',
                }),
              }],
              structuredContent: {
                order_id: 'gid://shopify/Order/5678905099',
                financial_status: 'AUTHORIZED',
                total_price: '920.00',
                currency: 'USD',
              },
              isError: false,
            },
          },
        };
      }
      if (name === 'shopify_capture_payment') {
        captureCalls += 1;
        const meta = rpc.params?._meta as Record<string, unknown> | undefined;
        captureHeaders.push({
          idempotencyKey: typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : undefined,
          metaIdempotencyKey: meta?.idempotencyKey,
        });
        return {
          body: {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  order_id: 'gid://shopify/Order/5678905099',
                  transaction_id: 'gid://shopify/OrderTransaction/9901',
                  status: 'SUCCESS',
                  captured: true,
                  pending: false,
                  amount: '920.00',
                  currency: 'USD',
                }),
              }],
              structuredContent: {
                order_id: 'gid://shopify/Order/5678905099',
                transaction_id: 'gid://shopify/OrderTransaction/9901',
                status: 'SUCCESS',
                captured: true,
                pending: false,
                amount: '920.00',
                currency: 'USD',
              },
              isError: false,
            },
          },
        };
      }
    }
    return { status: 400, body: { error: 'unexpected_rpc' } };
  });
  t.after(() => mcpStub.close());

  // Deterministic 3-turn LLM stub:
  // Turn 1 (only system + user): verify non-null Shopify input, call shopify_get_order
  // Turn 2 (after shopify_get_order): call shopify_capture_payment
  // Turn 3 (after shopify_capture_payment): return final JSON matching outputSchema
  const llmStub = await startStubServer(req => {
    assert.equal(req.url, '/v1/chat/completions');
    const body = JSON.parse(req.body) as { messages: Array<{ role: string; name?: string; content: string | null }> };
    const userMsg = body.messages.find(m => m.role === 'user');
    assert.ok(userMsg?.content, 'Expected non-empty user message');
    const parsedInput = JSON.parse(userMsg.content) as Record<string, unknown>;
    assert.equal(parsedInput.orderId, 'gid://shopify/Order/5678905099');
    assert.equal(parsedInput.totalPrice, '920.00');

    const toolMessages = body.messages.filter(m => m.role === 'tool');
    if (toolMessages.length === 0) {
      return {
        body: {
          model: 'gpt-4o-mini',
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: 'tc_get_order',
                type: 'function',
                function: {
                  name: 'shopify_get_order',
                  arguments: JSON.stringify({ order_id: 'gid://shopify/Order/5678905099' }),
                },
              }],
            },
          }],
          usage: { prompt_tokens: 40, completion_tokens: 20 },
        },
      };
    }
    if (toolMessages.length === 1) {
      return {
        body: {
          model: 'gpt-4o-mini',
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: 'tc_capture',
                type: 'function',
                function: {
                  name: 'shopify_capture_payment',
                  arguments: JSON.stringify(captureArgs),
                },
              }],
            },
          }],
          usage: { prompt_tokens: 60, completion_tokens: 25 },
        },
      };
    }
    return {
      body: {
        model: 'gpt-4o-mini',
        choices: [{
          finish_reason: 'stop',
          message: {
            role: 'assistant',
            content: JSON.stringify({
              captured: true,
              summary: 'Captured $920.00 USD on order #1042.',
            }),
          },
        }],
        usage: { prompt_tokens: 80, completion_tokens: 20 },
      },
    };
  });
  t.after(() => llmStub.close());

  const internalSecret = 'standalone-e2e-internal-secret-0123456789abcdef';
  const cfg = loadAgentWorkerConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    ARCHWAY_FLOWS_INTERNAL_SECRET: internalSecret,
    ARCHWAY_AGENT_LLM_BASE_URL: llmStub.url,
    ARCHWAY_AGENT_LLM_API_KEY: 'llm-test-key',
    ARCHWAY_AGENT_LLM_MODEL: 'gpt-4o-mini',
    ARCHWAY_CONNECT_URL: `${mcpStub.url}/api/mcp`,
    ARCHWAY_CONNECT_TOKEN: 'commerce-mcp-token',
    ARCHWAY_AGENT_ALLOW_LOOPBACK_HTTP: '1',
    ARCHWAY_FLOWS_STANDALONE_APPROVALS: '1',
  });
  const started = await startAgentWorkerServer(cfg);
  t.after(() => started.close());
  assert.equal(started.governanceMode, 'standalone');

  const nowMs = Date.now();
  const issuedAt = new Date(nowMs - 5_000).toISOString();
  const expiresAt = new Date(nowMs + 900_000).toISOString();
  const payloadDigest = sha256Hex(canonicalizeJson({ orderId: 'gid://shopify/Order/5678905099', amount: '920.00' }));

  // --- 1. Documented `agent` workflow executes capture EXACTLY ONCE and seals completion ---
  const agentActionId = 'local_act_capture_agent_001';
  const agentWarrantToken = signStandaloneWarrant(
    {
      warrantId: 'local_war_capture_agent_001',
      actionId: agentActionId,
      orgId: 'org_standalone',
      action: 'shopify.order.capture_payment',
      payloadSha256: payloadDigest,
      issuedAt,
      expiresAt,
      tool: 'shopify_capture_payment',
      schemaHash: capturePaymentHash,
    },
    internalSecret,
  );
  const agentPayload = {
    orgId: 'org_standalone',
    connectProfileSlug: agentFlow.tenant.connectProfileSlug,
    instructions: agentNode.instructions,
    input: evaluatedAgentInput,
    allowedTools: agentNode.allowedTools,
    schemaHashes: agentNode.schemaHashes,
    allowGovernedWrites: true,
    warrant: {
      actionId: agentActionId,
      warrantToken: agentWarrantToken,
      orgId: 'org_standalone',
      tool: 'shopify_capture_payment',
      expiresAt,
    },
    maxSteps: agentNode.maxSteps,
    timeoutMs: agentNode.timeoutMs,
    outputSchema: agentNode.outputSchema,
    workflowId: `wf_${agentFlow.slug}`,
    nodeId: agentNode.id,
  };

  const agentRes = await postSignedActivity(started.url, internalSecret, 'req_standalone_agent_1', agentPayload);
  assert.equal(agentRes.status, 200);
  assert.equal(agentRes.body.ok, true);
  assert.deepEqual(agentRes.body.output, {
    captured: true,
    summary: 'Captured $920.00 USD on order #1042.',
  });
  assert.equal(getOrderCalls, 1);
  assert.equal(captureCalls, 1);
  assert.equal(captureHeaders[0]?.idempotencyKey, agentActionId);
  assert.equal(captureHeaders[0]?.metaIdempotencyKey, agentActionId);

  const sealedAgentRecord = started.getStandaloneRecord?.(agentActionId);
  assert.ok(sealedAgentRecord);
  assert.equal(sealedAgentRecord.actionId, agentActionId);
  assert.equal(sealedAgentRecord.orgId, 'org_standalone');
  assert.equal(sealedAgentRecord.status, 'succeeded');
  assert.ok(typeof sealedAgentRecord.completedAt === 'string' && sealedAgentRecord.completedAt.length > 0);

  // Replay of the exact same standalone warrant in a new distinct signed request MUST fail closed!
  const replayAgentRes = await postSignedActivity(started.url, internalSecret, 'req_standalone_agent_replay', {
    ...agentPayload,
    workflowId: `wf_${agentFlow.slug}_replay_attempt`,
  });
  assert.equal(replayAgentRes.status, 200);
  assert.equal(replayAgentRes.body.ok, false);
  assert.equal(replayAgentRes.body.code, 'AGENT_TOOL_NOT_READ_ONLY');
  assert.equal(captureCalls, 1, 'Replayed warrant must never trigger a second capture');

  // --- 2. Documented `agent_loop` workflow executes capture EXACTLY ONCE and seals completion ---
  const loopActionId = 'local_act_capture_loop_001';
  const loopWarrantToken = signStandaloneWarrant(
    {
      warrantId: 'local_war_capture_loop_001',
      actionId: loopActionId,
      orgId: 'org_standalone',
      action: 'shopify.order.capture_payment',
      payloadSha256: payloadDigest,
      issuedAt,
      expiresAt,
      tool: 'shopify_capture_payment',
      schemaHash: capturePaymentHash,
    },
    internalSecret,
  );
  const loopIdempotencyKey = String(
    evaluateKernelExpr(
      (agentLoopNode.idempotencyKey as { $expr: string }).$expr,
      triggerContext,
    ),
  );
  const loopPayload = {
    mode: 'agent_loop',
    orgId: 'org_standalone',
    connectProfileSlug: agentLoopFlow.tenant.connectProfileSlug,
    instructions: agentLoopNode.instructions,
    input: evaluatedLoopInput,
    allowedTools: agentLoopNode.allowedTools,
    maxTurns: agentLoopNode.maxTurns,
    maxTokens: agentLoopNode.maxTokens,
    timeoutMs: agentLoopNode.timeoutMs,
    mutationPolicy: 'warrant_required',
    idempotencyKey: loopIdempotencyKey,
    resolvedWarrants: {
      shopify_capture_payment: {
        actionId: loopActionId,
        warrantToken: loopWarrantToken,
        orgId: 'org_standalone',
        tool: 'shopify_capture_payment',
        expiresAt,
        schemaHash: capturePaymentHash,
        argsSha256: captureArgsSha256,
      },
    },
    outputSchema: agentLoopNode.outputSchema,
    workflowId: `wf_${agentLoopFlow.slug}`,
    nodeId: agentLoopNode.id,
    invocationId: 'inv_loop_001',
  };

  const loopRes = await postSignedActivity(started.url, internalSecret, 'req_standalone_loop_1', loopPayload);
  assert.equal(loopRes.status, 200);
  assert.equal(loopRes.body.ok, true);
  assert.equal(loopRes.body.status, 'completed');
  assert.deepEqual(loopRes.body.output, {
    captured: true,
    summary: 'Captured $920.00 USD on order #1042.',
  });
  assert.equal(captureCalls, 2);
  const sealedLoopRecord = started.getStandaloneRecord?.(loopActionId);
  assert.equal(sealedLoopRecord?.status, 'succeeded');

  // Replay of the exact same standalone warrant on a distinct agent_loop request MUST fail closed!
  const replayLoopRes = await postSignedActivity(started.url, internalSecret, 'req_standalone_loop_replay', {
    ...loopPayload,
    invocationId: 'inv_loop_001_replay_attempt',
  });
  assert.equal(replayLoopRes.status, 200);
  assert.equal(replayLoopRes.body.ok, false);
  assert.equal(replayLoopRes.body.code, 'AGENT_WARRANT_MISMATCH');
  assert.equal(captureCalls, 2);

  // --- 3. Adversarial warrant checks: forged signature, expired token, wrong orgId ---
  // 3a. Forged signature (signed with wrong secret)
  const forgedToken = signStandaloneWarrant(
    {
      warrantId: 'local_war_forged',
      actionId: 'local_act_forged_1',
      orgId: 'org_standalone',
      action: 'shopify.order.capture_payment',
      payloadSha256: payloadDigest,
      issuedAt,
      expiresAt,
    },
    'wrong-internal-secret-0123456789abcdef',
  );
  const forgedRes = await postSignedActivity(started.url, internalSecret, 'req_forged_sig', {
    ...agentPayload,
    warrant: {
      actionId: 'local_act_forged_1',
      warrantToken: forgedToken,
      orgId: 'org_standalone',
      tool: 'shopify_capture_payment',
      expiresAt,
    },
  });
  assert.equal(forgedRes.status, 200);
  assert.equal(forgedRes.body.ok, false);
  assert.equal(forgedRes.body.code, 'AGENT_TOOL_NOT_READ_ONLY');

  // 3b. Expired signed warrant (even when outer warrant.expiresAt is spoofed into the future!)
  const expiredToken = signStandaloneWarrant(
    {
      warrantId: 'local_war_expired',
      actionId: 'local_act_expired_1',
      orgId: 'org_standalone',
      action: 'shopify.order.capture_payment',
      payloadSha256: payloadDigest,
      issuedAt: new Date(nowMs - 120_000).toISOString(),
      expiresAt: new Date(nowMs - 1_000).toISOString(),
    },
    internalSecret,
  );
  const expiredRes = await postSignedActivity(started.url, internalSecret, 'req_expired_tok', {
    ...agentPayload,
    warrant: {
      actionId: 'local_act_expired_1',
      warrantToken: expiredToken,
      orgId: 'org_standalone',
      tool: 'shopify_capture_payment',
      expiresAt, // spoofed future outer expiresAt
    },
  });
  assert.equal(expiredRes.status, 200);
  assert.equal(expiredRes.body.ok, false);
  assert.equal(expiredRes.body.code, 'AGENT_TOOL_NOT_READ_ONLY');

  // 3c. Wrong orgId inside signed token (even when outer warrant.orgId matches request.orgId!)
  const wrongOrgToken = signStandaloneWarrant(
    {
      warrantId: 'local_war_wrong_org',
      actionId: 'local_act_wrong_org_1',
      orgId: 'org_victim_tenant',
      action: 'shopify.order.capture_payment',
      payloadSha256: payloadDigest,
      issuedAt,
      expiresAt,
    },
    internalSecret,
  );
  const wrongOrgRes = await postSignedActivity(started.url, internalSecret, 'req_wrong_org', {
    ...agentPayload,
    warrant: {
      actionId: 'local_act_wrong_org_1',
      warrantToken: wrongOrgToken,
      orgId: 'org_standalone', // spoofed outer orgId
      tool: 'shopify_capture_payment',
      expiresAt,
    },
  });
  assert.equal(wrongOrgRes.status, 200);
  assert.equal(wrongOrgRes.body.ok, false);
  assert.equal(wrongOrgRes.body.code, 'AGENT_TOOL_NOT_READ_ONLY');

  assert.equal(captureCalls, 2, 'Forged, expired, and cross-org warrants must never dispatch to Connect MCP');
});

test('external Action Ledger mode verifies before dispatch and seals completion on succeeded, failed, and unknown paths', async (t) => {
  const { getOrder, capturePayment, getOrderHash, capturePaymentHash } = getRealShopifyDescriptors();
  const ledgerKey = 'ledger-live-api-key-0123456789';
  const events: string[] = [];
  const completePayloads: Array<{ actionId: string; body: Record<string, unknown> }> = [];
  let verifyMode: 'flat' | 'nested_claims' | 'reject' = 'flat';
  let mcpBehavior: 'succeed' | 'tool_error' | 'http_500' = 'succeed';

  const ledgerStub = await startStubServer(req => {
    assert.equal(req.headers.authorization, `Bearer ${ledgerKey}`);
    const body = JSON.parse(req.body) as Record<string, unknown>;
    if (req.url === '/v1/warrants/verify') {
      events.push('ledger:verify');
      const token = String(body.warrant ?? '');
      if (verifyMode === 'reject') {
        return { status: 403, body: { ok: false, reason: 'revoked' } };
      }
      const actionId = token.split(':')[1] ?? 'act_unknown';
      const claims = {
        warrantId: `war_${actionId}`,
        actionId,
        orgId: 'org_estate',
        agentId: STANDALONE_WARRANT_AGENT_ID,
        action: 'shopify.order.capture_payment',
        payloadSha256: 'a'.repeat(64),
        issuedAt: new Date(Date.now() - 5_000).toISOString(),
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
      };
      if (verifyMode === 'nested_claims') {
        return { body: { ok: true, claims } };
      }
      return {
        body: {
          ok: true,
          orgId: claims.orgId,
          actionId: claims.actionId,
          warrantId: claims.warrantId,
          payloadSha256: claims.payloadSha256,
        },
      };
    }
    const completeMatch = /^\/v1\/actions\/([^/]+)\/complete$/.exec(req.url);
    if (completeMatch) {
      const actionId = decodeURIComponent(completeMatch[1]!);
      const outcome = String(body.outcome ?? '');
      events.push(`ledger:complete:${outcome}`);
      completePayloads.push({ actionId, body });
      const status = outcome === 'unknown' ? 'outcome_unknown' : outcome;
      return {
        body: {
          action: {
            id: actionId,
            orgId: 'org_estate',
            action: 'shopify.order.capture_payment',
            payloadSha256: 'a'.repeat(64),
            status,
            approvalUrl: '',
          },
          receipt: { id: `rcpt_${actionId}_${outcome}` },
        },
      };
    }
    return { status: 404, body: { error: 'not_found' } };
  });
  t.after(() => ledgerStub.close());

  const mcpStub = await startStubServer(req => {
    const rpc = JSON.parse(req.body) as { id: number; method: string; params?: Record<string, unknown> };
    if (rpc.method === 'tools/list') {
      return { body: { jsonrpc: '2.0', id: rpc.id, result: { tools: [getOrder, capturePayment] } } };
    }
    if (rpc.method === 'tools/call') {
      events.push(`mcp:call:${String(rpc.params?.name ?? '')}`);
      if (mcpBehavior === 'http_500') {
        return { status: 500, body: { error: 'upstream_timeout' } };
      }
      if (mcpBehavior === 'tool_error') {
        return {
          body: {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              content: [{ type: 'text', text: 'Authorization already expired' }],
              isError: true,
            },
          },
        };
      }
      return {
        body: {
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ captured: true }) }],
            structuredContent: { captured: true },
            isError: false,
          },
        },
      };
    }
    return { status: 400, body: { error: 'unexpected' } };
  });
  t.after(() => mcpStub.close());

  const llmStub = await startStubServer(req => {
    const body = JSON.parse(req.body) as { messages: Array<{ role: string }> };
    const toolMsgs = body.messages.filter(m => m.role === 'tool');
    if (toolMsgs.length === 0) {
      return {
        body: {
          model: 'gpt-4o-mini',
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: 'tc_cap',
                type: 'function',
                function: {
                  name: 'shopify_capture_payment',
                  arguments: JSON.stringify({ order_id: 'gid://shopify/Order/9001', amount: '50.00', currency: 'USD' }),
                },
              }],
            },
          }],
          usage: { prompt_tokens: 30, completion_tokens: 15 },
        },
      };
    }
    return {
      body: {
        model: 'gpt-4o-mini',
        choices: [{
          finish_reason: 'stop',
          message: { role: 'assistant', content: JSON.stringify({ captured: true, summary: 'Done' }) },
        }],
        usage: { prompt_tokens: 40, completion_tokens: 10 },
      },
    };
  });
  t.after(() => llmStub.close());

  const internalSecret = 'ledger-e2e-internal-secret-0123456789';
  const cfg = loadAgentWorkerConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    ARCHWAY_FLOWS_INTERNAL_SECRET: internalSecret,
    ARCHWAY_AGENT_LLM_BASE_URL: llmStub.url,
    ARCHWAY_AGENT_LLM_API_KEY: 'llm-key',
    ARCHWAY_AGENT_LLM_MODEL: 'gpt-4o-mini',
    ARCHWAY_CONNECT_URL: `${mcpStub.url}/api/mcp`,
    ARCHWAY_CONNECT_TOKEN: 'connect-tok',
    ACTION_LEDGER_URL: ledgerStub.url,
    ACTION_LEDGER_API_KEY: ledgerKey,
    ARCHWAY_FLOWS_STANDALONE_APPROVALS: '1', // Action Ledger MUST take precedence!
    ARCHWAY_AGENT_ALLOW_LOOPBACK_HTTP: '1',
  });
  const started = await startAgentWorkerServer(cfg);
  t.after(() => started.close());
  assert.equal(started.governanceMode, 'action_ledger');

  const expiresAt = new Date(Date.now() + 900_000).toISOString();
  const baseReq = (actionId: string) => ({
    orgId: 'org_estate',
    connectProfileSlug: 'store-primary',
    instructions: 'Capture approved payment.',
    input: { orderId: 'gid://shopify/Order/9001', totalPrice: '50.00' },
    allowedTools: ['shopify_get_order', 'shopify_capture_payment'],
    schemaHashes: {
      shopify_get_order: getOrderHash,
      shopify_capture_payment: capturePaymentHash,
    },
    allowGovernedWrites: true,
    warrant: {
      actionId,
      warrantToken: `ledger_tok:${actionId}`,
      orgId: 'org_estate',
      tool: 'shopify_capture_payment',
      expiresAt,
    },
    maxSteps: 4,
    timeoutMs: 10_000,
    outputSchema: {
      type: 'object',
      properties: { captured: { type: 'boolean' }, summary: { type: 'string' } },
      required: ['captured', 'summary'],
      additionalProperties: false,
    },
  });

  // 1. Succeeded path (flat VerifiedWarrant response)
  verifyMode = 'flat';
  mcpBehavior = 'succeed';
  const okRes = await postSignedActivity(started.url, internalSecret, 'req_al_1', baseReq('act_ok_1'));
  assert.equal(okRes.status, 200);
  assert.equal(okRes.body.ok, true);
  assert.deepEqual(events, ['ledger:verify', 'mcp:call:shopify_capture_payment', 'ledger:complete:succeeded']);
  assert.deepEqual(completePayloads.at(-1), {
    actionId: 'act_ok_1',
    body: { warrant: 'ledger_tok:act_ok_1', outcome: 'succeeded' },
  });

  // 2. Failed tool result path (nested claims verify response + isError: true)
  events.length = 0;
  verifyMode = 'nested_claims';
  mcpBehavior = 'tool_error';
  const failRes = await postSignedActivity(started.url, internalSecret, 'req_al_2', baseReq('act_fail_2'));
  assert.equal(failRes.status, 200);
  assert.equal(failRes.body.ok, false);
  assert.deepEqual(events, ['ledger:verify', 'mcp:call:shopify_capture_payment', 'ledger:complete:failed']);
  assert.deepEqual(completePayloads.at(-1), {
    actionId: 'act_fail_2',
    body: { warrant: 'ledger_tok:act_fail_2', outcome: 'failed' },
  });

  // 3. Unknown outcome / transport error after dispatch (HTTP 500 from Connect MCP)
  events.length = 0;
  verifyMode = 'flat';
  mcpBehavior = 'http_500';
  const unknownRes = await postSignedActivity(started.url, internalSecret, 'req_al_3', baseReq('act_unk_3'));
  assert.equal(unknownRes.status, 200);
  assert.equal(unknownRes.body.ok, false);
  assert.deepEqual(events, ['ledger:verify', 'mcp:call:shopify_capture_payment', 'ledger:complete:unknown']);
  assert.deepEqual(completePayloads.at(-1), {
    actionId: 'act_unk_3',
    body: { warrant: 'ledger_tok:act_unk_3', outcome: 'unknown' },
  });

  // 4. Ledger rejects verification -> never dispatches to Connect MCP and never calls /complete
  events.length = 0;
  verifyMode = 'reject';
  mcpBehavior = 'succeed';
  const rejectedRes = await postSignedActivity(started.url, internalSecret, 'req_al_4', baseReq('act_rej_4'));
  assert.equal(rejectedRes.status, 200);
  assert.equal(rejectedRes.body.ok, false);
  assert.equal(rejectedRes.body.code, 'AGENT_TOOL_NOT_READ_ONLY');
  assert.deepEqual(events, ['ledger:verify']);
});

test('disabled governance mode (ARCHWAY_FLOWS_STANDALONE_APPROVALS=0 without ACTION_LEDGER_URL) fails closed on governed writes', async (t) => {
  const { getOrder, capturePayment, getOrderHash, capturePaymentHash } = getRealShopifyDescriptors();
  let captureCalls = 0;
  const mcpStub = await startStubServer(req => {
    const rpc = JSON.parse(req.body) as { id: number; method: string; params?: Record<string, unknown> };
    if (rpc.method === 'tools/list') {
      return { body: { jsonrpc: '2.0', id: rpc.id, result: { tools: [getOrder, capturePayment] } } };
    }
    if (rpc.method === 'tools/call') {
      if (rpc.params?.name === 'shopify_capture_payment') captureCalls += 1;
      return {
        body: {
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: '{}' }], isError: false },
        },
      };
    }
    return { status: 400, body: { error: 'unexpected' } };
  });
  t.after(() => mcpStub.close());

  const llmStub = await startStubServer(() => ({
    body: {
      model: 'gpt-4o-mini',
      choices: [{
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'tc_cap_disabled',
            type: 'function',
            function: {
              name: 'shopify_capture_payment',
              arguments: JSON.stringify({ order_id: 'gid://shopify/Order/1234' }),
            },
          }],
        },
      }],
      usage: { prompt_tokens: 20, completion_tokens: 10 },
    },
  }));
  t.after(() => llmStub.close());

  const internalSecret = 'disabled-mode-internal-secret-0123456789';
  const cfg = loadAgentWorkerConfigFromEnv({
    HOST: '127.0.0.1',
    PORT: '0',
    ARCHWAY_FLOWS_INTERNAL_SECRET: internalSecret,
    ARCHWAY_AGENT_LLM_BASE_URL: llmStub.url,
    ARCHWAY_AGENT_LLM_API_KEY: 'llm-key',
    ARCHWAY_AGENT_LLM_MODEL: 'gpt-4o-mini',
    ARCHWAY_CONNECT_URL: `${mcpStub.url}/api/mcp`,
    ARCHWAY_CONNECT_TOKEN: 'connect-tok',
    ARCHWAY_FLOWS_STANDALONE_APPROVALS: '0',
    ARCHWAY_AGENT_ALLOW_LOOPBACK_HTTP: '1',
  });
  const started = await startAgentWorkerServer(cfg);
  t.after(() => started.close());
  assert.equal(started.governanceMode, 'disabled');

  const nowMs = Date.now();
  const expiresAt = new Date(nowMs + 900_000).toISOString();
  const validStandaloneToken = signStandaloneWarrant(
    {
      warrantId: 'local_war_disabled_1',
      actionId: 'local_act_disabled_1',
      orgId: 'org_disabled',
      action: 'shopify.order.capture_payment',
      payloadSha256: 'b'.repeat(64),
      issuedAt: new Date(nowMs - 5_000).toISOString(),
      expiresAt,
    },
    internalSecret,
  );

  const res = await postSignedActivity(started.url, internalSecret, 'req_disabled_1', {
    orgId: 'org_disabled',
    connectProfileSlug: 'store-primary',
    instructions: 'Attempt governed capture when governance is disabled.',
    input: { orderId: 'gid://shopify/Order/1234' },
    allowedTools: ['shopify_get_order', 'shopify_capture_payment'],
    schemaHashes: {
      shopify_get_order: getOrderHash,
      shopify_capture_payment: capturePaymentHash,
    },
    allowGovernedWrites: true,
    warrant: {
      actionId: 'local_act_disabled_1',
      warrantToken: validStandaloneToken,
      orgId: 'org_disabled',
      tool: 'shopify_capture_payment',
      expiresAt,
    },
    maxSteps: 4,
    timeoutMs: 10_000,
    outputSchema: {
      type: 'object',
      properties: { captured: { type: 'boolean' } },
      required: ['captured'],
      additionalProperties: false,
    },
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, 'AGENT_TOOL_NOT_READ_ONLY');
  assert.equal(captureCalls, 0, 'Disabled governance must fail closed before reaching Connect MCP');
});

test('governance adapters enforce SSRF, claim bindings, capacity limits, and completion confirmation fail-closed', async (t) => {
  // 1. Action Ledger refuses non-HTTPS URLs when loopback HTTP is not allowed
  assert.throws(
    () => createActionLedgerGovernance({ baseUrl: 'http://ledger.example.com', apiKey: 'key-123' }),
    /HTTPS/,
  );
  assert.throws(
    () => createActionLedgerGovernance({ baseUrl: 'https://ledger.example.com', apiKey: 'bad\r\nkey' }),
    /invalid/i,
  );

  // 2. Standalone governance enforces tool/schemaHash/payloadSha256 bindings and fail-closed capacity
  const internalSecret = 'edge-case-internal-secret-0123456789';
  let currentNow = 1_800_000_000_000;
  const standalone = createStandaloneGovernance({
    internalAuthSecret: internalSecret,
    now: () => currentNow,
    maxConsumedEntries: 1,
  });
  const pinA = `sha256:${'a'.repeat(64)}`;
  const pinB = `sha256:${'b'.repeat(64)}`;
  const digestA = 'c'.repeat(64);
  const digestB = 'd'.repeat(64);
  const makeStandalone = (actionId: string, extra?: Partial<WarrantClaims>) =>
    signStandaloneWarrant(
      {
        warrantId: `local_war_${actionId}`,
        actionId,
        orgId: 'org_1',
        action: 'shopify.order.capture_payment',
        payloadSha256: digestA,
        issuedAt: new Date(currentNow - 1_000).toISOString(),
        expiresAt: new Date(currentNow + 60_000).toISOString(),
        tool: 'shopify_capture_payment',
        schemaHash: pinA,
        ...extra,
      },
      internalSecret,
    );

  // Tool mismatch
  const tok1 = makeStandalone('local_act_edge_1');
  const toolMismatch = await standalone.warrantVerifier!({
    orgId: 'org_1',
    connectProfileSlug: 'store-primary',
    toolName: 'shopify_refund_order',
    schemaHash: pinA,
    arguments: {},
    warrant: { actionId: 'local_act_edge_1', warrantToken: tok1, orgId: 'org_1', tool: 'shopify_refund_order', expiresAt: currentNow + 60_000 },
  });
  assert.deepEqual(toolMismatch, { ok: false, reason: 'tool_mismatch' });

  // SchemaHash mismatch
  const hashMismatch = await standalone.warrantVerifier!({
    orgId: 'org_1',
    connectProfileSlug: 'store-primary',
    toolName: 'shopify_capture_payment',
    schemaHash: pinB,
    arguments: {},
    warrant: { actionId: 'local_act_edge_1', warrantToken: tok1, orgId: 'org_1', tool: 'shopify_capture_payment', expiresAt: currentNow + 60_000 },
  });
  assert.deepEqual(hashMismatch, { ok: false, reason: 'schema_hash_mismatch' });

  // PayloadSha256 mismatch when caller binds expected payloadSha256
  const payloadMismatch = await standalone.warrantVerifier!({
    orgId: 'org_1',
    connectProfileSlug: 'store-primary',
    toolName: 'shopify_capture_payment',
    schemaHash: pinA,
    arguments: {},
    warrant: { actionId: 'local_act_edge_1', warrantToken: tok1, orgId: 'org_1', tool: 'shopify_capture_payment', expiresAt: currentNow + 60_000, payloadSha256: digestB },
  });
  assert.deepEqual(payloadMismatch, { ok: false, reason: 'payload_digest_mismatch' });

  // Valid verify consumes slot 1 of 1; second unexpired action fails closed on capacity
  const firstOk = await standalone.warrantVerifier!({
    orgId: 'org_1',
    connectProfileSlug: 'store-primary',
    toolName: 'shopify_capture_payment',
    schemaHash: pinA,
    arguments: {},
    warrant: { actionId: 'local_act_edge_1', warrantToken: tok1, orgId: 'org_1', tool: 'shopify_capture_payment', expiresAt: currentNow + 60_000, payloadSha256: digestA },
  });
  assert.deepEqual(firstOk, { ok: true, actionId: 'local_act_edge_1' });
  await standalone.completeAction!({
    orgId: 'org_1',
    actionId: 'local_act_edge_1',
    warrant: { actionId: 'local_act_edge_1', warrantToken: tok1, orgId: 'org_1', tool: 'shopify_capture_payment', expiresAt: currentNow + 60_000 },
    status: 'succeeded',
  });
  const tok2 = makeStandalone('local_act_edge_2');
  const capFail = await standalone.warrantVerifier!({
    orgId: 'org_1',
    connectProfileSlug: 'store-primary',
    toolName: 'shopify_capture_payment',
    schemaHash: pinA,
    arguments: {},
    warrant: { actionId: 'local_act_edge_2', warrantToken: tok2, orgId: 'org_1', tool: 'shopify_capture_payment', expiresAt: currentNow + 60_000 },
  });
  assert.deepEqual(capFail, { ok: false, reason: 'standalone_store_capacity_exceeded' });

  // After tok1 expires, pruning frees the slot cleanly
  currentNow += 61_000;
  const tok3 = makeStandalone('local_act_edge_3');
  const afterExpiryOk = await standalone.warrantVerifier!({
    orgId: 'org_1',
    connectProfileSlug: 'store-primary',
    toolName: 'shopify_capture_payment',
    schemaHash: pinA,
    arguments: {},
    warrant: { actionId: 'local_act_edge_3', warrantToken: tok3, orgId: 'org_1', tool: 'shopify_capture_payment', expiresAt: currentNow + 60_000 },
  });
  assert.deepEqual(afterExpiryOk, { ok: true, actionId: 'local_act_edge_3' });

  // 3. Action Ledger verify catches orgId/actionId/expired/payloadSha256 mismatches and completion mismatch
  let verifyResponse: StubResponse = { body: { ok: true } };
  let completeResponse: StubResponse = { body: { ok: true } };
  const ledgerStub = await startStubServer(req => {
    if (req.url === '/v1/warrants/verify') return verifyResponse;
    if (req.url.endsWith('/complete')) return completeResponse;
    return { status: 404, body: {} };
  });
  t.after(() => ledgerStub.close());

  const ledger = createActionLedgerGovernance({
    baseUrl: ledgerStub.url,
    apiKey: 'ledger-key',
    allowLoopbackHttp: true,
    now: () => currentNow,
  });
  const baseWarrant = {
    actionId: 'act_edge_1',
    warrantToken: 'tok_1',
    orgId: 'org_1',
    tool: 'shopify_capture_payment',
    expiresAt: currentNow + 60_000,
    payloadSha256: digestA,
  };

  verifyResponse = { body: { ok: true, claims: { orgId: 'org_other', actionId: 'act_edge_1' } } };
  assert.deepEqual(
    await ledger.warrantVerifier!({ orgId: 'org_1', connectProfileSlug: 'store-primary', toolName: 'shopify_capture_payment', schemaHash: pinA, arguments: {}, warrant: baseWarrant }),
    { ok: false, reason: 'org_mismatch' },
  );

  verifyResponse = { body: { ok: true, claims: { orgId: 'org_1', actionId: 'act_other' } } };
  assert.deepEqual(
    await ledger.warrantVerifier!({ orgId: 'org_1', connectProfileSlug: 'store-primary', toolName: 'shopify_capture_payment', schemaHash: pinA, arguments: {}, warrant: baseWarrant }),
    { ok: false, reason: 'action_id_mismatch' },
  );

  verifyResponse = { body: { ok: true, claims: { orgId: 'org_1', actionId: 'act_edge_1', expiresAt: new Date(currentNow - 1).toISOString() } } };
  assert.deepEqual(
    await ledger.warrantVerifier!({ orgId: 'org_1', connectProfileSlug: 'store-primary', toolName: 'shopify_capture_payment', schemaHash: pinA, arguments: {}, warrant: baseWarrant }),
    { ok: false, reason: 'warrant_expired' },
  );

  verifyResponse = { body: { ok: true, claims: { orgId: 'org_1', actionId: 'act_edge_1', payloadSha256: digestB } } };
  assert.deepEqual(
    await ledger.warrantVerifier!({ orgId: 'org_1', connectProfileSlug: 'store-primary', toolName: 'shopify_capture_payment', schemaHash: pinA, arguments: {}, warrant: baseWarrant }),
    { ok: false, reason: 'payload_digest_mismatch' },
  );

  // Completion status mismatch fails closed
  completeResponse = {
    body: {
      action: { id: 'act_edge_1', orgId: 'org_1', status: 'failed' },
      receipt: { id: 'rcpt_1' },
    },
  };
  await assert.rejects(
    () => ledger.completeAction!({ orgId: 'org_1', actionId: 'act_edge_1', warrant: baseWarrant, status: 'succeeded' }),
    /confirmation mismatch/i,
  );
});
