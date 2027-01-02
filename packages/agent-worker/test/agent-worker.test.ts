import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { computeToolDigest } from '@archwayai/flows-extensions';
import { AgentError, ConnectMcpToolExecutor, InMemoryOtelExporter, OpenAiCompatibleProvider, OtlpHttpJsonExporter, createAgentActivityServer, runBoundedAgent, signInternalRequest, verifyInternalSignature, type AgentRunRequest, type AgentModelProvider, type ConnectMcpToolDescriptor } from '../dist/index.js';

const schema = { type: 'object', required: ['answer'], properties: { answer: { type: 'string' } }, additionalProperties: false };
const request: AgentRunRequest = { orgId: 'org1', connectProfileSlug: 'profile', instructions: 'Answer the question', input: { query: 'hello' }, allowedTools: ['lookup'], maxSteps: 3, timeoutMs: 2000, outputSchema: schema, model: 'test-model', workflowId: 'workflow', nodeId: 'node' };
const descriptor: ConnectMcpToolDescriptor = { name: 'lookup', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } };
const finish = (content = '{"answer":"ok"}') => ({ content, usage: { inputTokens: 2, outputTokens: 1 }, finishReason: 'stop' as const });
const call = (name = 'lookup', args: Record<string, unknown> = {}) => ({ toolCalls: [{ id: 'call1', name, arguments: args }], usage: { inputTokens: 2, outputTokens: 1 }, finishReason: 'tool_calls' as const });
const noTools = { async listTools() { return []; }, async callTool() { throw new Error('unexpected call'); } };
async function listen(server: http.Server): Promise<string> { server.listen(0, '127.0.0.1'); await once(server, 'listening'); const address = server.address(); if (!address || typeof address === 'string') throw new Error('No port'); return `http://127.0.0.1:${address.port}`; }
async function close(server: http.Server): Promise<void> { await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())); }
async function connectFixture(tool = descriptor, toolText = 'found') {
  const methods: string[] = []; const calls: any[] = [];
  const server = http.createServer(async (req, res) => { let body = ''; for await (const chunk of req) body += String(chunk); const parsed = JSON.parse(body); methods.push(parsed.method); calls.push({ ...parsed, headers: req.headers }); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: parsed.method === 'tools/list' ? { tools: [tool] } : { content: [{ type: 'text', text: toolText }] } })); });
  const baseUrl = await listen(server);
  const executor = new ConnectMcpToolExecutor({ baseUrl, tokenResolver: () => 'mock-profile-token', allowInsecureLocalhostForTests: true });
  return { server, baseUrl, executor, methods, calls };
}
const ctx = { orgId: 'org1', connectProfileSlug: 'profile', allowedTools: ['lookup'] };

test('read-only loop runs and exports a parented GenAI trace', async () => {
  const f = await connectFixture(); const exporter = new InMemoryOtelExporter(); let turn = 0;
  const provider: AgentModelProvider = { system: 'test', async complete(r) { if (turn++ === 0) return call(); assert.equal(r.messages.at(-1)?.content, 'found'); return finish(); } };
  try { const result = await runBoundedAgent(request, { provider, toolExecutor: f.executor, otelExporter: exporter }); assert.equal(result.ok, true); assert.deepEqual(f.methods, ['tools/list', 'tools/call']); assert.equal(f.calls[1].headers['x-archway-org-id'], 'org1'); assert.equal(f.calls[1].headers['x-archway-connect-profile'], 'profile'); const spans = exporter.getSpans(); assert.deepEqual(spans.map(s => s.name), ['flows.agent.run', 'chat test-model', 'gen_ai.execute_tool', 'chat test-model']); assert.match(result.traceId, /^[a-f0-9]{32}$/); assert.equal(spans[0]!.status?.code, 1); assert.equal(spans[0]!.attributes['gen_ai.usage.input_tokens'], 4); assert.equal(spans[0]!.attributes['gen_ai.usage.output_tokens'], 2); assert.equal(spans[0]!.attributes['archway.agent.steps'], 2); for (const span of spans.slice(1)) { assert.equal(span.traceId, result.traceId); assert.equal(span.parentSpanId, spans[0]!.spanId); assert.match(span.spanId, /^[a-f0-9]{16}$/); assert.equal(span.attributes['archway.org_id'], 'org1'); assert.equal(span.attributes['gen_ai.request.model'], 'test-model'); } assert.equal(spans[1]!.kind, 3); assert.equal(spans[1]!.attributes['gen_ai.operation.name'], 'chat'); assert.equal(spans[2]!.attributes['gen_ai.operation.name'], 'execute_tool'); assert.equal(spans[2]!.attributes['gen_ai.tool.name'], 'lookup'); assert.deepEqual(spans[1]!.attributes['gen_ai.response.finish_reasons'], ['tool_calls']); } finally { await close(f.server); }
});

test('guards reject unlisted tools, approvals, unsafe arguments and secrets before Connect', async () => {
  const f = await connectFixture();
  try {
    for (const [name, args, code] of [['shopify_refund_order', {}, 'AGENT_TOOL_NOT_ALLOWED'], ['action_ledger.approve_action', {}, 'AGENT_SELF_APPROVAL_BLOCKED'], ['lookup', { url: '/v1/orgs/org1/actions/one/decide' }, 'AGENT_SELF_APPROVAL_BLOCKED'], ['lookup', { value: 'sk_live_12345678901234567890' }, 'AGENT_SECRET_DETECTED']] as const) {
      await assert.rejects(f.executor.callTool(ctx, { name, arguments: args }, new AbortController().signal), (e: unknown) => e instanceof AgentError && e.code === code);
    }
    for (const name of ['action_ledger.approve_action', 'action_ledger.kill_switch']) { const result = await runBoundedAgent({ ...request, allowedTools: [name] }, { provider: { async complete() { throw new Error('unexpected'); } }, toolExecutor: f.executor }); assert.equal(result.ok, false); if (!result.ok) assert.equal(result.code, 'AGENT_SELF_APPROVAL_BLOCKED'); }
    const result = await runBoundedAgent(request, { provider: { async complete() { return call('shopify_refund_order'); } }, toolExecutor: f.executor }); assert.equal(result.ok, false); if (!result.ok) assert.equal(result.code, 'AGENT_TOOL_NOT_ALLOWED'); assert.deepEqual(f.methods, []);
  } finally { await close(f.server); }
});

