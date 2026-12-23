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
