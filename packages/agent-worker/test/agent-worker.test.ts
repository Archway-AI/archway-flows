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
  try { const result = await runBoundedAgent(request, { provider, toolExecutor: f.executor, otelExporter: exporter }); assert.equal(result.ok, true); assert.deepEqual(f.methods, ['tools/list', 'tools/call']); assert.equal(f.calls[1].headers['x-archway-org-id'], 'org1'); assert.equal(f.calls[1].headers['x-archway-connect-profile'], 'profile'); const spans = exporter.getSpans(); assert.deepEqual(spans.map(s => s.name), ['flows.agent.run', 'gen_ai.chat', 'gen_ai.execute_tool', 'gen_ai.chat']); assert.match(result.traceId, /^[a-f0-9]{32}$/); assert.equal(spans[0]!.status?.code, 1); assert.equal(spans[0]!.attributes['gen_ai.usage.input_tokens'], 4); assert.equal(spans[0]!.attributes['gen_ai.usage.output_tokens'], 2); assert.equal(spans[0]!.attributes['archway.agent.steps'], 2); for (const span of spans.slice(1)) { assert.equal(span.traceId, result.traceId); assert.equal(span.parentSpanId, spans[0]!.spanId); assert.match(span.spanId, /^[a-f0-9]{16}$/); assert.equal(span.attributes['archway.org_id'], 'org1'); assert.equal(span.attributes['gen_ai.request.model'], 'test-model'); } assert.equal(spans[2]!.attributes['gen_ai.tool.name'], 'lookup'); assert.deepEqual(spans[1]!.attributes['gen_ai.response.finish_reasons'], ['tool_calls']); } finally { await close(f.server); }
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
    await governed.callTool({ ...ctx, allowGovernedWrites: true, warrant: { actionId: 'action1', orgId: 'org1' } }, { name: 'lookup', arguments: {} }, signal);
    assert.deepEqual(completions, ['succeeded']); assert.equal(f.calls.at(-1).params._meta.idempotencyKey, 'action1'); assert.equal(f.calls.at(-1).headers['idempotency-key'], 'action1');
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