test('read-only policy, governed ledger lifecycle and digest pins', async () => {
  const write = { ...descriptor, annotations: { ...descriptor.annotations!, readOnlyHint: false } }; const f = await connectFixture(write); const signal = new AbortController().signal;
  try {
    for (const extra of [{}, { allowGovernedWrites: true }]) await assert.rejects(f.executor.callTool({ ...ctx, ...extra }, { name: 'lookup', arguments: {} }, signal), (e: unknown) => e instanceof AgentError && e.code === 'AGENT_TOOL_NOT_READ_ONLY');
    const runnerDenied = await runBoundedAgent(request, { provider: { async complete() { return call('lookup'); } }, toolExecutor: f.executor });
    assert.equal(runnerDenied.ok, false); if (!runnerDenied.ok) assert.equal(runnerDenied.code, 'AGENT_TOOL_NOT_READ_ONLY'); assert.equal(runnerDenied.toolAudit[0]?.errorCode, 'AGENT_TOOL_NOT_READ_ONLY');
    assert.equal(f.methods.filter(x => x === 'tools/call').length, 0);
    const completions: string[] = []; const governed = new ConnectMcpToolExecutor({ baseUrl: f.baseUrl, tokenResolver: () => 'token', allowInsecureLocalhostForTests: true, warrantVerifier: async () => ({ ok: true, actionId: 'action1' }), completeAction: async p => { completions.push(p.status); } });
    await governed.callTool({ ...ctx, allowGovernedWrites: true, schemaHashes: { lookup: computeToolDigest(write) }, warrant: { actionId: 'action1', warrantToken: 'test-warrant', orgId: 'org1', tool: 'lookup', expiresAt: Date.now() + 60_000 } }, { name: 'lookup', arguments: {} }, signal);
    assert.deepEqual(completions, ['succeeded']); assert.equal(f.calls.at(-1).params._meta.idempotencyKey, 'action1'); assert.equal(f.calls.at(-1).headers['idempotency-key'], 'action1');
    const keyed = new ConnectMcpToolExecutor({ baseUrl: f.baseUrl, tokenResolver: () => 'token', allowInsecureLocalhostForTests: true, warrantVerifier: async p => ({ ok: true, actionId: p.warrant.actionId }), completeAction: async () => {} });
    for (const actionId of ['action2', 'action3']) {
      await keyed.callTool({ ...ctx, allowGovernedWrites: true, idempotencyKey: 'agent-loop:business', schemaHashes: { lookup: computeToolDigest(write) }, warrant: { actionId, warrantToken: 'test-warrant', orgId: 'org1', tool: 'lookup', expiresAt: Date.now() + 60_000 } }, { name: 'lookup', arguments: {} }, signal);
      assert.equal(f.calls.at(-1).params._meta.idempotencyKey, 'agent-loop:business'); assert.equal(f.calls.at(-1).headers['idempotency-key'], 'agent-loop:business');
    }
    const before = f.calls.length;
    await assert.rejects(keyed.callTool({ ...ctx, allowGovernedWrites: true, idempotencyKey: 'bad key\r\nx-injected: 1', schemaHashes: { lookup: computeToolDigest(write) }, warrant: { actionId: 'action4', warrantToken: 'test-warrant', orgId: 'org1', tool: 'lookup', expiresAt: Date.now() + 60_000 } }, { name: 'lookup', arguments: {} }, signal), (e: unknown) => e instanceof AgentError && e.code === 'AGENT_TOOL_NOT_READ_ONLY');
    assert.equal(f.calls.length, before);
    await assert.rejects(f.executor.callTool({ ...ctx, schemaHashes: { lookup: `sha256:${'0'.repeat(64)}` } }, { name: 'lookup', arguments: {} }, signal), (e: unknown) => e instanceof AgentError && e.code === 'AGENT_TOOL_NOT_ALLOWED');
  } finally { await close(f.server); }
  const g = await connectFixture(); try { await g.executor.callTool({ ...ctx, schemaHashes: { lookup: computeToolDigest(descriptor) } }, { name: 'lookup', arguments: {} }, signal); assert.deepEqual(g.methods, ['tools/list', 'tools/call']); } finally { await close(g.server); }
});

test('limits, output validation, secret redaction and timeout', async () => {
  const cases: [Partial<AgentRunRequest>, () => ReturnType<typeof finish> | ReturnType<typeof call>, string][] = [
    [{ maxSteps: 1 }, () => call(), 'AGENT_MAX_STEPS_EXCEEDED'], [{ maxTotalTokens: 1 }, () => finish(), 'AGENT_TOKEN_BUDGET_EXCEEDED'], [{}, () => finish('not json'), 'AGENT_OUTPUT_SCHEMA_INVALID'], [{}, () => finish('{"answer":3}'), 'AGENT_OUTPUT_SCHEMA_INVALID'], [{}, () => finish('{"answer":"x","__proto__":{}}'), 'AGENT_OUTPUT_SCHEMA_INVALID'], [{}, () => finish('{"answer":"sk_live_12345678901234567890"}'), 'AGENT_SECRET_DETECTED'], [{}, () => call('lookup', { token: 'secret' }), 'AGENT_SECRET_DETECTED']
  ];
  for (const [extra, respond, code] of cases) { const exporter = new InMemoryOtelExporter(); const result = await runBoundedAgent({ ...request, ...extra }, { provider: { async complete() { return respond(); } }, toolExecutor: noTools, otelExporter: exporter }); assert.equal(result.ok, false); if (!result.ok) assert.equal(result.code, code); assert.doesNotMatch(JSON.stringify([result, exporter.getSpans()]), /sk_live_/); }
  const start = Date.now(); const hung = await runBoundedAgent({ ...request, timeoutMs: 100 }, { provider: { complete: () => new Promise(() => {}) }, toolExecutor: noTools }); assert.equal(hung.ok, false); if (!hung.ok) assert.equal(hung.code, 'AGENT_TIMEOUT'); assert.ok(Date.now() - start < 1000);
  const f = await connectFixture(descriptor, 'sk_live_12345678901234567890'); try { const output = await f.executor.callTool(ctx, { name: 'lookup', arguments: {} }, new AbortController().signal); assert.equal(output.content, '[REDACTED]'); assert.equal(output.redacted, true); } finally { await close(f.server); }
  const g = await connectFixture(descriptor, '😀'.repeat(100)); try { const output = await g.executor.callTool({ ...ctx, maxToolOutputBytes: 10 }, { name: 'lookup', arguments: {} }, new AbortController().signal); assert.ok(Buffer.byteLength(output.content) <= 10); assert.equal(output.truncated, true); } finally { await close(g.server); }
});

