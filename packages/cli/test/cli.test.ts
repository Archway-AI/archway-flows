import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { runCli, type CliIo } from '../dist/index.js';

const example = fileURLToPath(new URL('../../../examples/commerce-order-review.flow.json', import.meta.url));
let dir = '';
before(async () => { dir = await mkdtemp(join(tmpdir(), 'flows-cli-')); });
after(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

function capture() {
  let stdout = '';
  let stderr = '';
  const io: CliIo = {
    stdout: text => { stdout += text; },
    stderr: text => { stderr += text; },
    env: {},
  };
  return { io, out: () => stdout, err: () => stderr };
}

test('validate accepts the example and rejects an invalid flow', async () => {
  const valid = capture();
  assert.equal(await runCli(['validate', example], valid.io), 0);
  assert.deepEqual(JSON.parse(valid.out()), { ok: true, findings: [] });
  const path = join(dir, 'invalid.json');
  await writeFile(path, JSON.stringify({ schema: 'archway.flows.definition.v1', nodes: [] }));
  const invalid = capture();
  assert.equal(await runCli(['validate', path], invalid.io), 1);
  assert.equal(JSON.parse(invalid.out()).ok, false);
});

test('init prints a valid starter and does not overwrite an existing file', async () => {
  const printed = capture();
  assert.equal(await runCli(['init', '--stdout'], printed.io), 0);
  const pack = JSON.parse(printed.out());
  assert.equal(pack.schema, 'archway.flows.config.v1');
  const path = join(dir, 'starter.json');
  assert.equal(await runCli(['init', path], capture().io), 0);
  assert.equal(await runCli(['validate', path], capture().io), 0);
  assert.equal(await runCli(['init', path], capture().io), 1);
});

test('HTTP commands send options, tokens, packs and report API failures', async () => {
  const seen: Array<{ method: string | undefined; path: string | undefined; auth: string | undefined; body: unknown }> = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString();
    seen.push({ method: req.method, path: req.url, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : null });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/config/apply' && seen.length === 4) {
      res.statusCode = 409;
      res.end(JSON.stringify({ ok: false, code: 'REVISION_CONFLICT' }));
    } else res.end(JSON.stringify({ ok: true, before_revision: 'cfg_current', plan_hash: 'a'.repeat(64), resources: { flows: [] } }));
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolvePromise);
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing server address');
    const api = `http://127.0.0.1:${address.port}`;
    const plan = capture();
    assert.equal(await runCli(['plan', example, '--api', api, '--token', 'abc', '--prune', '--expected-revision', 'cfg_old'], plan.io), 0);
    assert.equal(seen[0]?.method, 'POST');
    assert.equal(seen[0]?.path, '/v1/config/plan');
    assert.equal(seen[0]?.auth, 'Bearer abc');
    assert.deepEqual(Object.keys(seen[0]?.body as object).sort(), ['config', 'dry_run', 'expected_revision', 'prune']);
    const first = seen[0]?.body as { config: { schema: string }; dry_run: boolean; prune: boolean; expected_revision: string };
    assert.equal(first.config.schema, 'archway.flows.config.v1');
    assert.equal(first.dry_run, true);
    assert.equal(first.prune, true);
    assert.equal(first.expected_revision, 'cfg_old');
    assert.equal(await runCli(['apply', example, '--api', api, '--live'], capture().io), 0);
    assert.equal(seen[1]?.path, '/v1/config/plan');
    assert.equal((seen[1]?.body as { dry_run: boolean }).dry_run, true);
    assert.equal(seen[2]?.path, '/v1/config/apply');
    assert.deepEqual({ ...(seen[2]?.body as object), config: undefined }, { config: undefined, dry_run: false, prune: false, expected_revision: 'cfg_current', plan_hash: 'a'.repeat(64) });
    const conflict = capture();
    assert.equal(await runCli(['apply', example, '--api', api], conflict.io), 1);
    assert.equal(JSON.parse(conflict.out()).code, 'REVISION_CONFLICT');
    const output = resolve(dir, 'export.json');
    assert.equal(await runCli(['export', '--api', api, '--out', output], capture().io), 0);
    assert.equal(JSON.parse(await readFile(output, 'utf8')).ok, true);
    assert.equal(await runCli(['runs', '--api', api, '--flow', 'starter-flow', '--limit', '5'], capture().io), 0);
    assert.equal(seen[5]?.path, '/v1/runs?flow=starter-flow&limit=5');
  } finally {
    await new Promise<void>((resolvePromise, reject) => server.close(error => error ? reject(error) : resolvePromise()));
  }
});