test('OTLP export is sanitized and fail-open', async () => {
  let payload: any; let tracePath = ''; const collector = http.createServer(async (req, res) => { tracePath = req.url ?? ''; let body = ''; for await (const c of req) body += String(c); payload = JSON.parse(body); res.statusCode = 200; res.end(); }); const url = await listen(collector);
  try {
    const exporter = new OtlpHttpJsonExporter({ endpoint: url, allowInsecureLocalhostForTests: true }); await exporter.export([{ traceId: '1'.repeat(32), spanId: '2'.repeat(16), name: 'test', startTimeUnixNano: '1', endTimeUnixNano: '2', attributes: { message: 'sk_live_12345678901234567890', authorization: 'Bearer aaaaaaaa', safe: 'hello' } }]); assert.equal(tracePath, '/v1/traces'); assert.ok(payload.resourceSpans[0].scopeSpans[0].spans.length); assert.doesNotMatch(JSON.stringify(payload), /sk_live_|Bearer/);
    const prefixed = new OtlpHttpJsonExporter({ endpoint: `${url}/api/public/otel`, allowInsecureLocalhostForTests: true }); await prefixed.export([{ traceId: '1'.repeat(32), spanId: '2'.repeat(16), name: 'test', startTimeUnixNano: '1', endTimeUnixNano: '2', attributes: {} }]); assert.equal(tracePath, '/api/public/otel/v1/traces');
  } finally { await close(collector); }
  let errors = 0; const exporter = new OtlpHttpJsonExporter({ endpoint: url, allowInsecureLocalhostForTests: true, timeoutMs: 200, onError: () => { errors++; } }); const result = await runBoundedAgent(request, { provider: { async complete() { return finish(); } }, toolExecutor: noTools, otelExporter: exporter }); assert.equal(result.ok, true); assert.equal(errors, 1);
});

test('signed endpoint enforces signature, body size and tenant isolation', async () => {
  const secret = 'internal-secret', now = 1_800_000_000; const server = createAgentActivityServer({ internalAuthSecret: secret, nowSec: now, deps: { provider: { async complete() { return finish(); } }, toolExecutor: noTools } }); const url = await listen(server); const path = '/activities/agent.run'; const body = JSON.stringify(request); const sign = (value = body, timestamp = now, pathValue = path) => signInternalRequest('POST', pathValue, value, secret, timestamp);
  const post = (value: string, signature?: string, org?: string) => fetch(`${url}${path}`, { method: 'POST', headers: { ...(signature ? { 'x-archway-internal-signature': signature } : {}), ...(org ? { 'x-archway-org-id': org } : {}) }, body: value });
  try { const health = await (await fetch(`${url}/healthz`)).json() as any; assert.equal(health.taskQueue, 'flows-agent'); assert.equal((await post(body)).status, 401); assert.equal((await post(body + ' ', sign(), 'org1')).status, 401); assert.equal((await post(body, sign(body, now, '/wrong'), 'org1')).status, 401); assert.equal((await post(body, sign(body, now - 301), 'org1')).status, 401); assert.equal((await post(body, sign())).status, 401); const crossOrg = await post(body, sign(), 'other'); assert.equal(crossOrg.status, 403); assert.equal((await crossOrg.json() as any).code, 'AGENT_TENANT_MISMATCH'); assert.equal((await fetch(`${url}${path}?extra=1`, { method: 'POST', headers: { 'x-archway-internal-signature': sign(), 'x-archway-org-id': 'org1' }, body })).status, 404); assert.equal((await post('x'.repeat(1024 * 1024 + 1))).status, 413); const response = await post(body, sign(), 'org1'); assert.equal(response.status, 200); assert.match(response.headers.get('x-archway-trace-id') ?? '', /^[a-f0-9]{32}$/); assert.equal((await response.json() as any).ok, true); assert.equal(verifyInternalSignature('POST', path, body, `${sign()},t=${now}`, secret, { nowSec: now }), false); } finally { await close(server); }
});

test('full HTTP provider, Connect and collector round trip', async () => {
  const f = await connectFixture(); const captured: any[] = []; const collector = http.createServer(async (req, res) => { let body = ''; for await (const c of req) body += String(c); captured.push(JSON.parse(body)); res.end(); }); const collectorUrl = await listen(collector);
  let turns = 0; const model = http.createServer(async (req, res) => { assert.equal(req.url, '/v1/chat/completions'); let body = ''; for await (const c of req) body += String(c); const parsed = JSON.parse(body); if (turns++ === 1) assert.equal(parsed.messages.at(-1).content, 'found'); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: turns === 1 ? { tool_calls: [{ id: 'call1', type: 'function', function: { name: 'lookup', arguments: '{}' } }] } : { content: '{"answer":"ok"}' }, finish_reason: turns === 1 ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1 } })); }); const modelUrl = await listen(model);
  try { const provider = new OpenAiCompatibleProvider({ baseUrl: modelUrl, apiKey: 'private-token', allowInsecureLocalhostForTests: true }); const exporter = new OtlpHttpJsonExporter({ endpoint: collectorUrl, allowInsecureLocalhostForTests: true }); const result = await runBoundedAgent(request, { provider, toolExecutor: f.executor, otelExporter: exporter }); assert.equal(result.ok, true); assert.equal(turns, 2); assert.deepEqual(f.methods, ['tools/list', 'tools/call']); assert.equal(captured.length, 1); assert.equal(captured[0].resourceSpans[0].scopeSpans[0].spans.length, 4); assert.throws(() => new OpenAiCompatibleProvider({ baseUrl: 'http://example.com' })); const capped = new OpenAiCompatibleProvider({ baseUrl: modelUrl, allowInsecureLocalhostForTests: true, apiKey: 'private-token', maxResponseBytes: 5 }); await assert.rejects(capped.complete({ model: 'test', messages: [], tools: [] }, new AbortController().signal), (e: unknown) => e instanceof AgentError && !e.message.includes('private-token')); } finally { await Promise.all([close(model), close(collector), close(f.server)]); }
});

test('unsafe URLs, schema and secret-bearing errors fail closed', async () => {
  const f = await connectFixture(); const signal = new AbortController().signal;
  try {
    for (const url of ['/v1/orgs/tenant/actions/id/decide', '/v1/orgs/tenant/actions/id/%64ecide', '/v1/kill-switch-enabled', 'https://proxy.example/?next=/v1/orgs/tenant/actions/id/decide']) await assert.rejects(f.executor.callTool(ctx, { name: 'lookup', arguments: { url } }, signal), (e: unknown) => e instanceof AgentError && e.code === 'AGENT_SELF_APPROVAL_BLOCKED');
    await assert.rejects(f.executor.callTool({ ...ctx, allowedTools: ['actionLedger.approve'] }, { name: 'actionLedger.approve', arguments: {} }, signal), (e: unknown) => e instanceof AgentError && e.code === 'AGENT_SELF_APPROVAL_BLOCKED');
    assert.deepEqual(f.methods, []);
    const percentOk = await f.executor.callTool(ctx, { name: 'lookup', arguments: { note: 'Holiday discount: 50% off' } }, signal);
    assert.equal(percentOk.content, 'found');
    const poisoned = await runBoundedAgent(request, { provider: { async complete() { return call('sk_live_12345678901234567890'); } }, toolExecutor: f.executor }); assert.doesNotMatch(JSON.stringify(poisoned), /sk_live_/);
    const thrown = await runBoundedAgent(request, { provider: { async complete() { throw new AgentError('AGENT_MODEL_ERROR', 'sk_live_12345678901234567890'); } }, toolExecutor: f.executor }); assert.doesNotMatch(JSON.stringify(thrown), /sk_live_/);
    const invalid = await runBoundedAgent({ ...request, outputSchema: { type: 'string', pattern: '(a+)+' } }, { provider: { async complete() { throw new Error('unexpected'); } }, toolExecutor: f.executor }); assert.equal(invalid.ok, false); if (!invalid.ok) assert.equal(invalid.code, 'AGENT_OUTPUT_SCHEMA_INVALID');
  } finally { await close(f.server); }
});

test('descriptor cache cannot be mutated and a hung exporter cannot hang a run', async () => {
  const write = { ...descriptor, annotations: { ...descriptor.annotations!, readOnlyHint: false } }; const f = await connectFixture(write); const signal = new AbortController().signal;
  try { const listed = await f.executor.listTools(ctx, signal); listed[0]!.annotations!.readOnlyHint = true; await assert.rejects(f.executor.callTool(ctx, { name: 'lookup', arguments: {} }, signal), (e: unknown) => e instanceof AgentError && e.code === 'AGENT_TOOL_NOT_READ_ONLY'); assert.equal(f.methods.includes('tools/call'), false); } finally { await close(f.server); }
  const start = Date.now(); const result = await runBoundedAgent({ ...request, timeoutMs: 100 }, { provider: { async complete() { return finish(); } }, toolExecutor: noTools, otelExporter: { export() { return new Promise<void>(() => {}); } } }); assert.equal(result.ok, true); assert.ok(Date.now() - start < 1000);
});

test('regressions: approval names and normalized paths are blocked', async () => {
  const f = await connectFixture();
  try {
    for (const name of ['approveAction', 'actionLedgerApprove', 'ledgerDecide', 'killSwitch', 'warrantVerify', 'reconcileAction', 'ａｐｐｒｏｖｅＡｃｔｉｏｎ', 'kill\u200bswitch', 'approve\u200bAction']) await assert.rejects(f.executor.callTool({ ...ctx, allowedTools: [name] }, { name, arguments: {} }, new AbortController().signal), (e: unknown) => e instanceof AgentError && e.code === 'AGENT_SELF_APPROVAL_BLOCKED');
    for (const args of [{ url: '/v1/x/../actions/a/approve' }, { '/v1/x/../actions/a/approve': true }]) await assert.rejects(f.executor.callTool(ctx, { name: 'lookup', arguments: args }, new AbortController().signal), (e: unknown) => e instanceof AgentError && e.code === 'AGENT_SELF_APPROVAL_BLOCKED');
  } finally { await close(f.server); }
});

test('regressions: per-turn limits and remaining token budget', async () => {
  let max: number | undefined; let executions = 0;
  const executor = { async listTools() { return [descriptor]; }, async callTool() { executions++; return { content: 'ok' }; } };
  const result = await runBoundedAgent({ ...request, maxTotalTokens: 10, maxOutputTokens: 100 }, { provider: { async complete(r) { max = r.maxOutputTokens; return { ...call(), toolCalls: Array.from({ length: 9 }, (_, i) => ({ id: String(i), name: 'lookup', arguments: {} })) }; } }, toolExecutor: executor });
  assert.equal(max, 10); assert.equal(result.ok, false); assert.equal(executions, 0);
});