test('HTTP command construction works with an injected transport', async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const transport: typeof fetch = async (input, init) => {
    requests.push({ url: String(input), init });
    return new Response(JSON.stringify(requests.length === 3 ? { ok: false, code: 'REVISION_CONFLICT' } : { ok: true, before_revision: 'cfg_current', plan_hash: 'a'.repeat(64) }), {
      status: requests.length === 3 ? 409 : 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const plan = capture();
  plan.io.fetch = transport;
  assert.equal(await runCli(['plan', example, '--api', 'https://example.test', '--token', 'abc', '--prune'], plan.io), 0);
  assert.equal(requests[0]?.url, 'https://example.test/v1/config/plan');
  assert.equal((requests[0]?.init?.headers as Record<string, string>).authorization, 'Bearer abc');
  const payload = JSON.parse(String(requests[0]?.init?.body));
  assert.equal(payload.config.schema, 'archway.flows.config.v1');
  assert.equal(payload.dry_run, true);
  assert.equal(payload.prune, true);
  const apply = capture();
  apply.io.fetch = transport;
  assert.equal(await runCli(['apply', example, '--api', 'https://example.test', '--live'], apply.io), 1);
  assert.equal(JSON.parse(apply.out()).code, 'REVISION_CONFLICT');
  assert.equal(JSON.parse(String(requests[2]?.init?.body)).dry_run, false);
});


test('live apply stops when the plan fails', async () => {
  let calls = 0; const captured = capture();
  captured.io.fetch = async () => { calls++; return new Response(JSON.stringify({ ok: false, code: 'VALIDATION_ERROR' }), { status: 422 }); };
  assert.equal(await runCli(['apply', example, '--api', 'https://example.test', '--live'], captured.io), 1);
  assert.equal(calls, 1);
  assert.equal(JSON.parse(captured.out()).code, 'VALIDATION_ERROR');
});

test('test command simulates estate flows, accepts trigger input, and rejects invalid flows', async () => {
  for (const name of ['commerce-unfulfilled-order-followup', 'reviews-sla-escalation', 'subscriptions-dunning-escalation']) {
    const path = fileURLToPath(new URL(`../../../examples/extensions/${name}.flow.json`, import.meta.url));
    const result = capture();
    assert.equal(await runCli(['test', path, '--dry-run'], result.io), 0);
    assert.equal(JSON.parse(result.out()).executedExternalWrites, 0);
  }
  const flowPath = join(dir, 'sim-flow.json');
  const triggerPath = join(dir, 'trigger.json');
  await writeFile(flowPath, JSON.stringify({ schema: 'archway.flows.definition.v1', slug: 'sim-flow', title: 'Simulation', tenant: { connectProfileSlug: 'store-primary' }, trigger: { id: 'start', type: 'manual' }, nodes: [{ id: 'done', type: 'noop', output: { $expr: 'trigger.name' } }], edges: [{ from: 'start', port: 'out', to: 'done' }] }));
  await writeFile(triggerPath, JSON.stringify({ name: 'Ada' }));
  const result = capture();
  assert.equal(await runCli(['test', flowPath, '--trigger', triggerPath], result.io), 0);
  assert.equal(JSON.parse(result.out()).steps[0].output, 'Ada');
  await writeFile(flowPath, '{}');
  const invalid = capture();
  assert.equal(await runCli(['test', flowPath], invalid.io), 1);
  assert.equal(JSON.parse(invalid.out()).ok, false);
});

test('replay reports policy refusal and supports explicit override', async () => {
  for (const override of [false, true]) {
    const result = capture();
    result.io.fetch = async (url, request) => {
      assert.equal(new URL(url.toString()).pathname, '/v1/runs/run_id/replay');
      assert.deepEqual(JSON.parse(String(request?.body)), { fromNodeId: 'step', ...(override ? { overridePolicy: true } : {}) });
      return Response.json(override ? { ok: true, run_id: 'new-run' } : { ok: false, code: 'REPLAY_NON_IDEMPOTENT_REFUSED' }, { status: override ? 201 : 409 });
    };
    assert.equal(await runCli(['replay', 'run_id', '--from', 'step', '--api', 'http://localhost/', ...(override ? ['--override-policy'] : [])], result.io), override ? 0 : 1);
    assert.equal(JSON.parse(result.out()).ok, override);
    if (!override) assert.match(result.err(), /Replay refused/);
  }
});

test('rejects incompatible or unsupported flags and unsafe replay identifiers before requests', async () => {
  for (const args of [
    ['apply', example, '--dry-run', '--live'], ['init', '--stdout', '--dry-run'],
    ['test', example, '--override-policy'], ['plan', example, '--override-policy'],
    ['replay', '..', '--from', 'step'], ['replay', 'run/id', '--from', 'step'],
  ]) {
    const captured = capture(); let calls = 0;
    captured.io.fetch = async () => { calls++; return Response.json({ ok: true }); };
    assert.equal(await runCli([...args, '--api', 'https://example.test'], captured.io), 1);
    assert.notEqual(captured.err(), '');
    assert.equal(calls, 0);
  }
});

test('HTTP errors preserve status and plain-text response for normal and plan requests', async () => {
  for (const args of [['runs'], ['apply', example, '--live']]) {
    const captured = capture();
    captured.io.fetch = async () => new Response('service unavailable', { status: 503 });
    assert.equal(await runCli([...args, '--api', 'https://example.test'], captured.io), 1);
    assert.match(captured.out() + captured.err(), /503/);
    assert.match(captured.out() + captured.err(), /service unavailable/);
  }
});

test('import-n8n converts an n8n workflow file into a validated Archway Flow JSON', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'flows-cli-n8n-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const inputPath = join(dir, 'sample.n8n.json');
  const outPath = join(dir, 'converted.flow.json');
  await writeFile(inputPath, JSON.stringify({
    name: 'Stripe Failed Payment Alert',
    nodes: [
      { name: 'Stripe', type: 'n8n-nodes-base.stripeTrigger', parameters: {}, position: [0, 0] },
      { name: 'Done', type: 'n8n-nodes-base.noOp', parameters: {}, position: [200, 0] },
    ],
    connections: { Stripe: { main: [[{ node: 'Done', type: 'main', index: 0 }]] } },
  }));
  const captured = capture();
  assert.equal(await runCli(['import-n8n', inputPath, '--out', outPath, '--slug', 'stripe-alert', '--profile', 'billing'], captured.io), 0);
  const summary = JSON.parse(captured.out()) as { ok: boolean; out: string; report: { validation: { ok: boolean } } };
  assert.equal(summary.ok, true);
  assert.equal(summary.out, outPath);
  assert.equal(summary.report.validation.ok, true);
  const written = JSON.parse(await readFile(outPath, 'utf8')) as { slug: string; trigger: { provider: string }; tenant: { connectProfileSlug: string } };
  assert.equal(written.slug, 'stripe-alert');
  assert.equal(written.trigger.provider, 'stripe');
  assert.equal(written.tenant.connectProfileSlug, 'billing');
});

test('agent CLI commands support discover-tools, trigger, watch, mint-token, and approvals', async () => {
  const payloadPath = join(dir, 'trigger-payload.json');
  await writeFile(payloadPath, JSON.stringify({ orderId: 'ord_99' }));

  const requests: Array<{ url: string; method?: string; headers?: Record<string, string>; body?: string }> = [];
  const transport: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = typeof init?.body === 'string' ? init.body : undefined;
    requests.push({ url, method: init?.method, headers, body });

    if (url.includes('/v1/connect/tools')) {
      return Response.json({ ok: true, profile: 'store-primary', tools: [{ name: 'shopify.get_order' }] });
    }
    if (url.endsWith('/v1/mcp/agent')) {
      const rpc = JSON.parse(body ?? '{}') as { params?: { arguments?: { mode?: string } } };
      if (rpc.params?.arguments?.mode === 'async') {
        return Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: { isError: false, structuredContent: { ok: true, asyncAccepted: true, runRecordId: 'run_42' } },
        });
      }
      return Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: { isError: true, structuredContent: { ok: false, error: 'not_found' } },
      });
    }
    if (url.includes('/v1/runs/run_42/stream')) {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('event: snapshot\ndata: {"run":{"id":"run_42","status":"running"},"steps":[]}\n\n'));
          controller.enqueue(encoder.encode('event: step\ndata: {"node_id":"step_1","status":"succeeded"}\n\n'));
          controller.enqueue(encoder.encode('event: done\ndata: {"run":{"id":"run_42","status":"succeeded"},"reason":"terminal"}\n\n'));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (url.includes('/v1/flows/crm-intake/form-token')) {
      return Response.json({ ok: true, token: `flf_${'X'.repeat(32)}`, ingress_path: `/v1/ingress/forms/flf_${'X'.repeat(32)}` }, { status: 201 });
    }
    if (url.includes('/v1/runs?status=waiting_approval')) {
      return Response.json({ ok: true, runs: [{ id: 'run_wait_1', status: 'waiting_approval' }] });
    }
    return Response.json({ ok: false, error: 'unexpected' }, { status: 404 });
  };

  const disc = capture();
  disc.io.fetch = transport;
  assert.equal(await runCli(['discover-tools', '--profile', 'store-primary', '--refresh', '--api', 'https://example.test', '--token', 'tok'], disc.io), 0);
  assert.equal(requests[0]?.url, 'https://example.test/v1/connect/tools?profile=store-primary&refresh=true');
  assert.equal(JSON.parse(disc.out()).tools[0].name, 'shopify.get_order');

  const trigAsync = capture();
  trigAsync.io.fetch = transport;
  assert.equal(
    await runCli(
      ['trigger', 'lookup-order', '--payload', payloadPath, '--mode', 'async', '--idempotency-key', 'idem_cli_1', '--wait-timeout-ms', '5000', '--api', 'https://example.test', '--token', 'tok'],
      trigAsync.io,
    ),
    0,
  );
  const trigReqBody = JSON.parse(requests[1]?.body ?? '{}');
  assert.equal(trigReqBody.params.name, 'archway_flows_trigger_run');
  assert.deepEqual(trigReqBody.params.arguments, {
    slug: 'lookup-order',
    payload: { orderId: 'ord_99' },
    mode: 'async',
    idempotencyKey: 'idem_cli_1',
    waitTimeoutMs: 5000,
  });
  assert.equal(JSON.parse(trigAsync.out()).runRecordId, 'run_42');

  const trigErr = capture();
  trigErr.io.fetch = transport;
  assert.equal(await runCli(['trigger', 'missing-flow', '--mode', 'sync', '--api', 'https://example.test'], trigErr.io), 1);
  assert.equal(JSON.parse(trigErr.out()).error, 'not_found');

  const trigTextOnlyErr = capture();
  trigTextOnlyErr.io.fetch = async () =>
    Response.json({
      jsonrpc: '2.0',
      id: 1,
      result: { isError: true, content: [{ type: 'text', text: 'Tool output was rejected.' }] },
    });
  assert.equal(await runCli(['trigger', 'lookup-order', '--mode', 'sync', '--api', 'https://example.test'], trigTextOnlyErr.io), 1);
  assert.equal(JSON.parse(trigTextOnlyErr.out()).isError, true);

  for (const malformed of [
    {},
    null,
    { jsonrpc: '2.0', id: 1 },
    { jsonrpc: '2.0', id: 1, result: {} },
    { jsonrpc: '2.0', id: 1, result: { structuredContent: {} } },
    { jsonrpc: '2.0', id: 1, result: { isError: false, structuredContent: { ok: true, asyncAccepted: true, status: 'pending', runRecordId: 'run_pending' } } },
    { jsonrpc: '2.0', id: 1, result: { isError: false, structuredContent: { ok: false, runRecordId: 'run_rejected' } } },
  ]) {
    const trigMalformed = capture();
    trigMalformed.io.fetch = async () => Response.json(malformed, { status: 200 });
    assert.equal(await runCli(['trigger', 'lookup-order', '--mode', 'sync', '--api', 'https://example.test'], trigMalformed.io), 1);
  }

  const watched = capture();
  watched.io.fetch = transport;
  assert.equal(await runCli(['watch', 'run_42', '--api', 'https://example.test', '--token', 'tok'], watched.io), 0);
  const watchLines = watched.out().trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(watchLines.map(x => x.event), ['snapshot', 'step', 'done']);
  assert.equal(watchLines[2].data.run.status, 'succeeded');

  let watchCalls = 0;
  const watchReconnect = capture();
  watchReconnect.io.fetch = async () => {
    watchCalls += 1;
    const encoder = new TextEncoder();
    const body = watchCalls === 1
      ? 'event: snapshot\ndata: {"run":{"id":"run_43","status":"running"},"steps":[]}\n\nevent: done\ndata: {"reason":"timeout"}\n\n'
      : 'event: done\ndata: {"run":{"id":"run_43","status":"succeeded"},"reason":"terminal"}\n\n';
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(body));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  assert.equal(await runCli(['watch', 'run_43', '--api', 'https://example.test'], watchReconnect.io), 0);
  assert.equal(watchCalls, 2);

  let shutdownWatchCalls = 0;
  const watchShutdownReconnect = capture();
  watchShutdownReconnect.io.fetch = async () => {
    shutdownWatchCalls += 1;
    const encoder = new TextEncoder();
    const body = shutdownWatchCalls === 1
      ? 'event: snapshot\ndata: {"run":{"id":"run_43s","status":"running"},"steps":[]}\n\nevent: done\ndata: {"reason":"server_shutdown"}\n\n'
      : 'event: done\ndata: {"run":{"id":"run_43s","status":"succeeded"},"reason":"terminal"}\n\n';
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(body));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  assert.equal(await runCli(['watch', 'run_43s', '--api', 'https://example.test'], watchShutdownReconnect.io), 0);
  assert.equal(shutdownWatchCalls, 2);

  const watchTerminalOverflow = capture();
  watchTerminalOverflow.io.fetch = async () => {
    const encoder = new TextEncoder();
    const body =
      'event: snapshot\ndata: {"run":{"id":"run_43t","status":"succeeded"},"steps":[]}\n\n' +
      'event: step\ndata: {"node_id":"overflow_1","status":"succeeded"}\n\n' +
      'event: done\ndata: {"run":{"id":"run_43t","status":"succeeded"},"reason":"terminal"}\n\n';
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(body));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  assert.equal(await runCli(['watch', 'run_43t', '--api', 'https://example.test'], watchTerminalOverflow.io), 0);
  const overflowEvents = watchTerminalOverflow.out().trim().split('\n').map(line => JSON.parse(line).event);
  assert.deepEqual(overflowEvents, ['snapshot', 'step', 'done']);

  let truncatedWatchCalls = 0;
  const watchTruncatedAfterTerminalSnapshot = capture();
  watchTruncatedAfterTerminalSnapshot.io.fetch = async () => {
    truncatedWatchCalls += 1;
    const encoder = new TextEncoder();
    const body = truncatedWatchCalls === 1
      ? 'event: snapshot\ndata: {"run":{"id":"run_43u","status":"succeeded"},"steps":[]}\n\n'
      : 'event: snapshot\ndata: {"run":{"id":"run_43u","status":"succeeded"},"steps":[]}\n\n' +
        'event: step\ndata: {"node_id":"overflow_after_reconnect","status":"succeeded"}\n\n' +
        'event: done\ndata: {"run":{"id":"run_43u","status":"succeeded"},"reason":"terminal"}\n\n';
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(body));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  assert.equal(await runCli(['watch', 'run_43u', '--api', 'https://example.test'], watchTruncatedAfterTerminalSnapshot.io), 0);
  assert.equal(truncatedWatchCalls, 2);

  let streamErrWatchCalls = 0;
  const watchStreamErrorReconnect = capture();
  watchStreamErrorReconnect.io.fetch = async () => {
    streamErrWatchCalls += 1;
    const encoder = new TextEncoder();
    const body = streamErrWatchCalls === 1
      ? 'event: stream_error\ndata: {"error":"transient_db_glitch"}\n\n'
      : 'event: done\ndata: {"run":{"id":"run_43e","status":"succeeded"},"reason":"terminal"}\n\n';
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(body));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  assert.equal(await runCli(['watch', 'run_43e', '--api', 'https://example.test'], watchStreamErrorReconnect.io), 0);
  assert.equal(streamErrWatchCalls, 2);

  for (const badSse of [
    'event: stream_error\ndata: {"error":"db_down"}\n\n',
    'event: done\ndata: {"reason":"not_found"}\n\n',
    'event: done\ndata: {"run":{"id":"run_44","status":"failed"},"reason":"terminal"}\n\n',
    'event: done\ndata: {"run":{"id":"run_44","status":"cancelled"},"reason":"terminal"}\n\n',
    'event: snapshot\ndata: {"run":{"id":"run_44","status":"running"},"steps":[]}\n\n',
    'event: snapshot\ndata: {"run":{"id":"run_44","status":"succeeded"},"steps":[]}\n\n',
  ]) {
    const watchFail = capture();
    watchFail.io.fetch = async () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(badSse));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    assert.equal(await runCli(['watch', 'run_44', '--api', 'https://example.test'], watchFail.io), 1, badSse);
  }

  const watchErr = capture();
  watchErr.io.fetch = async () => { throw new Error('socket hang up'); };
  assert.equal(await runCli(['watch', 'run_44', '--api', 'https://example.test'], watchErr.io), 1);
  assert.match(watchErr.err(), /socket hang up/);

  const minted = capture();
  minted.io.fetch = transport;
  assert.equal(
    await runCli(['mint-token', 'crm-intake', '--kind', 'form', '--secret-ref', 'env:FORM_SECRET', '--api', 'https://example.test'], minted.io),
    0,
  );
  assert.deepEqual(JSON.parse(requests[4]?.body ?? '{}'), { webhook_secret_ref: 'env:FORM_SECRET' });
  assert.match(JSON.parse(minted.out()).token, /^flf_/);

  const approvals = capture();
  approvals.io.fetch = transport;
  assert.equal(
    await runCli(['approvals', '--flow', 'crm-intake', '--limit', '10', '--api', 'https://example.test'], approvals.io),
    0,
  );
  assert.equal(requests[5]?.url, 'https://example.test/v1/runs?status=waiting_approval&flow=crm-intake&limit=10');
  assert.equal(JSON.parse(approvals.out()).runs[0].id, 'run_wait_1');

  for (const badArgs of [
    ['discover-tools', '--profile', 'BAD PROFILE'],
    ['runs', '--refresh'],
    ['trigger', 'lookup-order', '--mode', 'bogus'],
    ['trigger', 'lookup-order', '--wait-timeout-ms', '999999'],
    ['watch', '../etc/passwd'],
    ['mint-token', 'crm-intake', '--kind', 'ssh'],
    ['mint-token', 'crm-intake', '--idempotency-key', 'k1'],
    ['approvals', '--limit', '0'],
  ]) {
    const cap = capture();
    cap.io.fetch = async () => { throw new Error('should not be called'); };
    assert.equal(await runCli([...badArgs, '--api', 'https://example.test'], cap.io), 1, JSON.stringify(badArgs));
    assert.notEqual(cap.err(), '');
  }
});