test('regressions: empty provider arguments and production localhost refusal', async () => {
  const provider = new OpenAiCompatibleProvider({ baseUrl: 'https://example.com/v1/chat/completions?private=1', fetch: async (url) => { assert.equal(String(url), 'https://example.com/v1/chat/completions'); return Response.json({ choices: [{ message: { tool_calls: [{ id: 'a', function: { name: 'lookup', arguments: '' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 0, completion_tokens: 0 } }); } });
  assert.deepEqual((await provider.complete({ model: 'm', messages: [], tools: [] }, new AbortController().signal)).toolCalls?.[0]?.arguments, {});
  const old = process.env.NODE_ENV; try { process.env.NODE_ENV = 'production'; assert.throws(() => new OpenAiCompatibleProvider({ baseUrl: 'http://localhost', allowInsecureLocalhostForTests: true })); } finally { if (old === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = old; }
});

test('governed warrants require matching fields and a pinned schema, and are single-use per run', async () => {
  const write = { ...descriptor, annotations: { ...descriptor.annotations!, readOnlyHint: false } }; const f = await connectFixture(write); let verifies = 0; let receivedHash = ''; const seals: string[] = [];
  const executor = new ConnectMcpToolExecutor({ baseUrl: f.baseUrl, tokenResolver: () => 'token', allowInsecureLocalhostForTests: true, warrantVerifier: async p => { verifies++; receivedHash = p.schemaHash; return { ok: true, actionId: 'action1' }; }, completeAction: async p => { seals.push(p.status); } });
  const warrant = { actionId: 'action1', warrantToken: 'token', orgId: 'org1', tool: 'lookup', expiresAt: Date.now() + 60_000 }; const pin = computeToolDigest(write); const signal = new AbortController().signal;
  try {
    for (const invalid of [{ orgId: undefined }, { tool: undefined }, { warrantToken: '' }, { actionId: '' }, { expiresAt: Date.now() - 1 }, { tool: 'other' }]) {
      const c = { ...ctx, allowGovernedWrites: true, schemaHashes: { lookup: pin }, warrant: { ...warrant, ...invalid } };
      await assert.rejects(executor.callTool(c, { name: 'lookup', arguments: {} }, signal), (e: unknown) => e instanceof AgentError && e.code === 'AGENT_TOOL_NOT_READ_ONLY');
      const r = await runBoundedAgent({ ...request, allowGovernedWrites: true, schemaHashes: { lookup: pin }, warrant: c.warrant }, { provider: { async complete() { return call(); } }, toolExecutor: executor }); assert.equal(r.ok, false);
    }
    await assert.rejects(executor.callTool({ ...ctx, allowGovernedWrites: true, warrant }, { name: 'lookup', arguments: {} }, signal), (e: unknown) => e instanceof AgentError && e.code === 'AGENT_TOOL_NOT_READ_ONLY');
    assert.equal(verifies, 0);
    let turns = 0; const r = await runBoundedAgent({ ...request, maxSteps: 4, allowGovernedWrites: true, schemaHashes: { lookup: pin }, warrant }, { provider: { async complete() { turns++; return call(); } }, toolExecutor: executor });
    assert.equal(r.ok, false); if (!r.ok) assert.equal(r.code, 'AGENT_TOOL_NOT_READ_ONLY'); assert.equal(turns, 2); assert.equal(verifies, 1); assert.equal(receivedHash, pin); assert.deepEqual(seals, ['succeeded']); assert.equal(f.methods.filter(m => m === 'tools/call').length, 1);
    const multi = await runBoundedAgent({ ...request, allowGovernedWrites: true, schemaHashes: { lookup: pin }, warrant }, { provider: { async complete() { return { ...call(), toolCalls: [{ id: 'a', name: 'lookup', arguments: {} }, { id: 'b', name: 'lookup', arguments: {} }] }; } }, toolExecutor: executor }); assert.equal(multi.ok, false); assert.equal(verifies, 1);
  } finally { await close(f.server); }
});

test('failed completion attempts unknown seal fallback and governed write errors fail the agent run', async () => {
  const write = { ...descriptor, annotations: { ...descriptor.annotations!, readOnlyHint: false } }; const f = await connectFixture(write); const statuses: string[] = [];
  const executor = new ConnectMcpToolExecutor({ baseUrl: f.baseUrl, tokenResolver: () => 'token', allowInsecureLocalhostForTests: true, warrantVerifier: async () => ({ ok: true, actionId: 'a' }), completeAction: async p => { statuses.push(p.status); throw new Error('failed'); } });
  try {
    await assert.rejects(executor.callTool({ ...ctx, allowGovernedWrites: true, schemaHashes: { lookup: computeToolDigest(write) }, warrant: { actionId: 'a', warrantToken: 't', orgId: 'org1', tool: 'lookup', expiresAt: Date.now() + 10_000 } }, { name: 'lookup', arguments: {} }, new AbortController().signal));
    assert.deepEqual(statuses, ['succeeded', 'unknown']);
    const governedRun = await runBoundedAgent(
      { ...request, allowGovernedWrites: true, schemaHashes: { lookup: computeToolDigest(write) }, warrant: { actionId: 'a', warrantToken: 't', orgId: 'org1', tool: 'lookup', expiresAt: Date.now() + 10_000 } },
      { provider: { async complete() { return call(); } }, toolExecutor: executor },
    );
    assert.equal(governedRun.ok, false);
    if (!governedRun.ok) assert.equal(governedRun.code, 'AGENT_MODEL_ERROR');
    const isErrRun = await runBoundedAgent(
      { ...request, allowGovernedWrites: true, schemaHashes: { lookup: computeToolDigest(write) }, warrant: { actionId: 'a', warrantToken: 't', orgId: 'org1', tool: 'lookup', expiresAt: Date.now() + 10_000 } },
      {
        provider: { async complete() { return call(); } },
        toolExecutor: { async listTools() { return [write]; }, async callTool() { return { content: 'provider failed', isError: true }; } },
      },
    );
    assert.equal(isErrRun.ok, false);
    if (!isErrRun.ok) assert.equal(isErrRun.code, 'AGENT_MODEL_ERROR');
  } finally { await close(f.server); }
});

test('HTTP replay, concurrent run limits and server timeouts', async () => {
  let release!: () => void; let started!: () => void; const startedPromise = new Promise<void>(r => { started = r; }); const gate = new Promise<void>(r => { release = r; });
  const now = 1_800_000_000; const secret = 'secret'; const path = '/activities/agent.run'; const body = JSON.stringify(request);
  const server = createAgentActivityServer({ internalAuthSecret: secret, nowSec: now, maxConcurrentRuns: 1, deps: { provider: { async complete() { started(); await gate; return finish(); } }, toolExecutor: noTools } }); const url = await listen(server);
  const post = (timestamp: number, id: string) => fetch(url + path, { method: 'POST', headers: { 'x-archway-internal-signature': signInternalRequest('POST', path, body, secret, timestamp), 'x-archway-org-id': 'org1', 'x-archway-request-id': id }, body, signal: AbortSignal.timeout(1500) });
  try { assert.equal(server.headersTimeout, 10_000); assert.equal(server.requestTimeout, 30_000); const first = post(now, 'first'); await startedPromise; assert.equal((await post(now, 'changed-id')).status, 409); assert.equal((await post(now + 1, 'second')).status, 503); release(); assert.equal((await first).status, 200); assert.equal((await post(now, 'first')).status, 409); assert.equal((await post(now + 1, 'second')).status, 200); } finally { release(); await close(server); }
});

test('OTLP validates span fields, emits client kind, bounds batches and discards nonfinite numbers', async () => {
  const payloads: any[] = []; let cancellations = 0; const exporter = new OtlpHttpJsonExporter({ endpoint: 'https://collector.example', fetch: async (_url, init) => { payloads.push(JSON.parse(String(init?.body))); return new Response(new ReadableStream({ cancel() { cancellations++; } })); } });
  const valid = { traceId: '1'.repeat(32), spanId: '2'.repeat(16), name: 'chat m', kind: 3 as const, startTimeUnixNano: '1', endTimeUnixNano: '2', attributes: { 'gen_ai.operation.name': 'chat', bad: NaN, huge: Infinity, safe: 2 } };
  await exporter.export([...Array.from({ length: 513 }, () => valid), { ...valid, traceId: '0'.repeat(32) }, { ...valid, spanId: 'A'.repeat(16) }, { ...valid, parentSpanId: '0'.repeat(16) }, { ...valid, endTimeUnixNano: 'x' }]);
  assert.equal(payloads.length, 2); assert.equal(cancellations, 2); const spans = payloads.flatMap(p => p.resourceSpans[0].scopeSpans[0].spans); assert.equal(spans.length, 513); assert.equal(spans[0].kind, 3); assert.equal(spans[0].attributes.find((a: any) => a.key === 'gen_ai.operation.name').value.stringValue, 'chat'); assert.equal(spans[0].attributes.some((a: any) => a.key === 'bad' || a.key === 'huge'), false); assert.ok(payloads.every(p => Buffer.byteLength(JSON.stringify(p)) <= 1024 * 1024));
});

test('provider rejects duplicate ids and reserved headers and cancels error bodies', async () => {
  for (const header of ['Authorization', 'HOST', 'content-length']) assert.throws(() => new OpenAiCompatibleProvider({ baseUrl: 'https://example.com', extraHeaders: { [header]: 'value' } }));
  let cancelled = false; const failure = new OpenAiCompatibleProvider({ baseUrl: 'https://example.com', fetch: async () => new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 500 }) });
  await assert.rejects(failure.complete({ model: 'm', messages: [], tools: [] }, new AbortController().signal), (e: unknown) => e instanceof AgentError && e.reason === 'provider_error'); assert.equal(cancelled, true);
  const duplicate = new OpenAiCompatibleProvider({ baseUrl: 'https://example.com', fetch: async () => Response.json({ choices: [{ message: { tool_calls: Array.from({ length: 2 }, () => ({ id: 'a', function: { name: 'lookup', arguments: '{}' } })) }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 0, completion_tokens: 0 } }) });
  await assert.rejects(duplicate.complete({ model: 'm', messages: [], tools: [] }, new AbortController().signal));
});

test('bounded turns enforce the run cap and re-clamp subsequent model requests', async () => {
  let calls = 0; const maxima: number[] = []; const executor = { async listTools() { return [descriptor]; }, async callTool() { calls++; return { content: 'ok' }; } };
  const result = await runBoundedAgent({ ...request, maxSteps: 3, maxTotalTokens: 20, maxOutputTokens: 18 }, { provider: { async complete(r) { maxima.push(r.maxOutputTokens!); return { ...call(), toolCalls: Array.from({ length: 7 }, (_, i) => ({ id: String(i), name: 'lookup', arguments: {} })) }; } }, toolExecutor: executor });
  assert.equal(result.ok, false); assert.deepEqual(maxima, [18, 17]); assert.equal(calls, 7);
  let turns = 0; const exhausted = await runBoundedAgent({ ...request, maxTotalTokens: 3 }, { provider: { async complete() { turns++; return call(); } }, toolExecutor: executor }); assert.equal(exhausted.ok, false); if (!exhausted.ok) assert.equal(exhausted.code, 'AGENT_TOKEN_BUDGET_EXCEEDED'); assert.equal(turns, 1);
  const tooHigh = await runBoundedAgent({ ...request, maxToolCallsPerTurn: 17 }, { provider: { async complete() { throw new Error('unexpected'); } }, toolExecutor: executor }); assert.equal(tooHigh.ok, false);
});

test('encoded and nested approval routes fail closed', async () => {
  const f = await connectFixture();
  try { for (const value of ['/v1//x/../actions/a/approve', '/v1/actions/a/%2561pprove', '%2525252561', 'https://example.test/?next=%2Fv1%2Fx%2F..%2Factions%2Fa%2Fapprove', '/v1/actions/a/%EF%BD%81pprove', '/v1/actions/a/ap\u200bprove', '/v1/kill%E2%80%8B-switch']) await assert.rejects(f.executor.callTool(ctx, { name: 'lookup', arguments: { [value]: 'value' } }, new AbortController().signal), (e: unknown) => e instanceof AgentError && e.code === 'AGENT_SELF_APPROVAL_BLOCKED'); } finally { await close(f.server); }
});

test('provider rejects oversized tool lists and preserves supplied nonreserved headers', async () => {
  const provider = new OpenAiCompatibleProvider({ baseUrl: 'https://example.com', extraHeaders: { 'x-custom': 'ok' }, fetch: async (_url, init) => { assert.equal(new Headers(init?.headers).get('x-custom'), 'ok'); return Response.json({ choices: [{ message: { tool_calls: Array.from({ length: 65 }, (_, i) => ({ id: String(i), function: { name: 'lookup', arguments: '{}' } })) }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 0, completion_tokens: 0 } }); } });
  await assert.rejects(provider.complete({ model: 'm', messages: [], tools: [] }, new AbortController().signal));
});

test('unsafe governed results seal unknown, never succeeded', async () => {
  const write = { ...descriptor, annotations: { ...descriptor.annotations!, readOnlyHint: false } }; const statuses: string[] = [];
  const executor = new ConnectMcpToolExecutor({ baseUrl: 'https://connect.example', tokenResolver: () => 'token', warrantVerifier: async () => ({ ok: true, actionId: 'a' }), completeAction: async p => { statuses.push(p.status); }, fetch: async (_url, init) => { const method = JSON.parse(String(init?.body)).method; return new Response(method === 'tools/list' ? JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [write] } }) : '{"jsonrpc":"2.0","id":1,"result":{"__proto__":{"poisoned":true}}}'); } });
  await assert.rejects(executor.callTool({ ...ctx, allowGovernedWrites: true, schemaHashes: { lookup: computeToolDigest(write) }, warrant: { actionId: 'a', warrantToken: 't', orgId: 'org1', tool: 'lookup', expiresAt: Date.now() + 10_000 } }, { name: 'lookup', arguments: {} }, new AbortController().signal)); assert.deepEqual(statuses, ['unknown']);
});

test('a governed write stopped after verification but before dispatch is never sealed unknown', async () => {
  const write = { ...descriptor, annotations: { ...descriptor.annotations!, readOnlyHint: false } };
  const pin = computeToolDigest(write);
  const governedCtx = () => ({ ...ctx, allowGovernedWrites: true, schemaHashes: { lookup: pin }, warrant: { actionId: 'a', warrantToken: 't', orgId: 'org1', tool: 'lookup', expiresAt: Date.now() + 10_000 } });
  const harness = (onVerified?: () => void, failDispatch = false) => {
    const statuses: string[] = []; const methods: string[] = []; let verifies = 0;
    const executor = new ConnectMcpToolExecutor({
      baseUrl: 'https://connect.example', tokenResolver: () => 'token',
      warrantVerifier: async () => { verifies++; onVerified?.(); return { ok: true, actionId: 'a' }; },
      completeAction: async p => { statuses.push(p.status); },
      fetch: async (_url, init) => {
        const method = JSON.parse(String(init?.body)).method; methods.push(method);
        if (method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: 1, result: { tools: [write] } });
        if (failDispatch) throw new Error('connection reset');
        return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'written' }] } });
      },
    });
    return { executor, statuses, methods, verifies: () => verifies };
  };

  const rejected = harness();
  await assert.rejects(
    rejected.executor.callTool(governedCtx(), { name: 'lookup', arguments: {} }, new AbortController().signal, () => { throw new AgentError('AGENT_TIMEOUT', 'refused before dispatch'); }),
    (e: unknown) => e instanceof AgentError && e.code === 'AGENT_TIMEOUT',
  );
  assert.equal(rejected.verifies(), 1);
  assert.deepEqual(rejected.methods, ['tools/list']);
  assert.deepEqual(rejected.statuses, []);

  const controller = new AbortController(); let announced = 0;
  const aborted = harness(() => controller.abort());
  await assert.rejects(
    aborted.executor.callTool(governedCtx(), { name: 'lookup', arguments: {} }, controller.signal, () => { announced++; }),
    (e: unknown) => e instanceof AgentError && e.code === 'AGENT_TIMEOUT',
  );
  assert.equal(aborted.verifies(), 1);
  assert.equal(announced, 0);
  assert.deepEqual(aborted.methods, ['tools/list']);
  assert.deepEqual(aborted.statuses, []);

  const dropped = harness(undefined, true); let dispatches = 0;
  await assert.rejects(dropped.executor.callTool(governedCtx(), { name: 'lookup', arguments: {} }, new AbortController().signal, () => { dispatches++; }));
  assert.equal(dispatches, 1);
  assert.deepEqual(dropped.methods, ['tools/list', 'tools/call']);
  assert.deepEqual(dropped.statuses, ['unknown']);

  const delivered = harness();
  const result = await delivered.executor.callTool(governedCtx(), { name: 'lookup', arguments: {} }, new AbortController().signal);
  assert.equal(result.ledgerSealed, 'succeeded');
  assert.deepEqual(delivered.statuses, ['succeeded']);
});

test('OTLP refuses oversized individual spans and cancels failed responses', async () => {
  let calls = 0; let cancellations = 0; let errors = 0; const exporter = new OtlpHttpJsonExporter({ endpoint: 'https://collector.example', onError: () => { errors++; }, fetch: async () => { calls++; return new Response(new ReadableStream({ cancel() { cancellations++; } }), { status: 500 }); } });
  const span = { traceId: '1'.repeat(32), spanId: '2'.repeat(16), name: 'test', startTimeUnixNano: '1', endTimeUnixNano: '2', attributes: { text: 'a'.repeat(1024 * 1024) } };
  await exporter.export([span]); assert.equal(calls, 0); await exporter.export([{ ...span, attributes: {} }]); assert.equal(calls, 1); assert.equal(cancellations, 1); assert.equal(errors, 1);
});

test('an aborted signal stops the bounded agent before the next provider turn or tool dispatch', async () => {
  const invoked: string[] = [];
  let providerCalls = 0;
  const pendingTool = new AbortController();
  let toolStarted = (): void => {};
  const started = new Promise<void>(resolve => { toolStarted = resolve; });
  let toolSignal: AbortSignal | undefined;
  const provider: AgentModelProvider = {
    async complete() {
      providerCalls += 1;
      return { toolCalls: [{ id: 'a', name: 'lookup', arguments: {} }, { id: 'b', name: 'lookup', arguments: { next: true } }], usage: { inputTokens: 2, outputTokens: 1 }, finishReason: 'tool_calls' as const };
    },
  };
  const toolExecutor = {
    async listTools() { return [descriptor]; },
    async callTool(_context: unknown, toolCall: { name: string }, signal: AbortSignal) {
      invoked.push(toolCall.name);
      toolSignal = signal;
      toolStarted();
      return await new Promise<{ content: string }>(() => {});
    },
  };
  const running = runBoundedAgent({ ...request, timeoutMs: 30_000 }, { provider, toolExecutor }, { signal: pendingTool.signal });
  await started;
  assert.equal(toolSignal?.aborted, false);
  pendingTool.abort();
  const stopped = await running;
  assert.equal(toolSignal?.aborted, true);
  assert.equal(stopped.ok, false);
  if (!stopped.ok) assert.equal(stopped.code, 'AGENT_TIMEOUT');
  assert.equal(providerCalls, 1);
  assert.deepEqual(invoked, ['lookup']);

  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  let neverCalled = 0;
  const neverStarted = await runBoundedAgent(request, { provider: { async complete() { neverCalled += 1; return call(); } }, toolExecutor: noTools }, { signal: alreadyAborted.signal });
  assert.equal(neverStarted.ok, false);
  if (!neverStarted.ok) assert.equal(neverStarted.code, 'AGENT_TIMEOUT');
  assert.equal(neverCalled, 0);
});

test('closing the HTTP connection stops a legacy bounded agent before it executes a tool', async () => {
  const secret = 'internal-secret';
  const nowSec = 1_800_000_000;
  const path = '/activities/agent.run';
  const invoked: string[] = [];
  let providerCalls = 0;
  let providerSignal: AbortSignal | undefined;
  let providerStarted = (): void => {};
  const started = new Promise<void>(resolve => { providerStarted = resolve; });
  let releaseProvider = (): void => {};
  const released = new Promise<void>(resolve => { releaseProvider = resolve; });
  let runFinished = (): void => {};
  const finished = new Promise<void>(resolve => { runFinished = resolve; });
  let socketClosed = (): void => {};
  const disconnected = new Promise<void>(resolve => { socketClosed = resolve; });
  const provider: AgentModelProvider = {
    async complete(_turn, signal) {
      providerCalls += 1;
      providerSignal = signal;
      providerStarted();
      await released;
      return call();
    },
  };
  const toolExecutor = {
    async listTools() { return [descriptor]; },
    async callTool(_context: unknown, toolCall: { name: string }) { invoked.push(toolCall.name); return { content: 'found' }; },
  };
  const server = createAgentActivityServer({ internalAuthSecret: secret, nowSec, deps: { provider, toolExecutor, otelExporter: { export: () => runFinished() } } });
  server.on('connection', socket => socket.on('close', () => socketClosed()));
  const url = new URL(await listen(server));
  const body = JSON.stringify({ ...request, timeoutMs: 30_000 });
  try {
    const client = http.request({ host: url.hostname, port: url.port, path, method: 'POST', headers: { 'x-archway-internal-signature': signInternalRequest('POST', path, body, secret, nowSec), 'x-archway-org-id': 'org1', 'content-length': Buffer.byteLength(body) } });
    client.on('error', () => {});
    client.end(body);
    await started;
    assert.equal(providerSignal?.aborted, false);
    client.destroy();
    await disconnected;
    await new Promise<void>(resolve => setImmediate(resolve));
    const abortedOnDisconnect = providerSignal?.aborted;
    releaseProvider();
    await finished;
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(abortedOnDisconnect, true);
    assert.equal(providerCalls, 1);
    assert.deepEqual(invoked, []);
  } finally {
    releaseProvider();
    await close(server);
  }
});

test('ConnectMcpToolExecutor preserves prefixed MCP URL paths for both tools/list and tools/call (V25-P2-02)', async () => {
  const cases = [
    { input: 'https://app.example.com/commerce-mcp/api/mcp', expectedPath: '/commerce-mcp/api/mcp' },
    { input: 'https://app.example.com/commerce-mcp/api/mcp/', expectedPath: '/commerce-mcp/api/mcp' },
    { input: 'https://app.example.com/commerce-mcp', expectedPath: '/commerce-mcp/api/mcp' },
    { input: 'https://app.example.com/commerce-mcp/', expectedPath: '/commerce-mcp/api/mcp' },
    { input: 'https://app.example.com/commerce-mcp/api', expectedPath: '/commerce-mcp/api/mcp' },
    { input: 'https://app.example.com/custom/mcp?token=strip#frag', expectedPath: '/custom/mcp' },
    { input: 'https://app.example.com', expectedPath: '/api/mcp' },
    { input: 'https://app.example.com/', expectedPath: '/api/mcp' },
  ];

  for (const { input, expectedPath } of cases) {
    const seen: Array<{ pathname: string; search: string; hash: string; method: string }> = [];
    const executor = new ConnectMcpToolExecutor({
      baseUrl: input,
      tokenResolver: () => 'profile-token',
      fetch: async (rawUrl, init) => {
        const u = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl));
        const body = JSON.parse(String(init?.body ?? '{}')) as { method: string; id: number };
        seen.push({ pathname: u.pathname, search: u.search, hash: u.hash, method: body.method });
        return Response.json({
          jsonrpc: '2.0',
          id: body.id,
          result: body.method === 'tools/list'
            ? { tools: [descriptor] }
            : { content: [{ type: 'text', text: 'ok-prefixed' }] },
        });
      },
    });
    const tools = await executor.listTools(ctx, new AbortController().signal);
    assert.equal(tools.length, 1, input);
    const callRes = await executor.callTool(ctx, { name: 'lookup', arguments: {} }, new AbortController().signal);
    assert.equal(callRes.content, 'ok-prefixed', input);
    assert.deepEqual(
      seen,
      [
        { pathname: expectedPath, search: '', hash: '', method: 'tools/list' },
        { pathname: expectedPath, search: '', hash: '', method: 'tools/call' },
      ],
      `unexpected paths for ${input}`,
    );
  }
});

test('V28-P2-01: runBoundedAgent enforces identical acceptance/rejection matrix across all 8 optional bounds and instructions', async () => {
  let providerCalls = 0;
  const provider: AgentModelProvider = {
    system: 'test',
    defaultModel: 'default-model',
    async complete() {
      providerCalls += 1;
      return finish();
    },
  };

  for (const [label, overrides] of [
    ['min bounds', { maxTotalTokens: 100, maxOutputTokens: 1, maxToolOutputBytes: 1, maxToolCallsPerTurn: 1, temperature: 0, model: 'gpt-4o-mini', preloadToolSchemas: false, toolResultSecretPolicy: 'redact' as const }],
    ['max bounds', { maxTotalTokens: 250_000, maxOutputTokens: 250_000, maxToolOutputBytes: 524_288, maxToolCallsPerTurn: 16, temperature: 2, model: '\u0085', preloadToolSchemas: true, toolResultSecretPolicy: 'fail_closed' as const }],
  ] as Array<[string, Partial<AgentRunRequest>]>) {
    const res = await runBoundedAgent({ ...request, ...overrides }, { provider, toolExecutor: noTools });
    assert.equal(res.ok, true, `${label}: ${res.ok ? 'ok' : `${res.code}: ${res.message}`}`);
  }

  const callsBeforeRejects = providerCalls;
  for (const [label, overrides] of [
    ['maxTotalTokens 0', { maxTotalTokens: 0 }],
    ['maxTotalTokens 250001', { maxTotalTokens: 250_001 }],
    ['maxTotalTokens float', { maxTotalTokens: 1.5 }],
    ['maxOutputTokens 0', { maxOutputTokens: 0 }],
    ['maxOutputTokens 250001', { maxOutputTokens: 250_001 }],
    ['maxToolOutputBytes 0', { maxToolOutputBytes: 0 }],
    ['maxToolOutputBytes 524289', { maxToolOutputBytes: 524_289 }],
    ['maxToolCallsPerTurn 0', { maxToolCallsPerTurn: 0 }],
    ['maxToolCallsPerTurn 17', { maxToolCallsPerTurn: 17 }],
    ['temperature -0.1', { temperature: -0.1 }],
    ['temperature 3', { temperature: 3 }],
    ['temperature NaN', { temperature: Number.NaN }],
    ['model blank', { model: '   ' }],
    ['model BOM', { model: '\uFEFF' }],
    ['preloadToolSchemas string', { preloadToolSchemas: 'true' as unknown as boolean }],
    ['toolResultSecretPolicy xxx', { toolResultSecretPolicy: 'xxx' as unknown as 'redact' }],
    ['instructions blank', { instructions: '   ' }],
    ['instructions BOM', { instructions: '\uFEFF' }],
    ['instructions number', { instructions: 42 as unknown as string }],
  ] as Array<[string, Record<string, unknown>]>) {
    const res = await runBoundedAgent({ ...request, ...overrides } as AgentRunRequest, { provider, toolExecutor: noTools });
    assert.equal(res.ok, false, label);
    if (!res.ok) {
      assert.equal(res.code, 'AGENT_MODEL_ERROR', label);
      assert.equal(res.usage.steps, 0, label);
    }
  }
  assert.equal(providerCalls, callsBeforeRejects, 'rejected agent requests must make 0 provider calls');
});
