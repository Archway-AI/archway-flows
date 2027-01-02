import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { PureTsFlowValidator, importN8nWorkflow, simulateFlowDryRun } from '@archwayai/flows-config';
import { computeSimulationVerificationSummary, exportTop25ConnectTools } from '@archwayai/flows-extensions';
import { buildDryRunProvenance, parseJsonPreservingUnsafeIds, runCli, type CliIo, type DryRunProvenanceSummary, type N8nImportOptionsWithDescriptors } from '../dist/index.js';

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
    const parsed = JSON.parse(result.out()) as {
      executedExternalWrites: number;
      simulatedDecisionPathVerified: boolean;
      businessOutcomeVerified: boolean;
      liveProviderVerified: boolean;
    };
    assert.equal(parsed.executedExternalWrites, 0);
    assert.equal(parsed.liveProviderVerified, false);
    assert.equal(parsed.simulatedDecisionPathVerified, parsed.businessOutcomeVerified);
  }
  const flowPath = join(dir, 'sim-flow.json');
  const triggerPath = join(dir, 'trigger.json');
  await writeFile(flowPath, JSON.stringify({ schema: 'archway.flows.definition.v1', slug: 'sim-flow', title: 'Simulation', tenant: { connectProfileSlug: 'store-primary' }, trigger: { id: 'start', type: 'manual' }, nodes: [{ id: 'done', type: 'noop', output: { $expr: 'trigger.name' } }], edges: [{ from: 'start', port: 'out', to: 'done' }] }));
  await writeFile(triggerPath, JSON.stringify({ name: 'Ada' }));
  const result = capture();
  assert.equal(await runCli(['test', flowPath, '--trigger', triggerPath], result.io), 0);
  const simOut = JSON.parse(result.out()) as {
    steps: Array<{ output: unknown }>;
    simulatedDecisionPathVerified: boolean;
    businessOutcomeVerified: boolean;
    liveProviderVerified: boolean;
  };
  assert.equal(simOut.steps[0]?.output, 'Ada');
  assert.equal(simOut.simulatedDecisionPathVerified, true);
  assert.equal(simOut.businessOutcomeVerified, true);
  assert.equal(simOut.liveProviderVerified, false);
  await writeFile(flowPath, '{}');
  const invalid = capture();
  assert.equal(await runCli(['test', flowPath], invalid.io), 1);
  const invalidOut = JSON.parse(invalid.out()) as {
    ok: boolean;
    simulatedDecisionPathVerified: boolean;
    businessOutcomeVerified: boolean;
    liveProviderVerified: boolean;
  };
  assert.equal(invalidOut.ok, false);
  assert.equal(invalidOut.simulatedDecisionPathVerified, false);
  assert.equal(invalidOut.businessOutcomeVerified, false);
  assert.equal(invalidOut.liveProviderVerified, false);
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

test('import-n8n wires bundled TOP25_CONNECTOR_PACK toolDescriptors by default and supports --descriptors overrides', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'flows-cli-n8n-desc-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const inputPath = join(dir, 'slack-order.n8n.json');
  await writeFile(inputPath, JSON.stringify({
    name: 'Order Alert',
    nodes: [
      { name: 'Webhook', type: 'n8n-nodes-base.webhook', parameters: { path: 'order-alert', httpMethod: 'POST' }, position: [0, 0] },
      { name: 'Slack', type: 'n8n-nodes-base.slack', parameters: { channel: '#ops', text: 'New order' }, position: [220, 0] },
    ],
    connections: { Webhook: { main: [[{ node: 'Slack', type: 'main', index: 0 }]] } },
  }));

  // Default run passes the full bundled TOP25_CONNECTOR_PACK descriptor Map cleanly to importN8nWorkflow.
  let capturedOptions: N8nImportOptionsWithDescriptors | undefined;
  const withBundled = capture();
  withBundled.io.importN8n = (raw, opts) => {
    capturedOptions = opts;
    return importN8nWorkflow(raw, opts);
  };
  assert.equal(await runCli(['import-n8n', inputPath, '--slug', 'order-alert', '--profile', 'store-primary'], withBundled.io), 0);
  const bundledPayload = JSON.parse(withBundled.out()) as { ok: boolean; definition: { slug: string } };
  assert.equal(bundledPayload.ok, true);
  assert.equal(bundledPayload.definition.slug, 'order-alert');
  assert.ok(capturedOptions?.toolDescriptors instanceof Map);
  const bundledTools = exportTop25ConnectTools();
  assert.equal(capturedOptions.toolDescriptors.size, bundledTools.length);
  const slackBundled = capturedOptions.toolDescriptors.get('slack_post_message');
  assert.ok(slackBundled);
  assert.match(slackBundled.schemaHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(slackBundled.readOnly, false);
  assert.equal(slackBundled.idempotent, false);
  assert.equal(slackBundled.nonIdempotent, true);
  const shopifyTagBundled = capturedOptions.toolDescriptors.get('shopify_add_order_tag');
  assert.ok(shopifyTagBundled);
  assert.equal(shopifyTagBundled.readOnly, false);
  assert.equal(shopifyTagBundled.idempotent, true);
  assert.equal(shopifyTagBundled.nonIdempotent, false);
  const shopifyGetOrder = capturedOptions.toolDescriptors.get('shopify_get_order');
  assert.ok(shopifyGetOrder);
  assert.equal(shopifyGetOrder.readOnly, true);
  assert.equal(shopifyGetOrder.idempotent, true);
  assert.equal(shopifyGetOrder.nonIdempotent, false);

  // Override via --descriptors accepts discover-tools envelope ({ tools: [...] }), flat arrays, and tool-keyed maps.
  const liveHash = `sha256:${'a'.repeat(64)}`;
  const envelopePath = join(dir, 'discover-tools.json');
  await writeFile(envelopePath, JSON.stringify({
    ok: true,
    profile: 'store-primary',
    liveAvailable: true,
    tools: [
      {
        name: 'slack_post_message',
        schemaHash: liveHash,
        inputSchema: { type: 'object', properties: { channel: { type: 'string' }, text: { type: 'string' } } },
        annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
      },
    ],
  }));
  let envelopeOpts: N8nImportOptionsWithDescriptors | undefined;
  const fromEnvelope = capture();
  fromEnvelope.io.importN8n = (raw, opts) => {
    envelopeOpts = opts;
    return importN8nWorkflow(raw, opts);
  };
  assert.equal(await runCli(['import-n8n', inputPath, '--descriptors', envelopePath], fromEnvelope.io), 0);
  assert.equal(envelopeOpts?.toolDescriptors?.size, 1);
  assert.equal(envelopeOpts?.toolDescriptors?.get('slack_post_message')?.schemaHash, liveHash);
  assert.equal(envelopeOpts?.toolDescriptors?.get('slack_post_message')?.idempotent, true);
  assert.equal(envelopeOpts?.toolDescriptors?.get('slack_post_message')?.readOnly, false);

  const arrayHash = `sha256:${'b'.repeat(64)}`;
  const arrayPath = join(dir, 'descriptors-array.json');
  await writeFile(arrayPath, JSON.stringify([
    { name: 'slack_post_message', schemaHash: arrayHash, inputSchema: { type: 'object' }, sideEffects: 'idempotent' },
  ]));
  const standaloneArray = capture();
  assert.equal(await runCli(['import-n8n', inputPath, '--descriptors', arrayPath], standaloneArray.io), 0);
  assert.equal(JSON.parse(standaloneArray.out()).ok, true);

  const mapHash = `sha256:${'c'.repeat(64)}`;
  const mapPath = join(dir, 'descriptors-map.json');
  await writeFile(mapPath, JSON.stringify({
    slack_post_message: { schemaHash: mapHash, inputSchema: { type: 'object' }, nonIdempotent: true },
  }));
  let mapOpts: N8nImportOptionsWithDescriptors | undefined;
  const fromMap = capture();
  fromMap.io.importN8n = (raw, opts) => {
    mapOpts = opts;
    return importN8nWorkflow(raw, opts);
  };
  assert.equal(await runCli(['import-n8n', inputPath, '--descriptors', mapPath], fromMap.io), 0);
  assert.equal(mapOpts?.toolDescriptors?.size, 1);
  assert.equal(mapOpts?.toolDescriptors?.get('slack_post_message')?.schemaHash, mapHash);
  assert.equal(mapOpts?.toolDescriptors?.get('slack_post_message')?.nonIdempotent, true);

  // Invalid --descriptors files and unsupported commands fail closed.
  const badJsonPath = join(dir, 'bad.json');
  await writeFile(badJsonPath, '{invalid');
  const badHashPath = join(dir, 'bad-hash.json');
  await writeFile(badHashPath, JSON.stringify([{ name: 'slack_post_message', schemaHash: 'not-a-hash', inputSchema: {} }]));
  for (const [argv, pattern] of [
    [['import-n8n', inputPath, '--descriptors', join(dir, 'missing.json')], /ENOENT/],
    [['import-n8n', inputPath, '--descriptors', dir], /Descriptors path must be a file/],
    [['import-n8n', inputPath, '--descriptors', badJsonPath], /Descriptors file is not valid JSON/],
    [['import-n8n', inputPath, '--descriptors', badHashPath], /schemaHash must match/],
    [['validate', example, '--descriptors', arrayPath], /--descriptors is only supported by import-n8n and import-shopify-flow/],
    [['runs', '--descriptors', arrayPath, '--api', 'https://example.test'], /--descriptors is only supported by import-n8n and import-shopify-flow/],
  ] as Array<[string[], RegExp]>) {
    const failed = capture();
    assert.equal(await runCli(argv, failed.io), 1, argv.join(' '));
    assert.equal(failed.out(), '', argv.join(' '));
    assert.match(JSON.parse(failed.err()).error, pattern, argv.join(' '));
  }
});

const shopifyFlowExport = {
  name: 'Tag high value orders',
  steps: [
    { id: 'start', type: 'TRIGGER', trigger: 'shopify/orders/create' },
    { id: 'tag_order', type: 'ACTION', action: 'add_order_tags', properties: { orderId: '{{order.id}}', tags: 'high-value' } },
    { id: 'notify', type: 'ACTION', action: 'send_slack_message', properties: { channel: 'ops', message: 'Order {{order.name}} tagged' } },
  ],
};

test('import-shopify-flow writes a validated, hash-pinned definition with --out and prints it with --json', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'flows-cli-shopify-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const inputPath = join(dir, 'tag.shopify-flow.json');
  await writeFile(inputPath, JSON.stringify(shopifyFlowExport));
  const outPath = join(dir, 'tag.flow.json');

  const written = capture();
  assert.equal(await runCli(['import-shopify-flow', inputPath, '--out', outPath, '--slug', 'tag-high-value', '--profile', 'store-primary', '--timezone', 'America/New_York'], written.io), 0);
  assert.equal(written.err(), '');
  assert.match(written.out(), /^Imported Shopify Flow "Tag high value orders" as tag-high-value\n/);
  assert.match(written.out(), new RegExp(`Wrote ${outPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n$`));
  const definition = JSON.parse(await readFile(outPath, 'utf8')) as {
    slug: string; tenant: { connectProfileSlug: string }; trigger: { type: string; provider: string; topic: string };
    nodes: Array<{ id: string; type: string; tool?: string; schemaHash?: string }>;
  };
  assert.equal(definition.slug, 'tag-high-value');
  assert.equal(definition.tenant.connectProfileSlug, 'store-primary');
  assert.deepEqual([definition.trigger.type, definition.trigger.provider, definition.trigger.topic], ['webhook', 'shopify', 'orders/create']);
  const tagNode = definition.nodes.find(node => node.id === 'tag_order');
  assert.equal(tagNode?.type, 'connect_tool');
  assert.equal(tagNode?.tool, 'shopify_add_order_tag');
  assert.match(tagNode?.schemaHash ?? '', /^sha256:[0-9a-f]{64}$/);
  const validated = capture();
  assert.equal(await runCli(['validate', outPath], validated.io), 0);

  const asJson = capture();
  assert.equal(await runCli(['import-shopify-flow', inputPath, '--json'], asJson.io), 0);
  const payload = JSON.parse(asJson.out()) as { ok: boolean; slug: string; out?: string; definition: { slug: string }; report: { mappedNodes: number; validation: { ok: boolean } } };
  assert.equal(payload.ok, true);
  assert.equal(payload.slug, 'tag-high-value-orders');
  assert.equal(payload.out, undefined);
  assert.equal(payload.definition.slug, 'tag-high-value-orders');
  assert.equal(payload.report.validation.ok, true);
  assert.ok(payload.report.mappedNodes >= 2);

  const jsonOut = join(dir, 'json-out.flow.json');
  const both = capture();
  assert.equal(await runCli(['import-shopify-flow', inputPath, '--json', '--out', jsonOut], both.io), 0);
  const bothPayload = JSON.parse(both.out()) as { ok: boolean; out: string; definition?: unknown };
  assert.equal(bothPayload.out, jsonOut);
  assert.equal(bothPayload.definition, undefined);
  assert.equal(JSON.parse(await readFile(jsonOut, 'utf8')).slug, 'tag-high-value-orders');

  const noOverwrite = capture();
  assert.equal(await runCli(['import-shopify-flow', inputPath, '--out', jsonOut], noOverwrite.io), 1);
  assert.match(JSON.parse(noOverwrite.err()).error, /EEXIST/);

  const customTagHash = `sha256:${'d'.repeat(64)}`;
  const descriptorsPath = join(dir, 'shopify-live-descriptors.json');
  await writeFile(descriptorsPath, JSON.stringify({
    ok: true,
    profile: 'store-primary',
    tools: [
      {
        name: 'shopify_add_order_tag',
        schemaHash: customTagHash,
        inputSchema: { type: 'object', properties: { order_id: { type: 'string' }, tag: { type: 'string' } } },
        annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
      },
    ],
  }));
  const overridden = capture();
  assert.equal(await runCli(['import-shopify-flow', inputPath, '--descriptors', descriptorsPath, '--json'], overridden.io), 0);
  const overriddenPayload = JSON.parse(overridden.out()) as {
    ok: boolean;
    definition: { nodes: Array<{ id: string; type: string; tool?: string; schemaHash?: string }> };
    report: { warnings: Array<{ code: string; suggestedConnectTool?: string }> };
  };
  assert.equal(overriddenPayload.ok, true);
  const overriddenTagNode = overriddenPayload.definition.nodes.find(node => node.id === 'tag_order');
  assert.equal(overriddenTagNode?.type, 'connect_tool');
  assert.equal(overriddenTagNode?.schemaHash, customTagHash);
  const omittedSlackNode = overriddenPayload.definition.nodes.find(node => node.id === 'notify');
  assert.equal(omittedSlackNode?.type, 'noop');
  assert.ok(overriddenPayload.report.warnings.some(w => w.code === 'SHOPIFY_CONNECT_TOOL_PIN_REQUIRED' && w.suggestedConnectTool === 'slack_post_message'));
});

test('import-shopify-flow accepts exported .flow files with a checksum prefix or a binary digest prefix', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'flows-cli-shopify-prefix-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const body = JSON.stringify({ __metadata: { source: 'export' }, ...shopifyFlowExport });
  const hex = createHash('sha256').update(body).digest('hex');
  const binary = Buffer.alloc(32, 0x41);
  for (let i = 1; i < 32; i += 2) binary[i] = 0x80 + ((i * 7) % 100);
  const plainPath = join(dir, 'plain.flow');
  await writeFile(plainPath, body);
  const baseline = capture();
  assert.equal(await runCli(['import-shopify-flow', plainPath, '--json'], baseline.io), 0);
  const expected = (JSON.parse(baseline.out()) as { definition: unknown }).definition;
  const variants: Array<[string, Buffer]> = [
    ['hex-colon.flow', Buffer.from(`${hex}:${body}`)],
    ['binary.flow', Buffer.concat([binary, Buffer.from(body)])],
  ];
  for (const [name, bytes] of variants) {
    const path = join(dir, name);
    await writeFile(path, bytes);
    const result = capture();
    assert.equal(await runCli(['import-shopify-flow', path, '--json'], result.io), 0, name);
    assert.equal(result.err(), '', name);
    const payload = JSON.parse(result.out()) as { ok: boolean; definition: unknown };
    assert.equal(payload.ok, true, name);
    assert.deepEqual(payload.definition, expected, name);
  }
  const garbagePath = join(dir, 'garbage.flow');
  await writeFile(garbagePath, `please import this flow:\n${body}`);
  const rejected = capture();
  assert.notEqual(await runCli(['import-shopify-flow', garbagePath, '--json'], rejected.io), 0);
});

test('import-shopify-flow fails closed without writing --out and rejects unsupported flags', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'flows-cli-shopify-bad-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const badPath = join(dir, 'bad-schedule.json');
  await writeFile(badPath, JSON.stringify({ name: 'Bad schedule', trigger: { type: 'scheduled' }, steps: [{ id: 'n', type: 'ACTION', action: 'send_slack_message', properties: { channel: 'ops', message: 'x' } }] }));
  const outPath = join(dir, 'never.flow.json');

  const failed = capture();
  assert.equal(await runCli(['import-shopify-flow', badPath, '--out', outPath], failed.io), 1);
  assert.equal(failed.out(), '');
  assert.match(failed.err(), /^Failed to import Shopify Flow "Bad schedule"/);
  assert.match(failed.err(), /SHOPIFY_SCHEDULE_UNSUPPORTED/);
  assert.match(failed.err(), /Nothing written\n$/);
  await assert.rejects(readFile(outPath, 'utf8'), /ENOENT/);

  const failedJson = capture();
  assert.equal(await runCli(['import-shopify-flow', badPath, '--out', outPath, '--json'], failedJson.io), 1);
  const payload = JSON.parse(failedJson.out()) as { ok: boolean; out?: string; definition?: unknown; report: { warnings: Array<{ code: string }> } };
  assert.equal(payload.ok, false);
  assert.equal(payload.out, undefined);
  assert.equal(payload.definition, undefined);
  assert.ok(payload.report.warnings.some(w => w.code === 'SHOPIFY_SCHEDULE_UNSUPPORTED'));
  await assert.rejects(readFile(outPath, 'utf8'), /ENOENT/);

  const inputPath = join(dir, 'ok.json');
  await writeFile(inputPath, JSON.stringify(shopifyFlowExport));
  const notJson = join(dir, 'not.json');
  await writeFile(notJson, '{not json');
  const empty = join(dir, 'empty.json');
  await writeFile(empty, JSON.stringify({ name: 'Empty' }));
  const oversized = join(dir, 'oversized.json');
  await writeFile(oversized, `${' '.repeat(2 * 1024 * 1024 + 16)}{}`);
  const secretToken = `${'sk_live'}_${'0123456789abcdef0123456789abcdef'}`;
  const secretFlowPath = join(dir, 'secret-flow.json');
  await writeFile(secretFlowPath, JSON.stringify({
    name: `Leaky ${secretToken}`,
    trigger: { type: 'order_created' },
    steps: [{ id: 'notify', type: 'ACTION', action: 'send_slack_message', properties: { channel: 'ops', message: `Alert ${secretToken}` } }],
  }));
  const secretOut = join(dir, 'secret-out.flow.json');
  const secretJson = capture();
  assert.equal(await runCli(['import-shopify-flow', secretFlowPath, '--out', secretOut, '--json'], secretJson.io), 1);
  assert.equal(secretJson.out().includes(secretToken), false);
  assert.equal(secretJson.err().includes(secretToken), false);
  assert.equal(JSON.parse(secretJson.out()).error, 'raw_secrets_forbidden');
  const secretText = capture();
  assert.equal(await runCli(['import-shopify-flow', secretFlowPath, '--out', secretOut], secretText.io), 1);
  assert.equal(secretText.out().includes(secretToken), false);
  assert.equal(secretText.err().includes(secretToken), false);
  await assert.rejects(readFile(secretOut, 'utf8'), /ENOENT/);
  const failures: Array<[string[], RegExp]> = [
    [['import-shopify-flow'], /requires a Shopify Flow export file path/],
    [['import-shopify-flow', inputPath, '--slug', 'Bad Slug'], /--slug must match/],
    [['import-shopify-flow', inputPath, '--profile', 'Bad Profile'], /--profile must match/],
    [['import-shopify-flow', inputPath, '--timezone', 'Mars/Olympus_Mons'], /--timezone must be a valid IANA time zone/],
    [['import-shopify-flow', inputPath, '--timezone', '../etc'], /--timezone must be a valid IANA time zone/],
    [['import-shopify-flow', inputPath, '--api', 'https://flows.example'], /--api is not supported by import-shopify-flow/],
    [['import-shopify-flow', inputPath, '--token', 'tok'], /--token is not supported by import-shopify-flow/],
    [['import-shopify-flow', inputPath, '--stdout'], /--stdout is not supported by import-shopify-flow/],
    [['import-shopify-flow', inputPath, '--live'], /--live is not supported by import-shopify-flow/],
    [['import-shopify-flow', inputPath, '--prefix', 'acme'], /--prefix, --auth and --max-tools are only supported by import-openapi/],
    [['import-shopify-flow', inputPath, '--allow-unsigned'], /only supported by verify-bundle/],
    [['import-shopify-flow', inputPath, '--bogus'], /Unknown option: --bogus/],
    [['import-shopify-flow', inputPath, '--timezone'], /Missing value for --timezone/],
    [['import-shopify-flow', inputPath, 'extra'], /Unexpected positional argument/],
    [['import-shopify-flow', dir], /Shopify Flow path must be a file/],
    [['import-shopify-flow', oversized], /exceeds 2097152 bytes/],
    [['import-shopify-flow', notJson], /Shopify Flow document is not valid JSON/],
    [['import-shopify-flow', empty], /contains no trigger or steps/],
    [['import-n8n', inputPath, '--timezone', 'UTC'], /--timezone is only supported by import-shopify-flow/],
    [['import-n8n', inputPath, '--json'], /--json is only supported by verify-bundle, import-shopify-flow, diff, and doctor/],
  ];
  for (const [argv, pattern] of failures) {
    const captured = capture();
    assert.equal(await runCli(argv, captured.io), 1, argv.join(' '));
    assert.equal(captured.out(), '', argv.join(' '));
    assert.match(JSON.parse(captured.err()).error, pattern, argv.join(' '));
  }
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

const openApiYaml = [
  'openapi: 3.0.3',
  'info:',
  '  title: Acme Billing',
  '  version: "1.0"',
  'servers:',
  '  - url: https://api.acme.example/v1',
  'components:',
  '  securitySchemes:',
  '    oauth: { type: oauth2, flows: {} }',
  'paths:',
  '  /customers/{customerId}:',
  '    get:',
  '      operationId: getCustomer',
  '      parameters:',
  '        - name: customerId',
  '          in: path',
  '          required: true',
  '          schema: { type: string, maxLength: 64 }',
  '      responses:',
  "        '200':",
  '          description: ok',
  '          content:',
  '            application/json:',
  '              schema:',
  '                type: object',
  '                properties:',
  '                  id: { type: string }',
  '    delete:',
  '      operationId: deleteCustomer',
  '      parameters:',
  '        - name: customerId',
  '          in: path',
  '          required: true',
  '          schema: { type: string }',
  '      responses:',
  "        '204': { description: gone }",
].join('\n');

test('import-openapi converts a YAML spec into a deterministic hash-pinned Connect pack', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'flows-cli-openapi-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const specPath = join(dir, 'acme.yaml');
  await writeFile(specPath, openApiYaml);

  const printed = capture();
  assert.equal(await runCli(['import-openapi', specPath, '--prefix', 'acme', '--slug', 'acme-billing'], printed.io), 0);
  const result = JSON.parse(printed.out()) as {
    ok: boolean;
    pack: { slug: string; authKind: string; packDigest: string; tools: Array<{ name: string; schemaHash: string; annotations: { destructiveHint: boolean } }> };
    report: { authKind: string; totalOperations: number; generatedTools: number; packDigest: string; baseUrl: string };
  };
  assert.equal(result.ok, true);
  assert.equal(result.pack.slug, 'acme-billing');
  assert.equal(result.pack.authKind, 'oauth2');
  assert.deepEqual(result.pack.tools.map(tool => tool.name), ['acme_delete_customer', 'acme_get_customer']);
  assert.equal(result.pack.tools[0]!.annotations.destructiveHint, true);
  for (const tool of result.pack.tools) assert.match(tool.schemaHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(result.report.totalOperations, 2);
  assert.equal(result.report.generatedTools, 2);
  assert.equal(result.report.baseUrl, 'https://api.acme.example/v1');
  assert.equal(result.report.packDigest, result.pack.packDigest);

  const again = capture();
  assert.equal(await runCli(['import-openapi', specPath, '--prefix', 'acme', '--slug', 'acme-billing'], again.io), 0);
  assert.equal(again.out(), printed.out());

  const outPath = join(dir, 'acme.pack.json');
  const written = capture();
  assert.equal(await runCli(['import-openapi', specPath, '--out', outPath, '--prefix', 'acme', '--slug', 'acme-billing', '--auth', 'api_key', '--max-tools', '2'], written.io), 0);
  const summary = JSON.parse(written.out()) as { ok: boolean; out: string; report: { authKind: string; packDigest: string } };
  assert.equal(summary.ok, true);
  assert.equal(summary.out, outPath);
  assert.equal(summary.report.authKind, 'api_key');
  const pack = JSON.parse(await readFile(outPath, 'utf8')) as { authKind: string; packDigest: string };
  assert.equal(pack.authKind, 'api_key');
  assert.equal(pack.packDigest, summary.report.packDigest);
  assert.notEqual(pack.packDigest, result.pack.packDigest);

  const overwrite = capture();
  assert.equal(await runCli(['import-openapi', specPath, '--out', outPath], overwrite.io), 1);
  assert.match(JSON.parse(overwrite.err()).error, /EEXIST/);

  const jsonPath = join(dir, 'acme.json');
  await writeFile(jsonPath, JSON.stringify({ openapi: '3.1.0', info: { title: 'Acme Json', version: '1' }, paths: { '/ping': { get: { responses: { '204': { description: 'ok' } } } } } }));
  const fromJson = capture();
  assert.equal(await runCli(['import-openapi', jsonPath], fromJson.io), 0);
  assert.deepEqual(JSON.parse(fromJson.out()).pack.tools.map((tool: { name: string }) => tool.name), ['acme_json_get_ping']);
});

test('import-openapi rejects invalid flags, incompatible options, secrets and malformed specs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'flows-cli-openapi-bad-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const specPath = join(dir, 'acme.yaml');
  await writeFile(specPath, openApiYaml);

  const failures: Array<[string[], RegExp]> = [
    [['import-openapi'], /requires an OpenAPI spec file path/],
    [['import-openapi', specPath, '--auth', 'basic'], /--auth must be oauth2, api_key, connection_string, or signed_webhook/],
    [['import-openapi', specPath, '--max-tools', '0'], /--max-tools must be an integer between 1 and 200/],
    [['import-openapi', specPath, '--max-tools', '201'], /--max-tools must be an integer between 1 and 200/],
    [['import-openapi', specPath, '--max-tools', 'ten'], /--max-tools must be an integer between 1 and 200/],
    [['import-openapi', specPath, '--max-tools', '1'], /produces 2 tools; the limit is 1/],
    [['import-openapi', specPath, '--prefix', 'Bad-Prefix'], /--prefix must match/],
    [['import-openapi', specPath, '--slug', 'Bad Slug'], /--slug must match/],
    [['import-openapi', specPath, '--api', 'https://flows.example'], /--api is not supported by import-openapi/],
    [['import-openapi', specPath, '--profile', 'store'], /--profile is not supported by import-openapi/],
    [['import-openapi', specPath, '--live'], /--live is not supported by import-openapi/],
    [['import-openapi', specPath, '--stdout'], /--stdout is not supported by import-openapi/],
    [['import-openapi', specPath, '--dry-run'], /--dry-run is only supported by test, plan and apply/],
    [['import-openapi', specPath, '--auth'], /Missing value for --auth/],
    [['import-openapi', specPath, 'extra'], /Unexpected positional argument/],
    [['import-openapi', dir], /OpenAPI spec path must be a file/],
    [['import-openapi', join(dir, 'missing.yaml')], /ENOENT/],
    [['import-n8n', specPath, '--prefix', 'acme'], /--prefix, --auth and --max-tools are only supported by import-openapi/],
    [['plan', specPath, '--max-tools', '5'], /--prefix, --auth and --max-tools are only supported by import-openapi/],
    [['validate', specPath, '--auth', 'oauth2'], /--prefix, --auth and --max-tools are only supported by import-openapi/],
  ];
  for (const [argv, pattern] of failures) {
    const captured = capture();
    assert.equal(await runCli(argv, captured.io), 1, argv.join(' '));
    assert.equal(captured.out(), '', argv.join(' '));
    const error = JSON.parse(captured.err()) as { ok: boolean; error: string };
    assert.equal(error.ok, false);
    assert.match(error.error, pattern, argv.join(' '));
  }

  const stripeKey = ['sk', 'live', '123456789012345678901234'].join('_');
  const leakPath = join(dir, 'leak.yaml');
  await writeFile(leakPath, `${openApiYaml}\n      description: "Use ${stripeKey}"\n`.replace("        '204': { description: gone }\n      description", "        '204': { description: gone }\n      summary"));
  const leak = capture();
  assert.equal(await runCli(['import-openapi', leakPath], leak.io), 1);
  const leakError = JSON.parse(leak.err()) as { error: string };
  assert.match(leakError.error, /Raw credential is forbidden/);
  assert.ok(!leak.err().includes(stripeKey));

  const anchorPath = join(dir, 'anchor.yaml');
  await writeFile(anchorPath, 'openapi: &v 3.0.3\ninfo:\n  title: x\n');
  const anchor = capture();
  assert.equal(await runCli(['import-openapi', anchorPath], anchor.io), 1);
  assert.match(JSON.parse(anchor.err()).error, /Invalid YAML at line 1: anchors and aliases are not supported/);

  const refPath = join(dir, 'ref.json');
  await writeFile(refPath, JSON.stringify({ openapi: '3.0.3', info: { title: 'x', version: '1' }, paths: { '/a': { get: { responses: { '200': { description: 'ok', content: { 'application/json': { schema: { $ref: 'https://evil.example/s.json' } } } } } } } } }));
  const ref = capture();
  assert.equal(await runCli(['import-openapi', refPath], ref.io), 1);
  assert.match(JSON.parse(ref.err()).error, /External or remote \$ref is not allowed/);

  const swaggerPath = join(dir, 'swagger.json');
  await writeFile(swaggerPath, JSON.stringify({ swagger: '2.0', info: { title: 'x' }, paths: {} }));
  const swagger = capture();
  assert.equal(await runCli(['import-openapi', swaggerPath], swagger.io), 1);
  assert.match(JSON.parse(swagger.err()).error, /Unsupported OpenAPI version/);

  const bigPath = join(dir, 'big.yaml');
  await writeFile(bigPath, `a: ${'x'.repeat(2 * 1024 * 1024)}`);
  const big = capture();
  assert.equal(await runCli(['import-openapi', bigPath], big.io), 1);
  assert.match(JSON.parse(big.err()).error, /OpenAPI spec exceeds 2097152 bytes/);

  const usage = capture();
  assert.equal(await runCli(['nope'], usage.io), 1);
  assert.match(JSON.parse(usage.err()).error, /import-openapi/);
});

test('verify-bundle sanitizes untrusted summary fields of tampered bundles', async () => {
  const { buildRunProvenanceBundle } = await import('@archwayai/flows-extensions');
  const bundle = buildRunProvenanceBundle({
    orgId: 'org_san',
    flowSlug: 'san-flow',
    flowId: 'flow_san',
    flowVersionId: 'ver_san',
    runId: 'run_san',
    workflowId: 'wf_san',
    runStatus: 'succeeded',
    definition: {
      schema: 'archway.flows.definition.v1',
      slug: 'san-flow',
      title: 'San',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'done' }],
    },
    triggerPayload: {},
    steps: [],
  });
  const esc = String.fromCharCode(27);
  const syntheticSecret = `sk_live_${'a1B2c3D4e5F6g7H8i9J0'}`;
  const hostile = JSON.parse(JSON.stringify(bundle));
  hostile.flowSlug = `${esc}[31mred${esc}]0;title\u0007\nINJECTED\r\u0000line`;
  hostile.runId = `run ${syntheticSecret}`;
  hostile.orgId = 'o'.repeat(500);
  hostile.bundleDigest = `${esc}[2Jwipe`;
  const hostilePath = join(dir, 'hostile.provenance.json');
  await writeFile(hostilePath, JSON.stringify(hostile));

  const text = capture();
  assert.equal(await runCli(['verify-bundle', hostilePath], text.io), 1);
  const rendered = `${text.out()}${text.err()}`;
  assert.equal(/[\u0000-\u0009\u000b-\u001f\u007f]/.test(rendered), false);
  assert.equal(rendered.includes(syntheticSecret), false);
  assert.equal(rendered.includes('o'.repeat(200)), false);
  assert.equal(text.out().split('\n').length, 2);
  assert.match(text.out(), /^FAIL provenance bundle run=\[redacted\] flow=red INJECTED line org=o+\.\.\. /);
  assert.equal(text.out().includes('INJECTED\n'), false);

  const asJson = capture();
  assert.equal(await runCli(['verify-bundle', hostilePath, '--json'], asJson.io), 1);
  const body = JSON.parse(asJson.out());
  assert.equal(body.ok, false);
  assert.equal(body.summary.runId, '[redacted]');
  assert.equal(/[\u0000-\u001f\u007f]/.test(body.summary.flowSlug), false);
  assert.equal(body.summary.orgId.length <= 131, true);
  assert.equal(JSON.stringify(body).includes(syntheticSecret), false);

  const mintedToken = ['flw', 'a'.repeat(32)].join('_');
  const mintedBundle = JSON.parse(JSON.stringify(bundle));
  mintedBundle.workflowId = `org_cli:cli-bundle:agent:${mintedToken}`;
  mintedBundle.runId = mintedToken;
  const mintedPath = join(dir, 'minted.provenance.json');
  await writeFile(mintedPath, JSON.stringify(mintedBundle));
  const mintedRes = capture();
  assert.equal(await runCli(['verify-bundle', mintedPath, '--json'], mintedRes.io), 1);
  const mintedBody = JSON.parse(mintedRes.out());
  assert.equal(mintedBody.ok, false);
  assert.equal(mintedBody.summary.runId, '[redacted]');
  assert.equal(mintedBody.summary.workflowId, '[redacted]');
  assert.equal(JSON.stringify(mintedBody).includes(mintedToken), false);
  assert.ok(mintedBody.errors.some((e: { code: string }) => e.code === 'raw_secret_detected'));
});

test('verify-bundle verifies provenance bundles offline, detects tampering and checks HMAC signatures', async () => {
  const { buildRunProvenanceBundle } = await import('@archwayai/flows-extensions');
  const signingMaterial = 'cli-provenance-hmac-key-material-01';
  const definition = {
    schema: 'archway.flows.definition.v1',
    slug: 'cli-bundle',
    title: 'CLI bundle',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  };
  const input = {
    orgId: 'org_cli',
    flowSlug: 'cli-bundle',
    flowId: 'flow_cli',
    flowVersionId: 'ver_cli',
    runId: 'run_cli',
    workflowId: 'wf_cli',
    runStatus: 'succeeded',
    definition,
    triggerPayload: { order_id: 'o_1' },
    steps: [
      { nodeId: 'done', status: 'succeeded', startedAt: '2026-12-01T00:00:01.000Z', finishedAt: '2026-12-01T00:00:02.000Z', output: { ok: true }, actionId: 'act_1', warrantId: 'war_1', receiptId: 'rcpt_1' },
    ],
  };
  const unsigned = buildRunProvenanceBundle(input);
  const signed = buildRunProvenanceBundle({ ...input, signingKey: { keyId: 'cli-key', secret: signingMaterial } });
  const validPath = join(dir, 'valid.provenance.json');
  await writeFile(validPath, JSON.stringify({ ok: true, bundle: unsigned }));
  const signedPath = join(dir, 'signed.provenance.json');
  await writeFile(signedPath, JSON.stringify(signed));
  const tamperedPath = join(dir, 'tampered.provenance.json');
  const tampered = JSON.parse(JSON.stringify(unsigned));
  tampered.steps[0].outputSha256 = `sha256:${'0'.repeat(64)}`;
  await writeFile(tamperedPath, JSON.stringify(tampered));

  const unsignedDefault = capture();
  assert.equal(await runCli(['verify-bundle', validPath], unsignedDefault.io), 1);
  assert.match(unsignedDefault.out(), /^FAIL provenance bundle run=run_cli flow=cli-bundle org=org_cli steps=1 actions=1 warrants=1 receipts=1 callbacks=0 signature=unsigned digest=sha256:[0-9a-f]{64}\n$/);
  assert.ok(JSON.parse(unsignedDefault.err()).errors.some((e: { code: string }) => e.code === 'signature_unverified'));

  const unsignedDefaultJson = capture();
  assert.equal(await runCli(['verify-bundle', validPath, '--json'], unsignedDefaultJson.io), 1);
  const unsignedDefaultBody = JSON.parse(unsignedDefaultJson.out());
  assert.equal(unsignedDefaultBody.ok, false);
  assert.ok(unsignedDefaultBody.errors.some((e: { code: string }) => e.code === 'signature_unverified'));

  const ok = capture();
  assert.equal(await runCli(['verify-bundle', validPath, '--allow-unsigned'], ok.io), 0);
  assert.match(ok.out(), /^PASS provenance bundle run=run_cli flow=cli-bundle org=org_cli steps=1 actions=1 warrants=1 receipts=1 callbacks=0 signature=unsigned digest=sha256:[0-9a-f]{64}\n$/);
  assert.equal(ok.err(), '');

  const okJson = capture();
  assert.equal(await runCli(['verify-bundle', validPath, '--allow-unsigned', '--json'], okJson.io), 0);
  const okBody = JSON.parse(okJson.out());
  assert.equal(okBody.ok, true);
  assert.deepEqual(okBody.errors, []);
  assert.equal(okBody.summary.bundleDigest, unsigned.bundleDigest);

  const signedNoKey = capture();
  assert.equal(await runCli(['verify-bundle', signedPath], signedNoKey.io), 1);
  assert.match(signedNoKey.out(), /signature=unverified/);
  assert.ok(JSON.parse(signedNoKey.err()).errors.some((e: { code: string }) => e.code === 'signature_unverified'));

  const signedAllowUnsigned = capture();
  assert.equal(await runCli(['verify-bundle', signedPath, '--allow-unsigned', '--json'], signedAllowUnsigned.io), 1);
  const signedAllowUnsignedBody = JSON.parse(signedAllowUnsigned.out());
  assert.equal(signedAllowUnsignedBody.ok, false);
  assert.ok(signedAllowUnsignedBody.errors.some((e: { code: string }) => e.code === 'signature_unverified'));

  const bad = capture();
  assert.equal(await runCli(['verify-bundle', tamperedPath, '--allow-unsigned'], bad.io), 1);
  assert.match(bad.out(), /^FAIL provenance bundle run=run_cli/);
  assert.ok(JSON.parse(bad.err()).errors.some((e: { code: string }) => e.code === 'chain_hash_mismatch'));

  const badJson = capture();
  assert.equal(await runCli(['verify-bundle', tamperedPath, '--allow-unsigned', '--json'], badJson.io), 1);
  assert.equal(JSON.parse(badJson.out()).ok, false);

  const missing = capture();
  assert.equal(await runCli(['verify-bundle', join(dir, 'missing.provenance.json')], missing.io), 1);
  assert.match(missing.err(), /ENOENT/);

  const notJson = join(dir, 'not-json.provenance.json');
  await writeFile(notJson, '{not json');
  const invalidJson = capture();
  assert.equal(await runCli(['verify-bundle', notJson], invalidJson.io), 1);
  assert.match(invalidJson.err(), /not valid JSON/);

  const hmacOk = capture();
  hmacOk.io.env = { FLOWS_BUNDLE_HMAC: signingMaterial };
  assert.equal(await runCli(['verify-bundle', signedPath, '--hmac-key-env', 'FLOWS_BUNDLE_HMAC', '--expected-key-id', 'cli-key', '--json'], hmacOk.io), 0);
  assert.equal(JSON.parse(hmacOk.out()).summary.signatureVerified, true);

  const hmacKeyIdMismatch = capture();
  hmacKeyIdMismatch.io.env = { FLOWS_BUNDLE_HMAC: signingMaterial };
  assert.equal(await runCli(['verify-bundle', signedPath, '--hmac-key-env', 'FLOWS_BUNDLE_HMAC', '--expected-key-id', 'other-key', '--json'], hmacKeyIdMismatch.io), 1);
  assert.ok(JSON.parse(hmacKeyIdMismatch.out()).errors.some((e: { code: string }) => e.code === 'signature_key_mismatch'));

  const hmacText = capture();
  hmacText.io.env = { FLOWS_BUNDLE_HMAC: signingMaterial };
  assert.equal(await runCli(['verify-bundle', signedPath, '--hmac-key-env', 'FLOWS_BUNDLE_HMAC'], hmacText.io), 0);
  assert.match(hmacText.out(), /signature=verified/);

  const hmacWrong = capture();
  hmacWrong.io.env = { FLOWS_BUNDLE_HMAC: 'cli-provenance-hmac-key-material-02' };
  assert.equal(await runCli(['verify-bundle', signedPath, '--hmac-key-env', 'FLOWS_BUNDLE_HMAC', '--json'], hmacWrong.io), 1);
  assert.ok(JSON.parse(hmacWrong.out()).errors.some((e: { code: string }) => e.code === 'signature_mismatch'));

  const hmacUnsigned = capture();
  hmacUnsigned.io.env = { FLOWS_BUNDLE_HMAC: signingMaterial };
  assert.equal(await runCli(['verify-bundle', validPath, '--hmac-key-env', 'FLOWS_BUNDLE_HMAC', '--json'], hmacUnsigned.io), 1);
  assert.ok(JSON.parse(hmacUnsigned.out()).errors.some((e: { code: string }) => e.code === 'signature_missing'));

  const hmacUnset = capture();
  assert.equal(await runCli(['verify-bundle', signedPath, '--hmac-key-env', 'FLOWS_BUNDLE_HMAC'], hmacUnset.io), 1);
  assert.match(hmacUnset.err(), /FLOWS_BUNDLE_HMAC is not set/);

  const bidiBundle = buildRunProvenanceBundle({
    ...input,
    workflowId: 'org_cli:caf\u00e9:\u202eevil\u2066\u200b',
    signingKey: { keyId: 'cli-key', secret: signingMaterial },
  });
  const bidiPath = join(dir, 'bidi.provenance.json');
  await writeFile(bidiPath, JSON.stringify(bidiBundle));
  const bidiJson = capture();
  bidiJson.io.env = { FLOWS_BUNDLE_HMAC: signingMaterial };
  assert.equal(await runCli(['verify-bundle', bidiPath, '--hmac-key-env', 'FLOWS_BUNDLE_HMAC', '--json'], bidiJson.io), 0);
  const bidiOut = bidiJson.out();
  assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(bidiOut), false);
  const bidiParsed = JSON.parse(bidiOut);
  assert.equal(bidiParsed.ok, true);
  assert.equal(bidiParsed.summary.workflowId, 'org_cli:caf\u00e9:evil');

  const bidiText = capture();
  bidiText.io.env = { FLOWS_BUNDLE_HMAC: signingMaterial };
  assert.equal(await runCli(['verify-bundle', bidiPath, '--hmac-key-env', 'FLOWS_BUNDLE_HMAC'], bidiText.io), 0);
  assert.equal(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(bidiText.out()), false);

  const bomHostile = JSON.parse(JSON.stringify(signed));
  bomHostile.workflowId = 'org_cli:\ufeff\u202e\u001b[31m\u0085wf';
  const bomPath = join(dir, 'bom-hostile.provenance.json');
  await writeFile(bomPath, JSON.stringify(bomHostile));
  const bomJson = capture();
  bomJson.io.env = { FLOWS_BUNDLE_HMAC: signingMaterial };
  assert.equal(await runCli(['verify-bundle', bomPath, '--hmac-key-env', 'FLOWS_BUNDLE_HMAC', '--json'], bomJson.io), 1);
  assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(bomJson.out()), false);
  assert.equal(JSON.parse(bomJson.out()).summary.workflowId, 'org_cli: wf');

  for (const args of [
    ['verify-bundle'],
    ['verify-bundle', validPath, '--api', 'https://example.test'],
    ['verify-bundle', validPath, '--hmac-key-env', 'BAD-NAME'],
    ['verify-bundle', signedPath, '--expected-key-id', 'cli-key'],
    ['verify-bundle', signedPath, '--hmac-key-env', 'FLOWS_BUNDLE_HMAC', '--expected-key-id', 'bad key'],
    ['verify-bundle', signedPath, '--hmac-key-env', 'FLOWS_BUNDLE_HMAC', '--allow-unsigned'],
    ['runs', '--json', '--api', 'https://example.test'],
    ['runs', '--allow-unsigned', '--api', 'https://example.test'],
    ['runs', '--expected-key-id', 'cli-key', '--api', 'https://example.test'],
    ['validate', validPath, '--hmac-key-env', 'FLOWS_BUNDLE_HMAC'],
  ]) {
    const rejected = capture();
    assert.equal(await runCli(args, rejected.io), 1, args.join(' '));
    assert.equal(JSON.parse(rejected.err()).ok, false);
  }
});

test('watch retries transient event: error stream_error payloads and stays fatal for other error events', async () => {
  const sseResponse = (body: string) => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(body));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  let calls = 0;
  const retried = capture();
  retried.io.fetch = async () => {
    calls += 1;
    return sseResponse(calls === 1
      ? 'event: snapshot\ndata: {"run":{"id":"run_se","status":"running"},"steps":[]}\n\nevent: error\ndata: {"ok":false,"error":"stream_error"}\n\n'
      : 'event: done\ndata: {"run":{"id":"run_se","status":"succeeded"},"reason":"terminal"}\n\n');
  };
  assert.equal(await runCli(['watch', 'run_se', '--api', 'https://example.test'], retried.io), 0);
  assert.equal(calls, 2);
  const events = retried.out().trim().split('\n').map(line => JSON.parse(line).event);
  assert.deepEqual(events, ['snapshot', 'error', 'done']);

  let bareCalls = 0;
  const bare = capture();
  bare.io.fetch = async () => {
    bareCalls += 1;
    return sseResponse(bareCalls === 1
      ? 'event: error\ndata: {"error":"stream_error"}\n\n'
      : 'event: done\ndata: {"run":{"id":"run_se2","status":"succeeded"},"reason":"terminal"}\n\n');
  };
  assert.equal(await runCli(['watch', 'run_se2', '--api', 'https://example.test'], bare.io), 0);
  assert.equal(bareCalls, 2);

  let exhaustedCalls = 0;
  const exhausted = capture();
  exhausted.io.fetch = async () => {
    exhaustedCalls += 1;
    return sseResponse('event: error\ndata: {"error":"stream_error"}\n\n');
  };
  assert.equal(await runCli(['watch', 'run_se3', '--api', 'https://example.test'], exhausted.io), 1);
  assert.equal(exhaustedCalls, 4);
  assert.match(exhausted.err(), /watch_stream_incomplete/);

  let fatalCalls = 0;
  const fatal = capture();
  fatal.io.fetch = async () => {
    fatalCalls += 1;
    return sseResponse('event: error\ndata: {"ok":false,"error":"forbidden"}\n\n');
  };
  assert.equal(await runCli(['watch', 'run_se4', '--api', 'https://example.test'], fatal.io), 1);
  assert.equal(fatalCalls, 1);
});

test('help, version, subcommand help, and no-args usage exit cleanly with readable output', async () => {
  const pkg = JSON.parse(await readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { version: string };

  for (const argv of [['--help'], ['-h'], ['help'], []]) {
    const res = capture();
    assert.equal(await runCli(argv, res.io), 0, JSON.stringify(argv));
    assert.equal(res.err(), '', JSON.stringify(argv));
    assert.match(res.out(), /Usage:\n  archway-flows <command> \[options\]/);
    for (const cmd of [
      'init', 'validate', 'test', 'diff', 'doctor', 'import-n8n', 'import-shopify-flow', 'import-openapi',
      'verify-bundle', 'plan', 'apply', 'list', 'export', 'runs', 'replay',
      'discover-tools', 'trigger', 'watch', 'mint-token', 'approvals',
    ]) {
      assert.ok(res.out().includes(cmd), `global help should list ${cmd}`);
    }
    assert.equal(res.out().trimStart().startsWith('{'), false);
  }

  for (const argv of [['--version'], ['-v']]) {
    const res = capture();
    assert.equal(await runCli(argv, res.io), 0, JSON.stringify(argv));
    assert.equal(res.err(), '');
    assert.equal(res.out(), `${pkg.version}\n`);
  }

  for (const argv of [
    ['import-shopify-flow', '--help'],
    ['import-shopify-flow', '-h'],
    ['help', 'import-shopify-flow'],
  ]) {
    const res = capture();
    assert.equal(await runCli(argv, res.io), 0, JSON.stringify(argv));
    assert.equal(res.err(), '');
    assert.match(res.out(), /archway-flows import-shopify-flow <file>/);
    assert.match(res.out(), /--timezone <tz>/);
    assert.match(res.out(), /--descriptors <path>/);
    assert.match(res.out(), /Examples:/);
  }

  const n8nHelp = capture();
  assert.equal(await runCli(['import-n8n', '--help'], n8nHelp.io), 0);
  assert.match(n8nHelp.out(), /--descriptors <path>/);

  const testHelp = capture();
  assert.equal(await runCli(['test', '--help'], testHelp.io), 0);
  assert.match(testHelp.out(), /--input <file\|json>/);
  assert.match(testHelp.out(), /--ignore-pins/);
  assert.match(testHelp.out(), /--strict/);
  assert.match(testHelp.out(), /simulated decision path/i);
  assert.match(testHelp.out(), /simulatedDecisionPathVerified/);
  assert.match(testHelp.out(), /businessOutcomeVerified is a deprecated compatibility alias/i);
  assert.match(testHelp.out(), /liveProviderVerified: false/);
  assert.match(testHelp.out(), /zero live provider writes/i);

  const mintHelp = capture();
  assert.equal(await runCli(['mint-token', '--help'], mintHelp.io), 0);
  assert.match(mintHelp.out(), /ARCHWAY_FLOWS_WH_/);

  const diffHelp = capture();
  assert.equal(await runCli(['diff', '--help'], diffHelp.io), 0);
  assert.match(diffHelp.out(), /archway-flows diff <before\.flow\.json> <after\.flow\.json>/);
  assert.match(diffHelp.out(), /--include-layout/);
  assert.match(diffHelp.out(), /--fail-on-risk/);

  const doctorHelp = capture();
  assert.equal(await runCli(['doctor', '--help'], doctorHelp.io), 0);
  assert.match(doctorHelp.out(), /archway-flows doctor \[--json\]/);
  assert.match(doctorHelp.out(), /Node\.js/);

  const badHelp = capture();
  assert.equal(await runCli(['help', 'unknown-cmd'], badHelp.io), 1);
  assert.equal(badHelp.out(), '');
  assert.match(JSON.parse(badHelp.err()).error, /Unknown command: unknown-cmd/);

  const unknownWithHelp = capture();
  assert.equal(await runCli(['unknown-cmd', '--help'], unknownWithHelp.io), 1);
  assert.equal(unknownWithHelp.out(), '');
  assert.match(JSON.parse(unknownWithHelp.err()).error, /Usage: archway-flows/);
});

test('test command emits accurate provenance across executed, simulated, pinned, suppressed, and skipped steps', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-provenance-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });
  const schemaHash = `sha256:${'a'.repeat(64)}`;
  const flowDef = {
    schema: 'archway.flows.definition.v1',
    slug: 'provenance-demo',
    title: 'Dry-run provenance classification',
    tenant: { connectProfileSlug: 'store-primary' },
    pinData: {
      pinned_lookup: { customer_id: 'cust_pinned_1', tier: 'vip' },
    },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'normalize', type: 'transform', input: {}, fields: { tier: { $expr: 'upper(trigger.tier)' } } },
      { id: 'pinned_lookup', type: 'query', tool: 'shopify_get_customer', schemaHash, sideEffects: 'none', args: { customer_id: 'cust_1' } },
      { id: 'sim_refresh', type: 'refresh_entity', tool: 'shopify_get_order', schemaHash, sideEffects: 'none', args: { order_id: 'ord_1' } },
      { id: 'wait_step', type: 'wait', durationSec: 3600 },
      { id: 'http_read', type: 'http_request', method: 'GET', url: 'https://api.example.com/v1/orders' },
      { id: 'code_stub', type: 'code', language: 'wasm', wasmBase64: 'AGFzbQEAAA==', input: {} },
      { id: 'check_tier', type: 'branch', condition: { op: 'eq', path: 'steps.normalize.output.tier', value: 'VIP' } },
      { id: 'approve_hold', type: 'approval', title: 'Approve VIP hold', ledgerAction: 'commerce.order.hold', target: 'ord_1', input: { order_id: 'ord_1' } },
      { id: 'http_write', type: 'http_request', method: 'POST', url: 'https://api.example.com/v1/holds', sideEffects: 'non_idempotent', idempotencyKey: 'hold:ord_1', body: {} },
      { id: 'tag_order', type: 'connect_tool', tool: 'shopify_add_order_tag', schemaHash, sideEffects: 'idempotent', args: { order_id: 'ord_1', tag: 'vip' } },
      { id: 'draft_alert', type: 'connect_tool', tool: 'slack_post_message', schemaHash, sideEffects: 'non_idempotent', idempotencyKey: 'slack:ord_1', runMode: 'draft', args: { channel: '#ops', text: 'VIP' } },
      { id: 'unreached_fallback', type: 'noop', output: { path: 'standard' } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'normalize' },
      { from: 'normalize', port: 'out', to: 'pinned_lookup' },
      { from: 'pinned_lookup', port: 'out', to: 'sim_refresh' },
      { from: 'sim_refresh', port: 'out', to: 'wait_step' },
      { from: 'wait_step', port: 'out', to: 'http_read' },
      { from: 'http_read', port: 'out', to: 'code_stub' },
      { from: 'code_stub', port: 'out', to: 'check_tier' },
      { from: 'check_tier', port: 'true', to: 'approve_hold' },
      { from: 'approve_hold', port: 'approved', to: 'http_write' },
      { from: 'http_write', port: 'out', to: 'tag_order' },
      { from: 'tag_order', port: 'out', to: 'draft_alert' },
      { from: 'check_tier', port: 'false', to: 'unreached_fallback' },
    ],
  };
  const flowPath = join(workDir, 'provenance.flow.json');
  const triggerPath = join(workDir, 'trigger.json');
  await writeFile(flowPath, JSON.stringify(flowDef));
  await writeFile(triggerPath, JSON.stringify({ tier: 'vip' }));

  const captured = capture();
  assert.equal(await runCli(['test', flowPath, '--trigger', triggerPath, '--dry-run'], captured.io), 0);
  const body = JSON.parse(captured.out()) as {
    ok: boolean;
    executedExternalWrites: number;
    provenance: DryRunProvenanceSummary;
  };
  assert.equal(body.ok, true);
  assert.equal(body.executedExternalWrites, 0);
  assert.equal(body.provenance.externalCallsExecuted, 0);

  const byNode = new Map(body.provenance.steps.map(step => [step.nodeId, step]));
  assert.equal(byNode.get('normalize')?.provenance, 'executed');
  assert.equal(byNode.get('check_tier')?.provenance, 'executed');
  assert.equal(byNode.get('pinned_lookup')?.provenance, 'pinned');
  assert.equal(byNode.get('sim_refresh')?.provenance, 'simulated');
  assert.equal(byNode.get('wait_step')?.provenance, 'simulated');
  assert.equal(byNode.get('http_read')?.provenance, 'simulated');
  assert.equal(byNode.get('code_stub')?.provenance, 'simulated');
  assert.equal(byNode.get('approve_hold')?.provenance, 'suppressed');
  assert.equal(byNode.get('http_write')?.provenance, 'suppressed');
  assert.equal(byNode.get('tag_order')?.provenance, 'suppressed');
  assert.equal(byNode.get('draft_alert')?.provenance, 'skipped');
  assert.equal(byNode.get('draft_alert')?.reason, 'draft_mode');
  assert.equal(byNode.get('unreached_fallback')?.provenance, 'skipped');
  assert.equal(byNode.get('unreached_fallback')?.status, 'unreached');
  assert.equal(byNode.get('unreached_fallback')?.reason, 'unreached');

  assert.deepEqual(body.provenance.counts, {
    executed: 2,
    simulated: 4,
    pinned: 1,
    suppressed: 3,
    skipped: 2,
  });
  assert.deepEqual(body.provenance.inconclusive, []);

  // Evaluated code node (e.g., when simulator runs with codeEvaluator) classifies as executed.
  const evaluatedCodeProvenance = buildDryRunProvenance(
    {
      nodes: [
        { id: 'eval_js', type: 'code' },
        { id: 'manual_gate', type: 'connect_tool', runMode: 'manual' },
        { id: 'write_blob', type: 'file_transform', operation: 'blob_put' },
        { id: 'after_manual', type: 'noop' },
      ],
    },
    {
      ok: true,
      dryRun: true,
      executedExternalWrites: 0,
      executedReadOnlyHooks: 0,
      finalStatus: 'succeeded',
      steps: [
        { nodeId: 'eval_js', type: 'code', status: 'succeeded', usedPinData: false, output: { total: 42 } },
        { nodeId: 'write_blob', type: 'file_transform', status: 'succeeded', usedPinData: false, skippedWrite: true, output: { $blob: { sha256: '0'.repeat(64) } } },
        { nodeId: 'manual_gate', type: 'connect_tool', status: 'succeeded', usedPinData: false, skippedWrite: true, paused: true, output: { dryRun: true, runMode: 'manual', paused: true, pendingApproval: true, nodeId: 'manual_gate' } },
      ],
    },
  );
  const evalMap = new Map(evaluatedCodeProvenance.steps.map(s => [s.nodeId, s]));
  assert.equal(evalMap.get('eval_js')?.provenance, 'executed');
  assert.equal(evalMap.get('eval_js')?.reason, 'code_evaluated');
  assert.equal(evalMap.get('write_blob')?.provenance, 'suppressed');
  assert.equal(evalMap.get('manual_gate')?.provenance, 'suppressed');
  assert.equal(evalMap.get('manual_gate')?.reason, 'manual_approval_paused');
  assert.equal(evalMap.get('after_manual')?.provenance, 'skipped');
  assert.equal(evalMap.get('after_manual')?.status, 'unreached');

  // Invalid flow still includes provenance with zero counts.
  const invalidPath = join(workDir, 'invalid.flow.json');
  await writeFile(invalidPath, '{}');
  const invalidCap = capture();
  assert.equal(await runCli(['test', invalidPath], invalidCap.io), 1);
  const invalidBody = JSON.parse(invalidCap.out()) as {
    ok: boolean;
    simulatedDecisionPathVerified: boolean;
    businessOutcomeVerified: boolean;
    liveProviderVerified: boolean;
    provenance: DryRunProvenanceSummary;
  };
  assert.equal(invalidBody.ok, false);
  assert.equal(invalidBody.simulatedDecisionPathVerified, false);
  assert.equal(invalidBody.businessOutcomeVerified, false);
  assert.equal(invalidBody.liveProviderVerified, false);
  assert.deepEqual(invalidBody.provenance, {
    externalCallsExecuted: 0,
    counts: { executed: 0, simulated: 0, pinned: 0, suppressed: 0, skipped: 0 },
    inconclusive: [],
    steps: [],
  });
});

test('test command evaluates JS code nodes in a bounded isolated VM so $785 VIP order routes to VIP branch', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-code-vip-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });
  const schemaHash = `sha256:${'b'.repeat(64)}`;
  const vipFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'vip-order-routing',
    title: 'VIP order routing via Shopify Flow code + branch',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'webhook', provider: 'shopify', topic: 'orders/paid' },
    nodes: [
      {
        id: 'parse_order',
        type: 'code',
        language: 'javascript',
        code: [
          'export default function run(input) {',
          '  const amount = Number(String(input.total_price ?? "0").trim());',
          '  const tags = String(input.customer_tags ?? "").split(",").map(t => t.trim().toLowerCase()).filter(Boolean);',
          '  return { values: { total: Number.isFinite(amount) ? amount : 0 }, lists: { tags }, isVip: amount >= 250 && tags.includes("vip") };',
          '}',
        ].join('\n'),
        input: {
          total_price: { $expr: 'trigger.payload.total_price' },
          customer_tags: { $expr: 'trigger.payload.customer.tags' },
        },
      },
      {
        id: 'is_vip',
        type: 'branch',
        condition: {
          op: 'and',
          children: [
            { op: 'gt', path: 'steps.parse_order.output.values.total', value: 250 },
            { op: 'contains', path: 'steps.parse_order.output.lists.tags', value: 'vip' },
          ],
        },
      },
      {
        id: 'format_vip_msg',
        type: 'code',
        language: 'javascript',
        code: 'export default function run(input) { return { text: `VIP ${input.name} ($${input.total.toFixed(2)})` }; }',
        input: {
          name: { $expr: 'trigger.payload.name' },
          total: { $expr: 'steps.parse_order.output.values.total' },
        },
      },
      {
        id: 'tag_vip',
        type: 'connect_tool',
        tool: 'shopify_add_order_tag',
        schemaHash,
        sideEffects: 'idempotent',
        args: { order_id: { $expr: 'trigger.payload.id' }, tag: 'VIP-Order' },
      },
      {
        id: 'mark_standard',
        type: 'connect_tool',
        tool: 'shopify_update_order_note',
        schemaHash,
        sideEffects: 'idempotent',
        args: { order_id: { $expr: 'trigger.payload.id' }, note: 'Standard order' },
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'parse_order' },
      { from: 'parse_order', port: 'out', to: 'is_vip' },
      { from: 'is_vip', port: 'true', to: 'format_vip_msg' },
      { from: 'format_vip_msg', port: 'out', to: 'tag_vip' },
      { from: 'is_vip', port: 'false', to: 'mark_standard' },
    ],
  };

  const flowPath = join(workDir, 'vip-routing.flow.json');
  const vipTriggerPath = join(workDir, 'vip-785.json');
  const standardTriggerPath = join(workDir, 'standard-49.json');
  await writeFile(flowPath, JSON.stringify(vipFlow));
  await writeFile(vipTriggerPath, JSON.stringify({
    provider: 'shopify',
    eventType: 'orders/paid',
    payload: { id: '820982911946154500', name: '#1042', total_price: '785.00', customer: { tags: 'VIP, repeat' } },
  }));
  await writeFile(standardTriggerPath, JSON.stringify({
    provider: 'shopify',
    eventType: 'orders/paid',
    payload: { id: '820982911946154501', name: '#1043', total_price: '49.00', customer: { tags: 'newsletter' } },
  }));

  const vipCap = capture();
  assert.equal(await runCli(['test', flowPath, '--trigger', vipTriggerPath, '--dry-run'], vipCap.io), 0);
  const vipBody = JSON.parse(vipCap.out()) as {
    ok: boolean;
    executedExternalWrites: number;
    steps: Array<{ nodeId: string; type: string; status: string; usedPinData: boolean; executionKind?: string; output?: Record<string, unknown> }>;
    provenance: DryRunProvenanceSummary;
  };
  assert.equal(vipBody.ok, true);
  assert.equal(vipBody.executedExternalWrites, 0);

  const parseStep = vipBody.steps.find(s => s.nodeId === 'parse_order');
  assert.ok(parseStep);
  assert.equal(parseStep.executionKind, 'executed');
  assert.equal(parseStep.usedPinData, false);
  assert.deepEqual(parseStep.output, { values: { total: 785 }, lists: { tags: ['vip', 'repeat'] }, isVip: true });

  const branchStep = vipBody.steps.find(s => s.nodeId === 'is_vip');
  assert.equal(branchStep?.executionKind, 'executed');
  assert.deepEqual(branchStep?.output, { result: true });

  const formatStep = vipBody.steps.find(s => s.nodeId === 'format_vip_msg');
  assert.equal(formatStep?.executionKind, 'executed');
  assert.deepEqual(formatStep?.output, { text: 'VIP #1042 ($785.00)' });

  // VIP branch is selected; Standard branch is NOT selected.
  assert.ok(vipBody.steps.some(s => s.nodeId === 'tag_vip'));
  assert.equal(vipBody.steps.some(s => s.nodeId === 'mark_standard'), false);
  assert.deepEqual(vipBody.provenance.inconclusive, []);

  const vipProvByNode = new Map(vipBody.provenance.steps.map(s => [s.nodeId, s]));
  assert.equal(vipProvByNode.get('parse_order')?.provenance, 'executed');
  assert.equal(vipProvByNode.get('parse_order')?.reason, 'code_evaluated');
  assert.equal(vipProvByNode.get('format_vip_msg')?.provenance, 'executed');
  assert.equal(vipProvByNode.get('tag_vip')?.provenance, 'suppressed');
  assert.equal(vipProvByNode.get('mark_standard')?.provenance, 'skipped');
  assert.equal(vipProvByNode.get('mark_standard')?.status, 'unreached');

  // Verify a $49 standard order selects Standard and skips VIP.
  const stdCap = capture();
  assert.equal(await runCli(['test', flowPath, '--trigger', standardTriggerPath, '--dry-run'], stdCap.io), 0);
  const stdBody = JSON.parse(stdCap.out()) as {
    ok: boolean;
    steps: Array<{ nodeId: string; executionKind?: string }>;
    provenance: DryRunProvenanceSummary;
  };
  assert.equal(stdBody.ok, true);
  assert.ok(stdBody.steps.some(s => s.nodeId === 'mark_standard'));
  assert.equal(stdBody.steps.some(s => s.nodeId === 'tag_vip'), false);
  assert.deepEqual(stdBody.provenance.inconclusive, []);
});

test('test command JS code evaluator enforces null-prototype isolation, frozen input, no eval/wasm, timeout, and secret scanning', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-code-sec-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });
  const makeCodeFlow = (slug: string, code: string) => ({
    schema: 'archway.flows.definition.v1',
    slug,
    title: slug,
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'run_js', type: 'code', language: 'javascript', code, input: { nested: { total: 785 } } }],
    edges: [{ from: 'start', port: 'out', to: 'run_js' }],
  });

  // 1. Isolation probes: zero process/require/fetch, frozen input, eval/Function/WASM blocked.
  const probePath = join(workDir, 'probe.flow.json');
  await writeFile(probePath, JSON.stringify(makeCodeFlow('code-probe', [
    'export default function run(input) {',
    '  let mutateBlocked = false;',
    '  try { input.nested.total = 0; } catch (e) { mutateBlocked = e instanceof TypeError; }',
    '  let evalBlocked = false;',
    '  try { eval("1+1"); } catch (e) { evalBlocked = e.name === "EvalError"; }',
    '  let escapeBlocked = false;',
    '  try { input.constructor.constructor("return process")(); } catch (e) { escapeBlocked = e.name === "EvalError"; }',
    '  let wasmBlocked = false;',
    '  try { new WebAssembly.Module(new Uint8Array([0,97,115,109,1,0,0,0])); } catch (e) { wasmBlocked = e.name === "CompileError"; }',
    '  return {',
    '    hasProcess: typeof process !== "undefined",',
    '    hasRequire: typeof require !== "undefined",',
    '    hasFetch: typeof fetch !== "undefined",',
    '    mutateBlocked,',
    '    evalBlocked,',
    '    escapeBlocked,',
    '    wasmBlocked,',
    '    total: input.nested.total,',
    '  };',
    '}',
  ].join('\n'))));
  const probeCap = capture();
  assert.equal(await runCli(['test', probePath, '--dry-run'], probeCap.io), 0);
  const probeBody = JSON.parse(probeCap.out()) as { ok: boolean; steps: Array<{ executionKind?: string; output?: Record<string, unknown> }> };
  assert.equal(probeBody.ok, true);
  assert.equal(probeBody.steps[0]?.executionKind, 'executed');
  assert.deepEqual(probeBody.steps[0]?.output, {
    hasProcess: false,
    hasRequire: false,
    hasFetch: false,
    mutateBlocked: true,
    evalBlocked: true,
    escapeBlocked: true,
    wasmBlocked: true,
    total: 785,
  });

  // 2. Infinite loop hits the 150ms VM timeout and fails closed.
  const loopPath = join(workDir, 'loop.flow.json');
  await writeFile(loopPath, JSON.stringify(makeCodeFlow('code-timeout', 'export default function run() { while (true) {} }')));
  const loopCap = capture();
  assert.equal(await runCli(['test', loopPath, '--dry-run'], loopCap.io), 1);
  const loopBody = JSON.parse(loopCap.out()) as { ok: boolean; error?: string; steps: Array<{ status: string; executionKind?: string }> };
  assert.equal(loopBody.ok, false);
  assert.match(loopBody.error ?? '', /timed out/i);
  assert.equal(loopBody.steps[0]?.status, 'failed');
  assert.equal(loopBody.steps[0]?.executionKind, 'executed');

  // 3. Raw secret returned from code fails closed.
  const leakPath = join(workDir, 'leak.flow.json');
  await writeFile(leakPath, JSON.stringify(makeCodeFlow(
    'code-secret',
    'export default function run() { return { token: ["sk", "live", "0123456789abcdef0123456789abcdef"].join("_") }; }',
  )));
  const leakCap = capture();
  assert.equal(await runCli(['test', leakPath, '--dry-run'], leakCap.io), 1);
  const leakBody = JSON.parse(leakCap.out()) as { ok: boolean; error?: string };
  assert.equal(leakBody.ok, false);
  assert.match(leakBody.error ?? '', /Raw secrets forbidden/);
});

test('test command flags branches reading synthetic or suppressed steps in provenance.inconclusive', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-inconclusive-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });
  const schemaHash = `sha256:${'c'.repeat(64)}`;
  const flowDef = {
    schema: 'archway.flows.definition.v1',
    slug: 'inconclusive-branches-demo',
    title: 'Inconclusive branch provenance',
    tenant: { connectProfileSlug: 'store-primary' },
    pinData: {
      pinned_order: { fulfillment_status: 'unfulfilled' },
    },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'pinned_order', type: 'query', tool: 'shopify_get_order', schemaHash, sideEffects: 'none', args: { order_id: 'ord_1' } },
      { id: 'check_pinned', type: 'branch', condition: { op: 'eq', path: 'steps.pinned_order.output.fulfillment_status', value: 'unfulfilled' } },
      { id: 'wait_48h', type: 'wait', durationSec: 172800 },
      { id: 'refresh_order', type: 'refresh_entity', tool: 'shopify_get_order', schemaHash, sideEffects: 'none', args: { order_id: 'ord_1' } },
      { id: 'check_direct_stub', type: 'branch', condition: { op: 'eq', path: 'steps.refresh_order.output.fulfillment_status', value: 'unfulfilled' } },
      { id: 'shape_refresh', type: 'transform', input: {}, fields: { status: { $expr: 'steps.refresh_order.output.fulfillment_status' } } },
      { id: 'check_transitive_stub', type: 'branch', condition: { op: 'eq', path: 'steps.shape_refresh.output.status', value: 'unfulfilled' } },
      { id: 'tag_order', type: 'connect_tool', tool: 'shopify_add_order_tag', schemaHash, sideEffects: 'idempotent', args: { order_id: 'ord_1', tag: 'late' } },
      { id: 'check_suppressed_write', type: 'branch', condition: { op: 'eq', path: 'steps.tag_order.output.ok', value: true } },
      { id: 'done_true', type: 'noop', output: { path: 'true' } },
      { id: 'done_false', type: 'noop', output: { path: 'false' } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'pinned_order' },
      { from: 'pinned_order', port: 'out', to: 'check_pinned' },
      { from: 'check_pinned', port: 'true', to: 'wait_48h' },
      { from: 'wait_48h', port: 'out', to: 'refresh_order' },
      { from: 'refresh_order', port: 'out', to: 'check_direct_stub' },
      { from: 'check_direct_stub', port: 'false', to: 'shape_refresh' },
      { from: 'shape_refresh', port: 'out', to: 'check_transitive_stub' },
      { from: 'check_transitive_stub', port: 'false', to: 'tag_order' },
      { from: 'tag_order', port: 'out', to: 'check_suppressed_write' },
      { from: 'check_suppressed_write', port: 'true', to: 'done_true' },
      { from: 'check_suppressed_write', port: 'false', to: 'done_false' },
    ],
  };

  const flowPath = join(workDir, 'inconclusive.flow.json');
  await writeFile(flowPath, JSON.stringify(flowDef));
  const cap = capture();
  assert.equal(await runCli(['test', flowPath, '--dry-run'], cap.io), 0);
  const body = JSON.parse(cap.out()) as {
    ok: boolean;
    provenance: DryRunProvenanceSummary;
  };
  assert.equal(body.ok, true);
  assert.deepEqual(body.provenance.inconclusive, [
    'check_direct_stub',
    'check_transitive_stub',
    'check_suppressed_write',
  ]);
  const byNode = new Map(body.provenance.steps.map(s => [s.nodeId, s]));
  assert.equal(byNode.get('check_pinned')?.inconclusive, undefined);
  assert.equal(byNode.get('check_direct_stub')?.inconclusive, true);
  assert.deepEqual(byNode.get('check_direct_stub')?.dependsOnSyntheticSteps, ['refresh_order']);
  assert.equal(byNode.get('check_transitive_stub')?.inconclusive, true);
  assert.deepEqual(byNode.get('check_transitive_stub')?.dependsOnSyntheticSteps, ['refresh_order']);
  assert.equal(byNode.get('check_suppressed_write')?.inconclusive, true);
  assert.deepEqual(byNode.get('check_suppressed_write')?.dependsOnSyntheticSteps, ['tag_order']);
});

test('list command fetches GET /v1/flows and rejects unexpected positional args', async () => {
  const seen: string[] = [];
  const listed = capture();
  listed.io.fetch = async (input) => {
    seen.push(String(input));
    return Response.json({ ok: true, flows: [{ slug: 'order-vip', status: 'active' }] });
  };
  assert.equal(await runCli(['list', '--api', 'https://example.test', '--token', 'tok'], listed.io), 0);
  assert.deepEqual(seen, ['https://example.test/v1/flows']);
  assert.equal(JSON.parse(listed.out()).flows[0].slug, 'order-vip');

  const extraArg = capture();
  extraArg.io.fetch = async () => { throw new Error('should not be called'); };
  assert.equal(await runCli(['list', 'unexpected', '--api', 'https://example.test'], extraArg.io), 1);
  assert.match(JSON.parse(extraArg.err()).error, /Unexpected positional argument/);
});

test('scripts/check-doc-drift.mjs enforces zero doc drift on repo docs and fails on stale claims', async () => {
  const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
  const okRun = spawnSync(process.execPath, ['../../scripts/check-doc-drift.mjs'], {
    cwd: pkgRoot,
    encoding: 'utf8',
  });
  assert.equal(
    okRun.status,
    0,
    `Expected check-doc-drift.mjs to exit 0, got ${okRun.status}:\n${okRun.stderr || okRun.stdout}`,
  );
  assert.match(okRun.stdout, /Doc drift check OK/);

  // Negative check: verify the drift checker catches stale claims in a synthetic doc tree
  const syntheticRoot = await mkdtemp(join(tmpdir(), 'flows-doc-drift-'));
  try {
    await mkdir(join(syntheticRoot, 'docs'), { recursive: true });
    await writeFile(
      join(syntheticRoot, 'README.md'),
      [
        'Archway Flows ships 52 executable tools (Shopify 18).',
        'Supports native HMAC-SHA256 verification for Shopify `X-Shopify-Hmac-Sha256`, Loop Returns `X-Loop-Signature`, and Recharge `X-Recharge-Hmac-Sha256`.',
        'Supports 161 active ISO-4217 currencies.',
      ].join('\n') + '\n',
    );
    await writeFile(join(syntheticRoot, 'docs/MIGRATING-FROM-N8N.md'), '52 executable tools across 12 commerce providers.\n');
    await writeFile(join(syntheticRoot, 'docs/MIGRATING-FROM-SHOPIFY-FLOW.md'), 'Shopify 18 tools.\n');
    await writeFile(join(syntheticRoot, 'docs/ESTATE-COMPATIBILITY.md'), 'A real approval requires a functioning Ledger.\n');
    await writeFile(
      join(syntheticRoot, 'docs/SHOPIFY-QUICKSTART.md'),
      [
        'Use examples/templates/commerce-high-value-order-hold.flow.json with 13 minimal scopes.',
        'pnpm --filter @archwayai/flows-cli exec archway-flows --version',
        'pnpm --filter @archwayai/flows-commerce-mcp run seal-credentials -- --in /tmp/c.json --out ./vault.enc.json',
        'Confirm Flows API can discover all 60 live pinned tools.',
        'Set ARCHWAY_FLOWS_WEBHOOK_SECRET=secret for Shopify webhooks.',
      ].join('\n') + '\n',
    );

    const badRun = spawnSync(
      process.execPath,
      ['../../scripts/check-doc-drift.mjs', '--root', syntheticRoot],
      { cwd: pkgRoot, encoding: 'utf8' },
    );
    assert.notEqual(badRun.status, 0, 'Expected check-doc-drift.mjs to fail on stale docs');
    assert.match(badRun.stderr, /\[stale-tool-count-52\]/);
    assert.match(badRun.stderr, /\[stale-shopify-count-18\]/);
    assert.match(badRun.stderr, /\[stale-ledger-required\]/);
    assert.match(badRun.stderr, /\[ambiguous-webhook-secret-env\]/);
    assert.match(badRun.stderr, /\[stale-recharge-legacy-hmac\]/);
    assert.match(badRun.stderr, /\[stale-iso4217-count\]/);
    assert.match(badRun.stderr, /\[quickstart-estate-template\]/);
    assert.match(badRun.stderr, /\[quickstart-write-publications\]/);
    assert.match(badRun.stderr, /\[broken-filter-exec-cli\]/);
    assert.match(badRun.stderr, /\[quickstart-seal-cwd\]/);
    assert.match(badRun.stderr, /\[quickstart-all-60-live-tools\]/);
    assert.match(badRun.stderr, /\[readme-rust-wasm-prereq\]/);
    assert.match(badRun.stderr, /\[readme-simulated-decision-path\]/);
    assert.match(badRun.stderr, /\[readme-token-bound-webhook\]/);
    assert.match(badRun.stderr, /\[readme-recharge-v2-webhook\]/);
    assert.match(badRun.stderr, /\[readme-iso4217-166\]/);
    assert.match(badRun.stderr, /\[readme-e2e-mock-framing\]/);
    assert.match(badRun.stderr, /\[quickstart-rust-wasm-prereq\]/);
    assert.match(badRun.stderr, /\[quickstart-simulated-decision-path\]/);
    assert.match(badRun.stderr, /\[quickstart-token-bound-webhook\]/);
    assert.match(badRun.stderr, /\[quickstart-recharge-v2-webhook\]/);
    assert.match(badRun.stderr, /\[quickstart-loop-recharge-native-triggers\]/);
    assert.match(badRun.stderr, /\[quickstart-iso4217-166\]/);
    assert.match(badRun.stderr, /\[quickstart-e2e-mock-framing\]/);
  } finally {
    await rm(syntheticRoot, { recursive: true, force: true });
  }
});

test('scripts/check-doc-drift.mjs catches stale Klaviyo revision 2024-10-15 in packages/commerce-mcp/README.md when present', async () => {
  const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
  const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
  const syntheticRoot = await mkdtemp(join(tmpdir(), 'flows-commerce-mcp-drift-'));
  try {
    await mkdir(join(syntheticRoot, 'docs'), { recursive: true });
    for (const relPath of [
      'README.md',
      'docs/AGENT-FIRST-GUIDE.md',
      'docs/MIGRATING-FROM-N8N.md',
      'docs/MIGRATING-FROM-SHOPIFY-FLOW.md',
      'docs/ESTATE-COMPATIBILITY.md',
      'docs/SHOPIFY-QUICKSTART.md',
      'package.json',
    ]) {
      await writeFile(join(syntheticRoot, relPath), await readFile(join(repoRoot, relPath), 'utf8'));
    }

    // Without packages/commerce-mcp/README.md, check-doc-drift.mjs passes cleanly (guarded for origin/main).
    const absentRun = spawnSync(
      process.execPath,
      ['../../scripts/check-doc-drift.mjs', '--root', syntheticRoot],
      { cwd: pkgRoot, encoding: 'utf8' },
    );
    assert.equal(absentRun.status, 0, `Expected pass when commerce-mcp README absent: ${absentRun.stderr}`);

    // Synthetic stale packages/commerce-mcp/README.md containing 2024-10-15 must fail closed.
    await mkdir(join(syntheticRoot, 'packages/commerce-mcp'), { recursive: true });
    const mcpReadmePath = join(syntheticRoot, 'packages/commerce-mcp/README.md');
    await writeFile(mcpReadmePath, '# commerce-mcp\n\nKlaviyo API revision: `2024-10-15`.\n');
    const staleRun = spawnSync(
      process.execPath,
      ['../../scripts/check-doc-drift.mjs', '--root', syntheticRoot],
      { cwd: pkgRoot, encoding: 'utf8' },
    );
    assert.notEqual(staleRun.status, 0, 'Expected check-doc-drift.mjs to fail on stale 2024-10-15 Klaviyo revision');
    assert.match(staleRun.stderr, /\[commerce-mcp-stale-klaviyo-revision\]/);
    assert.match(staleRun.stderr, /\[commerce-mcp-klaviyo-revision-2026-07-15\]/);

    // Missing 2026-07-15 without 2024-10-15 must also fail.
    await writeFile(mcpReadmePath, '# commerce-mcp\n\nKlaviyo API revision: `2025-01-15`.\n');
    const missingCurrentRun = spawnSync(
      process.execPath,
      ['../../scripts/check-doc-drift.mjs', '--root', syntheticRoot],
      { cwd: pkgRoot, encoding: 'utf8' },
    );
    assert.notEqual(missingCurrentRun.status, 0, 'Expected check-doc-drift.mjs to fail when 2026-07-15 is missing');
    assert.match(missingCurrentRun.stderr, /\[commerce-mcp-klaviyo-revision-2026-07-15\]/);
    assert.doesNotMatch(missingCurrentRun.stderr, /\[commerce-mcp-stale-klaviyo-revision\]/);

    // Current revision 2026-07-15 with no stale 2024-10-15 passes cleanly.
    await writeFile(mcpReadmePath, '# commerce-mcp\n\nKlaviyo API revision: `2026-07-15`.\n');
    const currentRun = spawnSync(
      process.execPath,
      ['../../scripts/check-doc-drift.mjs', '--root', syntheticRoot],
      { cwd: pkgRoot, encoding: 'utf8' },
    );
    assert.equal(currentRun.status, 0, `Expected pass with 2026-07-15 revision: ${currentRun.stderr}`);
  } finally {
    await rm(syntheticRoot, { recursive: true, force: true });
  }
});

test('scripts/check-doc-drift.mjs guards Recharge V2 vs legacy X-Recharge-Hmac-Sha256 and canonical 166 ISO-4217 counts across core and optional docs', async () => {
  const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
  const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
  const syntheticRoot = await mkdtemp(join(tmpdir(), 'flows-recharge-iso-drift-'));
  try {
    await mkdir(join(syntheticRoot, 'docs'), { recursive: true });
    for (const relPath of [
      'README.md',
      'docs/AGENT-FIRST-GUIDE.md',
      'docs/MIGRATING-FROM-N8N.md',
      'docs/MIGRATING-FROM-SHOPIFY-FLOW.md',
      'docs/ESTATE-COMPATIBILITY.md',
      'docs/SHOPIFY-QUICKSTART.md',
      'package.json',
    ]) {
      await writeFile(join(syntheticRoot, relPath), await readFile(join(repoRoot, relPath), 'utf8'));
    }

    const runCheck = () =>
      spawnSync(process.execPath, ['../../scripts/check-doc-drift.mjs', '--root', syntheticRoot], {
        cwd: pkgRoot,
        encoding: 'utf8',
      });

    // Optional files absent -> passes cleanly (PR #87 standalone).
    const absentRun = runCheck();
    assert.equal(absentRun.status, 0, `Expected pass when optional docs absent: ${absentRun.stderr}`);

    // Optional files present with accurate Recharge V2 + legacy wording (both V2-first and legacy-first) and 166 ISO-4217 codes -> passes cleanly (merged main).
    await mkdir(join(syntheticRoot, 'packages/commerce-mcp'), { recursive: true });
    await mkdir(join(syntheticRoot, 'examples/standalone'), { recursive: true });
    const mcpReadmePath = join(syntheticRoot, 'packages/commerce-mcp/README.md');
    const standaloneReadmePath = join(syntheticRoot, 'examples/standalone/README.md');

    await writeFile(
      mcpReadmePath,
      [
        '# commerce-mcp',
        'Klaviyo API revision: `2026-07-15`.',
        'Currency minor-unit precision covers the canonical 166 active ISO-4217 Table A.1 decimal codes (excluding retired codes like BGN, ANG, HRK, SLL, ZWL).',
        'Latency target: 161 ms median on port 161 and 165 ms p95.',
      ].join('\n') + '\n',
    );
    await writeFile(
      standaloneReadmePath,
      [
        '# Standalone Workflows',
        'Currency conversion uses the canonical 166 active ISO-4217 Table A.1 decimal codes.',
        'Recharge supports V2 `X-Recharge-Webhook-Signature: t=<epoch>,v1=<hex>` + `X-Recharge-Webhook-Timestamp` (`HMAC-SHA256(clientSecret, "<timestamp>.<rawBody>")`, not plain HMAC-SHA256 over the raw body) and legacy `X-Recharge-Hmac-Sha256` (`SHA-256(clientSecret + rawBody)`).',
        'Alternatively, legacy `X-Recharge-Hmac-Sha256` (`SHA-256(clientSecret + rawBody)`) is verified alongside V2 `X-Recharge-Webhook-Signature` (`HMAC-SHA256(clientSecret, "<timestamp>.<rawBody>")`).',
        'Supports Recharge (`X-Recharge-Webhook-Signature` V2 and `X-Recharge-Hmac-Sha256` legacy `SHA-256(clientSecret + rawBody)`) and Shopify (`X-Shopify-Hmac-Sha256`, HMAC-SHA256 over raw body).',
      ].join('\n') + '\n',
    );
    const accurateMergedRun = runCheck();
    assert.equal(accurateMergedRun.status, 0, `Expected accurate merged docs to pass: ${accurateMergedRun.stderr}`);

    // Stale legacy Recharge claims in optional examples/standalone/README.md must fail closed.
    const staleRechargeCases = [
      'Recharge failed-charge recovery uses `X-Recharge-Hmac-Sha256` HMAC-SHA256 verification.\n',
      'Supports native HMAC-SHA256 webhooks for Shopify (`X-Shopify-Hmac-Sha256`),\nLoop Returns (`X-Loop-Signature`), and Recharge (`X-Recharge-Hmac-Sha256`).\n',
      'Recharge supports V2 `X-Recharge-Webhook-Signature` (`HMAC-SHA256(clientSecret, "<timestamp>.<rawBody>")`) and legacy `X-Recharge-Hmac-Sha256` (`HMAC-SHA256(clientSecret, rawBody)`).\n',
      'Recharge webhooks verify HMAC-SHA256 over the raw body.\n',
    ];
    for (const staleText of staleRechargeCases) {
      await writeFile(standaloneReadmePath, `# Standalone Workflows\n\n${staleText}`);
      const staleRechargeRun = runCheck();
      assert.notEqual(staleRechargeRun.status, 0, `Expected failure for stale Recharge claim: ${staleText}`);
      assert.match(staleRechargeRun.stderr, /\[stale-recharge-legacy-hmac\]/, staleText);
    }

    // Stale Recharge V2 body-only HMAC descriptions (without <timestamp>.<rawBody>) must fail closed across optional AND core docs.
    const staleRechargeV2Cases = [
      'Recharge V2 (`X-Recharge-Webhook-Signature`) verifies `HMAC-SHA256(clientSecret, rawBody)`.\n',
      'Recharge verifies `X-Recharge-Webhook-Signature` with HMAC-SHA256 over the raw body.\n',
      'Recharge V2 uses HMAC-SHA256 over raw request bytes on `X-Recharge-Webhook-Signature`.\n',
      'Verifies `X-Recharge-Webhook-Signature` using body-only HMAC-SHA256.\n',
      'Supports HMAC-SHA256 over the raw body for Shopify (`X-Shopify-Hmac-Sha256`), Loop Returns (`X-Loop-Signature`), and Recharge (`X-Recharge-Webhook-Signature`).\n',
      'Recharge V2 (`X-Recharge-Webhook-Signature`) verifies HMAC-SHA256 without a timestamp.\n',
    ];
    for (const staleV2Text of staleRechargeV2Cases) {
      await writeFile(standaloneReadmePath, `# Standalone Workflows\n\n${staleV2Text}`);
      const staleV2Standalone = runCheck();
      assert.notEqual(staleV2Standalone.status, 0, `Expected failure in standalone README for stale Recharge V2 claim: ${staleV2Text}`);
      assert.match(staleV2Standalone.stderr, /\[stale-recharge-v2-hmac\]/, staleV2Text);
    }
    // Also verify stale Recharge V2 body-only HMAC fails in packages/commerce-mcp/README.md and core README.md.
    await writeFile(standaloneReadmePath, '# Standalone Workflows\n');
    await writeFile(
      mcpReadmePath,
      '# commerce-mcp\n\nKlaviyo API revision: `2026-07-15`.\nRecharge V2 (`X-Recharge-Webhook-Signature`) verifies HMAC-SHA256 over the raw body.\n',
    );
    const staleV2Mcp = runCheck();
    assert.notEqual(staleV2Mcp.status, 0, 'Expected failure in commerce-mcp README for stale Recharge V2 body-only HMAC');
    assert.match(staleV2Mcp.stderr, /\[stale-recharge-v2-hmac\]/);

    const cleanMcpReadme = '# commerce-mcp\n\nKlaviyo API revision: `2026-07-15`.\nSupports 166 active ISO-4217 currencies.\n';
    await writeFile(mcpReadmePath, cleanMcpReadme);
    const origReadme = await readFile(join(repoRoot, 'README.md'), 'utf8');
    await writeFile(
      join(syntheticRoot, 'README.md'),
      `${origReadme}\nRecharge V2 (\`X-Recharge-Webhook-Signature\`) verifies \`HMAC-SHA256(clientSecret, rawBody)\`.\n`,
    );
    const staleV2Core = runCheck();
    assert.notEqual(staleV2Core.status, 0, 'Expected failure in core README.md for stale Recharge V2 body-only HMAC');
    assert.match(staleV2Core.stderr, /\[stale-recharge-v2-hmac\]/);
    await writeFile(join(syntheticRoot, 'README.md'), origReadme);

    // Arbitrary wrong ISO-4217 active counts (161, 165, 167) must fail closed in BOTH packages/commerce-mcp/README.md AND examples/standalone/README.md AND core docs.
    for (const wrongCount of [161, 165, 167]) {
      await writeFile(standaloneReadmePath, '# Standalone Workflows\n');
      await writeFile(
        mcpReadmePath,
        `# commerce-mcp\n\nKlaviyo API revision: \`2026-07-15\`.\nSupports all ${wrongCount} active ISO-4217 currencies.\n`,
      );
      const staleIsoMcp = runCheck();
      assert.notEqual(staleIsoMcp.status, 0, `Expected failure in commerce-mcp README for ${wrongCount} active ISO-4217`);
      assert.match(staleIsoMcp.stderr, /\[stale-iso4217-count\]/, `commerce-mcp ${wrongCount}`);

      await writeFile(mcpReadmePath, cleanMcpReadme);
      await writeFile(
        standaloneReadmePath,
        `# Standalone Workflows\n\nCurrency precision covers ${wrongCount} active ISO-4217 Table A.1 codes.\n`,
      );
      const staleIsoStandalone = runCheck();
      assert.notEqual(staleIsoStandalone.status, 0, `Expected failure in standalone README for ${wrongCount} active ISO-4217`);
      assert.match(staleIsoStandalone.stderr, /\[stale-iso4217-count\]/, `standalone ${wrongCount}`);
    }

    // Core README.md with arbitrary wrong ISO-4217 active count (165) must also fail closed.
    await writeFile(standaloneReadmePath, '# Standalone Workflows\nSupports 166 active ISO-4217 currencies.\n');
    await writeFile(mcpReadmePath, cleanMcpReadme);
    await writeFile(
      join(syntheticRoot, 'README.md'),
      `${origReadme}\nSupports 165 active ISO-4217 currencies.\n`,
    );
    const staleIsoCore = runCheck();
    assert.notEqual(staleIsoCore.status, 0, 'Expected failure in core README.md for 165 active ISO-4217');
    assert.match(staleIsoCore.stderr, /\[stale-iso4217-count\]/);

    // Restore accurate core + optional docs -> passes cleanly.
    await writeFile(join(syntheticRoot, 'README.md'), origReadme);
    const finalPassRun = runCheck();
    assert.equal(finalPassRun.status, 0, `Expected accurate restored docs to pass: ${finalPassRun.stderr}`);
  } finally {
    await rm(syntheticRoot, { recursive: true, force: true });
  }
});

test('parseJsonPreservingUnsafeIds preserves 64-bit integer IDs losslessly without disturbing safe numbers, floats, or strings', () => {
  const parsed = parseJsonPreservingUnsafeIds(
    '{"payload":{"id":9007199254740993,"neg":-9007199254740993,"safeMax":9007199254740991,"safeMin":-9007199254740991,"decimal":12345678901234567.5,"exp":12345678901234567e1,"str":"order \\"9007199254740993\\"","arr":[9007199254740993,820982911946154501,42]}}',
  ) as {
    payload: {
      id: unknown;
      neg: unknown;
      safeMax: unknown;
      safeMin: unknown;
      decimal: unknown;
      exp: unknown;
      str: unknown;
      arr: unknown[];
    };
  };
  assert.strictEqual(parsed.payload.id, '9007199254740993');
  assert.strictEqual(parsed.payload.neg, '-9007199254740993');
  assert.strictEqual(parsed.payload.safeMax, 9007199254740991);
  assert.strictEqual(parsed.payload.safeMin, -9007199254740991);
  assert.strictEqual(typeof parsed.payload.decimal, 'number');
  assert.strictEqual(typeof parsed.payload.exp, 'number');
  assert.strictEqual(parsed.payload.str, 'order "9007199254740993"');
  assert.deepStrictEqual(parsed.payload.arr, ['9007199254740993', '820982911946154501', 42]);

  // Malformed JSON (including bare numeric object keys) must still fail closed.
  assert.throws(() => parseJsonPreservingUnsafeIds('{9007199254740993: 1}'), SyntaxError);
  assert.throws(() => parseJsonPreservingUnsafeIds('{"id": 9007199254740993'), SyntaxError);
});

test('test --input preserves 64-bit integer IDs, warns on shadowed pinData, and --ignore-pins bypasses static non-trigger pins', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-ignore-pins-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });
  const schemaHash = `sha256:${'e'.repeat(64)}`;
  const vipTierFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'vip-spend-tier-test',
    title: 'VIP spend tier with pinned order lookup',
    tenant: { connectProfileSlug: 'store-primary' },
    pinData: {
      on_order_paid: {
        provider: 'shopify',
        eventType: 'orders/paid',
        payload: { id: '820982911946154500', total_price: '610.00' },
      },
      get_order: {
        id: 'gid://shopify/Order/820982911946154500',
        total_cents: 61000,
      },
    },
    trigger: { id: 'on_order_paid', type: 'webhook', provider: 'shopify', topic: 'orders/paid' },
    nodes: [
      {
        id: 'extract_order',
        type: 'code',
        language: 'javascript',
        code: 'export default function run(input) { return { order_id: input.order_id, total_cents: Math.round(Number(input.total_price ?? 0) * 100) }; }',
        input: {
          order_id: { $expr: 'trigger.payload.id' },
          total_price: { $expr: 'trigger.payload.total_price' },
        },
      },
      {
        id: 'get_order',
        type: 'query',
        tool: 'shopify_get_order',
        schemaHash,
        sideEffects: 'none',
        args: { order_id: { $expr: 'steps.extract_order.output.order_id' } },
      },
      {
        id: 'resolve_total',
        type: 'transform',
        input: {},
        fields: {
          total_cents: { $expr: 'coalesce(steps.get_order.output.total_cents, steps.extract_order.output.total_cents)' },
        },
      },
      {
        id: 'spend_tier',
        type: 'switch',
        cases: [
          {
            port: 'platinum',
            condition: {
              op: 'gte',
              path: 'steps.resolve_total.output.total_cents',
              value: 50000,
            },
          },
          {
            port: 'gold',
            condition: {
              op: 'gte',
              path: 'steps.resolve_total.output.total_cents',
              value: 20000,
            },
          },
        ],
      },
      {
        id: 'tag_platinum',
        type: 'connect_tool',
        tool: 'shopify_add_order_tag',
        schemaHash,
        sideEffects: 'idempotent',
        args: { order_id: { $expr: 'steps.extract_order.output.order_id' }, tag: 'spend-platinum' },
      },
      {
        id: 'tag_gold',
        type: 'connect_tool',
        tool: 'shopify_add_order_tag',
        schemaHash,
        sideEffects: 'idempotent',
        args: { order_id: { $expr: 'steps.extract_order.output.order_id' }, tag: 'spend-gold' },
      },
      {
        id: 'tag_standard',
        type: 'connect_tool',
        tool: 'shopify_add_order_tag',
        schemaHash,
        sideEffects: 'idempotent',
        args: { order_id: { $expr: 'steps.extract_order.output.order_id' }, tag: 'spend-standard' },
      },
    ],
    edges: [
      { from: 'on_order_paid', port: 'out', to: 'extract_order' },
      { from: 'extract_order', port: 'out', to: 'get_order' },
      { from: 'get_order', port: 'out', to: 'resolve_total' },
      { from: 'resolve_total', port: 'out', to: 'spend_tier' },
      { from: 'spend_tier', port: 'platinum', to: 'tag_platinum' },
      { from: 'spend_tier', port: 'gold', to: 'tag_gold' },
      { from: 'spend_tier', port: 'default', to: 'tag_standard' },
    ],
  };

  const flowPath = join(workDir, 'vip-tier.flow.json');
  await writeFile(flowPath, JSON.stringify(vipTierFlow));

  const customInputRaw = '{"payload":{"id":9007199254740993,"total_price":"10.00"}}';
  const customInputPath = join(workDir, 'custom-10.json');
  await writeFile(customInputPath, customInputRaw);

  // 1. Default run (no --input): uses static pinData ($610) -> platinum branch, no pinWarnings, simulatedDecisionPathVerified=true.
  const defaultRun = capture();
  assert.equal(await runCli(['test', flowPath, '--dry-run'], defaultRun.io), 0);
  const defaultBody = JSON.parse(defaultRun.out()) as {
    ok: boolean;
    simulatedDecisionPathVerified: boolean;
    businessOutcomeVerified: boolean;
    liveProviderVerified: boolean;
    requiredFixtures: string[];
    pinWarnings?: string[];
    steps: Array<{ nodeId: string; usedPinData: boolean }>;
  };
  assert.equal(defaultBody.ok, true);
  assert.equal(defaultBody.simulatedDecisionPathVerified, true);
  assert.equal(defaultBody.businessOutcomeVerified, true);
  assert.equal(defaultBody.liveProviderVerified, false);
  assert.deepEqual(defaultBody.requiredFixtures, []);
  assert.equal(defaultBody.pinWarnings, undefined);
  assert.equal(defaultRun.err(), '');
  assert.ok(defaultBody.steps.some(s => s.nodeId === 'tag_platinum'));

  // 2. Custom --input WITHOUT --ignore-pins: preserves 64-bit ID verbatim, shadowed by pinData.get_order, and emits pinWarnings!
  const shadowedRun = capture();
  assert.equal(await runCli(['test', flowPath, '--input', customInputRaw, '--dry-run'], shadowedRun.io), 0);
  const shadowedBody = JSON.parse(shadowedRun.out()) as {
    ok: boolean;
    simulatedDecisionPathVerified: boolean;
    businessOutcomeVerified: boolean;
    liveProviderVerified: boolean;
    requiredFixtures: string[];
    pinWarnings?: string[];
    steps: Array<{ nodeId: string; usedPinData: boolean; output?: Record<string, unknown> }>;
  };
  assert.equal(shadowedBody.ok, true);
  assert.equal(shadowedBody.simulatedDecisionPathVerified, false);
  assert.equal(shadowedBody.businessOutcomeVerified, false);
  assert.equal(shadowedBody.liveProviderVerified, false);
  assert.deepEqual(shadowedBody.requiredFixtures, []);
  const extractShadowed = shadowedBody.steps.find(s => s.nodeId === 'extract_order');
  assert.strictEqual(extractShadowed?.output?.order_id, '9007199254740993');
  assert.equal(shadowedBody.steps.find(s => s.nodeId === 'get_order')?.usedPinData, true);
  assert.ok(shadowedBody.steps.some(s => s.nodeId === 'tag_platinum'));
  assert.ok(Array.isArray(shadowedBody.pinWarnings) && shadowedBody.pinWarnings.length === 2);
  assert.match(shadowedBody.pinWarnings[0]!, /get_order/);
  assert.match(shadowedBody.pinWarnings[0]!, /ignorePins/);
  assert.match(shadowedBody.pinWarnings[1]!, /Pin ID mismatch on step "get_order"/);
  assert.match(shadowedBody.pinWarnings[1]!, /9007199254740993/);
  assert.match(shadowedBody.pinWarnings[1]!, /gid:\/\/shopify\/Order\/820982911946154500/);
  assert.match(shadowedRun.err(), /Warning:.*get_order.*ignorePins/);
  assert.match(shadowedRun.err(), /Warning:.*Pin ID mismatch on step "get_order"/);
  assert.match(shadowedRun.err(), /simulatedDecisionPathVerified=false/);
  assert.match(shadowedRun.err(), /liveProviderVerified=false/);

  // 2b. Custom --input WITHOUT --ignore-pins WITH --strict exits 1 due to pinWarnings.
  const shadowedStrict = capture();
  assert.equal(await runCli(['test', flowPath, '--input', customInputRaw, '--strict', '--dry-run'], shadowedStrict.io), 1);
  const shadowedStrictBody = JSON.parse(shadowedStrict.out()) as {
    ok: boolean;
    simulatedDecisionPathVerified: boolean;
    businessOutcomeVerified: boolean;
    liveProviderVerified: boolean;
  };
  assert.equal(shadowedStrictBody.ok, true);
  assert.equal(shadowedStrictBody.simulatedDecisionPathVerified, false);
  assert.equal(shadowedStrictBody.businessOutcomeVerified, false);
  assert.equal(shadowedStrictBody.liveProviderVerified, false);
  assert.match(shadowedStrict.err(), /Strict test failed: simulatedDecisionPathVerified=false/);

  // 3. Custom --input WITH --ignore-pins (inline JSON): preserves 64-bit ID verbatim, routes $10 order to standard,
  // emits simulatedDecisionPathVerified=false + liveProviderVerified=false + requiredFixtures=['get_order'], and exits 0 by default!
  const ignoredInline = capture();
  assert.equal(
    await runCli(['test', flowPath, '--input', customInputRaw, '--ignore-pins', '--dry-run'], ignoredInline.io),
    0,
  );
  const ignoredBody = JSON.parse(ignoredInline.out()) as {
    ok: boolean;
    simulatedDecisionPathVerified: boolean;
    businessOutcomeVerified: boolean;
    liveProviderVerified: boolean;
    requiredFixtures: string[];
    pinWarnings?: string[];
    steps: Array<{ nodeId: string; usedPinData: boolean; output?: Record<string, unknown> }>;
    provenance: DryRunProvenanceSummary;
  };
  assert.equal(ignoredBody.ok, true);
  assert.equal(ignoredBody.simulatedDecisionPathVerified, false);
  assert.equal(ignoredBody.businessOutcomeVerified, false);
  assert.equal(ignoredBody.liveProviderVerified, false);
  assert.deepEqual(ignoredBody.requiredFixtures, ['get_order']);
  assert.equal(ignoredBody.pinWarnings, undefined);
  assert.equal(ignoredInline.err().includes('Warning:'), false);
  assert.match(ignoredInline.err(), /simulatedDecisionPathVerified=false/);
  assert.match(ignoredInline.err(), /liveProviderVerified=false/);
  assert.match(ignoredInline.err(), /spend_tier/);
  assert.match(ignoredInline.err(), /get_order/);
  assert.strictEqual(ignoredBody.steps.find(s => s.nodeId === 'extract_order')?.output?.order_id, '9007199254740993');
  assert.equal(ignoredBody.steps.find(s => s.nodeId === 'get_order')?.usedPinData, false);
  assert.equal(ignoredBody.steps.some(s => s.nodeId === 'tag_platinum'), false);
  assert.ok(ignoredBody.steps.some(s => s.nodeId === 'tag_standard'));
  assert.strictEqual(ignoredBody.provenance.counts.pinned, 0);

  // 3b. Same unpinned lookup flow WITH --ignore-pins AND --strict exits 1 with actionable message naming inconclusive & requiredFixtures!
  const ignoredStrict = capture();
  assert.equal(
    await runCli(['test', flowPath, '--input', customInputRaw, '--ignore-pins', '--strict', '--dry-run'], ignoredStrict.io),
    1,
  );
  const ignoredStrictBody = JSON.parse(ignoredStrict.out()) as {
    ok: boolean;
    simulatedDecisionPathVerified: boolean;
    businessOutcomeVerified: boolean;
    liveProviderVerified: boolean;
    requiredFixtures: string[];
    provenance: DryRunProvenanceSummary;
  };
  assert.equal(ignoredStrictBody.ok, true);
  assert.equal(ignoredStrictBody.simulatedDecisionPathVerified, false);
  assert.equal(ignoredStrictBody.businessOutcomeVerified, false);
  assert.equal(ignoredStrictBody.liveProviderVerified, false);
  assert.deepEqual(ignoredStrictBody.requiredFixtures, ['get_order']);
  assert.deepEqual(ignoredStrictBody.provenance.inconclusive, ['spend_tier']);
  assert.match(ignoredStrict.err(), /Strict test failed: simulatedDecisionPathVerified=false/);
  assert.match(ignoredStrict.err(), /inconclusive=\[spend_tier\]/);
  assert.match(ignoredStrict.err(), /requiredFixtures=\[get_order\]/);

  // 4. Custom --input from a file path WITH --ignore-pins also preserves 64-bit ID verbatim.
  const ignoredFile = capture();
  assert.equal(
    await runCli(['test', flowPath, '--input', customInputPath, '--ignore-pins', '--dry-run'], ignoredFile.io),
    0,
  );
  const ignoredFileBody = JSON.parse(ignoredFile.out()) as {
    ok: boolean;
    simulatedDecisionPathVerified: boolean;
    businessOutcomeVerified: boolean;
    liveProviderVerified: boolean;
    requiredFixtures: string[];
    steps: Array<{ nodeId: string; output?: Record<string, unknown> }>;
  };
  assert.equal(ignoredFileBody.ok, true);
  assert.equal(ignoredFileBody.simulatedDecisionPathVerified, false);
  assert.equal(ignoredFileBody.businessOutcomeVerified, false);
  assert.equal(ignoredFileBody.liveProviderVerified, false);
  assert.deepEqual(ignoredFileBody.requiredFixtures, ['get_order']);
  assert.strictEqual(ignoredFileBody.steps.find(s => s.nodeId === 'extract_order')?.output?.order_id, '9007199254740993');
  assert.ok(ignoredFileBody.steps.some(s => s.nodeId === 'tag_standard'));
  assert.equal(ignoredFileBody.steps.some(s => s.nodeId === 'tag_platinum'), false);

  // 5. --ignore-pins WITHOUT --input retains pinData[trigger.id] while stripping non-trigger pins.
  const triggerOnlyPinRun = capture();
  assert.equal(await runCli(['test', flowPath, '--ignore-pins', '--dry-run'], triggerOnlyPinRun.io), 0);
  const triggerOnlyBody = JSON.parse(triggerOnlyPinRun.out()) as {
    ok: boolean;
    steps: Array<{ nodeId: string; usedPinData: boolean; output?: Record<string, unknown> }>;
  };
  assert.equal(triggerOnlyBody.ok, true);
  assert.strictEqual(triggerOnlyBody.steps.find(s => s.nodeId === 'extract_order')?.output?.order_id, '820982911946154500');
  assert.equal(triggerOnlyBody.steps.find(s => s.nodeId === 'get_order')?.usedPinData, false);
  assert.ok(triggerOnlyBody.steps.some(s => s.nodeId === 'tag_platinum'));

  // 5b. Custom --trigger canonically equal to pinData[trigger.id] (different key order) emits 0 pinWarnings and exits 0 under --strict.
  const matchingTriggerPath = join(workDir, 'matching-trigger.json');
  await writeFile(
    matchingTriggerPath,
    JSON.stringify({
      payload: { total_price: '610.00', id: '820982911946154500' },
      eventType: 'orders/paid',
      provider: 'shopify',
    }),
  );
  const matchingTriggerRun = capture();
  assert.equal(
    await runCli(['test', flowPath, '--trigger', matchingTriggerPath, '--dry-run', '--strict'], matchingTriggerRun.io),
    0,
  );
  const matchingTriggerBody = JSON.parse(matchingTriggerRun.out()) as {
    ok: boolean;
    simulatedDecisionPathVerified: boolean;
    pinWarnings?: string[];
  };
  assert.equal(matchingTriggerBody.ok, true);
  assert.equal(matchingTriggerBody.simulatedDecisionPathVerified, true);
  assert.equal(matchingTriggerBody.pinWarnings, undefined);

  // 5c. Custom --trigger that skips a statically pinned branch emits 0 pinWarnings and exits 0 under --strict (aligned with simulator.ts).
  const conditionalPinnedFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'conditional-pinned-branch',
    title: 'Conditional pinned lookup branch',
    tenant: { connectProfileSlug: 'store-primary' },
    pinData: {
      on_order: { payload: { total_price: 340 } },
      fetch_details: { tier: 'vip' },
    },
    trigger: { id: 'on_order', type: 'webhook', provider: 'shopify', topic: 'orders/create' },
    nodes: [
      {
        id: 'is_high_value',
        type: 'branch',
        condition: { op: 'gte', path: 'trigger.payload.total_price', value: 250 },
      },
      {
        id: 'fetch_details',
        type: 'http_request',
        method: 'GET',
        url: 'https://ops.store.example/orders/lookup',
      },
    ],
    edges: [
      { from: 'on_order', port: 'out', to: 'is_high_value' },
      { from: 'is_high_value', port: 'true', to: 'fetch_details' },
    ],
  };
  const condFlowPath = join(workDir, 'conditional-pinned.flow.json');
  const lowTriggerPath = join(workDir, 'low-trigger.json');
  await writeFile(condFlowPath, JSON.stringify(conditionalPinnedFlow));
  await writeFile(lowTriggerPath, JSON.stringify({ payload: { total_price: 5 } }));
  const skippedBranchRun = capture();
  assert.equal(
    await runCli(['test', condFlowPath, '--trigger', lowTriggerPath, '--dry-run', '--strict'], skippedBranchRun.io),
    0,
  );
  const skippedBranchBody = JSON.parse(skippedBranchRun.out()) as {
    ok: boolean;
    simulatedDecisionPathVerified: boolean;
    pinWarnings?: string[];
    steps: Array<{ nodeId: string }>;
  };
  assert.equal(skippedBranchBody.ok, true);
  assert.equal(skippedBranchBody.simulatedDecisionPathVerified, true);
  assert.equal(skippedBranchBody.pinWarnings, undefined);
  assert.equal(skippedBranchBody.steps.some(s => s.nodeId === 'fetch_details'), false);

  // 6. Reject combining --trigger with --input and reject test-only flags on other commands.
  for (const [argv, pattern] of [
    [['test', flowPath, '--trigger', customInputPath, '--input', customInputRaw], /--trigger cannot be combined with --input/],
    [['validate', flowPath, '--ignore-pins'], /--ignore-pins is only supported by test/],
    [['validate', flowPath, '--strict'], /--strict is only supported by test/],
    [['validate', flowPath, '--input', customInputRaw], /--input is only supported by test/],
    [['validate', flowPath, '--trigger', customInputPath], /--trigger is only supported by test/],
  ] as Array<[string[], RegExp]>) {
    const failed = capture();
    assert.equal(await runCli(argv, failed.io), 1, argv.join(' '));
    assert.match(JSON.parse(failed.err()).error, pattern, argv.join(' '));
  }
});

test('test --dry-run uses simulator pinWarnings as the single canonical policy for noop pins and entity-ID mismatches (P2-09)', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-pin-parity-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });

  // Counterexample 1: custom trigger with an executed pinned noop step -> 0 pinWarnings in BOTH simulator and CLI (--strict succeeds).
  const pinnedNoopFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'pinned-noop-parity',
    title: 'Pinned noop parity',
    tenant: { connectProfileSlug: 'store-primary' },
    pinData: {
      on_event: { id: '100' },
      mark_done: { ok: true, note: 'static-noop-pin' },
    },
    trigger: { id: 'on_event', type: 'manual' },
    nodes: [
      { id: 'mark_done', type: 'noop', output: { ok: true } },
    ],
    edges: [
      { from: 'on_event', port: 'out', to: 'mark_done' },
    ],
  };
  const noopFlowPath = join(workDir, 'pinned-noop.flow.json');
  const noopTriggerPath = join(workDir, 'noop-trigger.json');
  const noopTrigger = { id: '999' };
  await writeFile(noopFlowPath, JSON.stringify(pinnedNoopFlow));
  await writeFile(noopTriggerPath, JSON.stringify(noopTrigger));

  const simNoop = await simulateFlowDryRun(pinnedNoopFlow, { triggerPayload: noopTrigger });
  assert.equal(simNoop.ok, true);
  assert.equal(simNoop.pinWarnings, undefined);
  assert.equal(simNoop.steps.find(s => s.nodeId === 'mark_done')?.usedPinData, true);

  const cliNoopCap = capture();
  assert.equal(
    await runCli(['test', noopFlowPath, '--trigger', noopTriggerPath, '--dry-run', '--strict'], cliNoopCap.io),
    0,
  );
  assert.equal(cliNoopCap.err(), '');
  const cliNoopBody = JSON.parse(cliNoopCap.out()) as {
    ok: boolean;
    simulatedDecisionPathVerified: boolean;
    pinWarnings?: string[];
    steps: Array<{ nodeId: string; usedPinData: boolean }>;
  };
  assert.equal(cliNoopBody.ok, true);
  assert.equal(cliNoopBody.simulatedDecisionPathVerified, true);
  assert.equal(cliNoopBody.pinWarnings, undefined);
  assert.deepEqual(cliNoopBody.pinWarnings ?? [], simNoop.pinWarnings ?? []);
  assert.equal(cliNoopBody.steps.find(s => s.nodeId === 'mark_done')?.usedPinData, true);

  // Counterexample 2: custom ID "456" with pinned http_request returning order_id "123" -> exact same 2 warnings (including entity-ID mismatch) in BOTH simulator and CLI.
  const pinnedHttpFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'pinned-http-id-mismatch-parity',
    title: 'Pinned HTTP ID mismatch parity',
    tenant: { connectProfileSlug: 'store-primary' },
    pinData: {
      on_order: { id: '123' },
      fetch_order: { order_id: '123', status: 'paid' },
    },
    trigger: { id: 'on_order', type: 'webhook', provider: 'shopify', topic: 'orders/create' },
    nodes: [
      {
        id: 'fetch_order',
        type: 'http_request',
        method: 'GET',
        url: 'https://ops.store.example/orders/lookup',
      },
    ],
    edges: [
      { from: 'on_order', port: 'out', to: 'fetch_order' },
    ],
  };
  const httpFlowPath = join(workDir, 'pinned-http.flow.json');
  const httpTrigger = { id: '456' };
  await writeFile(httpFlowPath, JSON.stringify(pinnedHttpFlow));

  const simHttp = await simulateFlowDryRun(pinnedHttpFlow, { triggerPayload: httpTrigger });
  assert.equal(simHttp.ok, true);
  assert.equal(simHttp.pinWarnings?.length, 2);
  assert.match(simHttp.pinWarnings![0]!, /fetch_order/);
  assert.match(simHttp.pinWarnings![1]!, /Pin ID mismatch on step "fetch_order"/);
  assert.match(simHttp.pinWarnings![1]!, /456/);
  assert.match(simHttp.pinWarnings![1]!, /123/);

  const cliHttpCap = capture();
  assert.equal(
    await runCli(['test', httpFlowPath, '--input', JSON.stringify(httpTrigger), '--dry-run'], cliHttpCap.io),
    0,
  );
  const cliHttpBody = JSON.parse(cliHttpCap.out()) as {
    ok: boolean;
    simulatedDecisionPathVerified: boolean;
    pinWarnings?: string[];
  };
  assert.equal(cliHttpBody.ok, true);
  assert.equal(cliHttpBody.simulatedDecisionPathVerified, false);
  assert.deepEqual(cliHttpBody.pinWarnings, simHttp.pinWarnings);
  assert.equal(cliHttpBody.pinWarnings?.length, 2);
  assert.match(cliHttpCap.err(), /Warning:.*fetch_order/);
  assert.match(cliHttpCap.err(), /Warning:.*Pin ID mismatch on step "fetch_order".*456.*123/);

  const cliHttpStrictCap = capture();
  assert.equal(
    await runCli(['test', httpFlowPath, '--input', JSON.stringify(httpTrigger), '--dry-run', '--strict'], cliHttpStrictCap.io),
    1,
  );
  const cliHttpStrictBody = JSON.parse(cliHttpStrictCap.out()) as {
    ok: boolean;
    simulatedDecisionPathVerified: boolean;
    pinWarnings?: string[];
  };
  assert.equal(cliHttpStrictBody.ok, true);
  assert.equal(cliHttpStrictBody.simulatedDecisionPathVerified, false);
  assert.deepEqual(cliHttpStrictBody.pinWarnings, simHttp.pinWarnings);
  assert.match(cliHttpStrictCap.err(), /pinWarnings=2/);

  const simHttpIgnored = await simulateFlowDryRun(pinnedHttpFlow, {
    triggerPayload: httpTrigger,
    ignorePins: true,
  });
  const cliHttpIgnoredCap = capture();
  assert.equal(
    await runCli(['test', httpFlowPath, '--input', JSON.stringify(httpTrigger), '--ignore-pins', '--dry-run'], cliHttpIgnoredCap.io),
    0,
  );
  const cliHttpIgnoredBody = JSON.parse(cliHttpIgnoredCap.out()) as {
    pinWarnings?: string[];
  };
  assert.equal(simHttpIgnored.pinWarnings, undefined);
  assert.equal(cliHttpIgnoredBody.pinWarnings, undefined);
  assert.deepEqual(cliHttpIgnoredBody.pinWarnings ?? [], simHttpIgnored.pinWarnings ?? []);
});

test('test --strict succeeds (exit 0) with simulatedDecisionPathVerified=true and liveProviderVerified=false on a deterministic flow with 0 inconclusive steps and 0 pinWarnings', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-strict-pass-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });
  const deterministicFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'deterministic-strict-pass',
    title: 'Deterministic strict pass',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'calc',
        type: 'transform',
        input: {},
        fields: {
          order_id: { $expr: 'trigger.order_id' },
          total_cents: { $expr: 'trigger.total_cents' },
        },
      },
      {
        id: 'check_high',
        type: 'branch',
        condition: { op: 'gte', path: 'steps.calc.output.total_cents', value: 50000 },
      },
      { id: 'vip_done', type: 'noop', output: { tier: 'vip' } },
      { id: 'std_done', type: 'noop', output: { tier: 'standard' } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'calc' },
      { from: 'calc', port: 'out', to: 'check_high' },
      { from: 'check_high', port: 'true', to: 'vip_done' },
      { from: 'check_high', port: 'false', to: 'std_done' },
    ],
  };
  const flowPath = join(workDir, 'deterministic.flow.json');
  await writeFile(flowPath, JSON.stringify(deterministicFlow));

  const strictCap = capture();
  assert.equal(
    await runCli(
      ['test', flowPath, '--input', '{"order_id":9007199254740993,"total_cents":61000}', '--strict', '--dry-run'],
      strictCap.io,
    ),
    0,
  );
  assert.equal(strictCap.err(), '');
  const body = JSON.parse(strictCap.out()) as {
    ok: boolean;
    simulatedDecisionPathVerified: boolean;
    businessOutcomeVerified: boolean;
    liveProviderVerified: boolean;
    requiredFixtures: string[];
    provenance: DryRunProvenanceSummary;
    steps: Array<{ nodeId: string; output?: Record<string, unknown> }>;
  };
  assert.equal(body.ok, true);
  assert.equal(body.simulatedDecisionPathVerified, true);
  assert.equal(body.businessOutcomeVerified, true);
  assert.equal(body.liveProviderVerified, false);
  assert.deepEqual(body.requiredFixtures, []);
  assert.deepEqual(body.provenance.inconclusive, []);
  assert.strictEqual(body.steps.find(s => s.nodeId === 'calc')?.output?.order_id, '9007199254740993');
  assert.ok(body.steps.some(s => s.nodeId === 'vip_done'));
});

test('CLI JSON boundaries preserve 64-bit integer IDs (9007199254740993) verbatim across trigger payload, plan/apply, and API/SSE responses', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-lossless-all-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });

  // 1. trigger --payload file preserves 9007199254740993 verbatim in the HTTP request body AND API response.
  const triggerPayloadPath = join(workDir, 'large-id-payload.json');
  await writeFile(
    triggerPayloadPath,
    '{"order":{"id":9007199254740993,"customer_id":820982911946154501},"amount":500}',
  );
  let capturedTriggerBody = '';
  const trigCap = capture();
  trigCap.io.fetch = async (_input, init) => {
    capturedTriggerBody = typeof init?.body === 'string' ? init.body : '';
    return new Response(
      '{"jsonrpc":"2.0","id":1,"result":{"isError":false,"structuredContent":{"ok":true,"runRecordId":"run_big","providerOrderId":9007199254740993}}}',
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  assert.equal(
    await runCli(
      ['trigger', 'lookup-order', '--payload', triggerPayloadPath, '--mode', 'async', '--api', 'https://example.test', '--token', 'tok'],
      trigCap.io,
    ),
    0,
  );
  assert.equal(capturedTriggerBody.includes('9007199254740993'), true);
  assert.equal(capturedTriggerBody.includes('9007199254740992'), false);
  assert.equal(capturedTriggerBody.includes('820982911946154501'), true);
  const sentRpc = JSON.parse(capturedTriggerBody) as {
    params: { arguments: { payload: { order: { id: unknown; customer_id: unknown }; amount: unknown } } };
  };
  assert.strictEqual(sentRpc.params.arguments.payload.order.id, '9007199254740993');
  assert.strictEqual(sentRpc.params.arguments.payload.order.customer_id, '820982911946154501');
  assert.strictEqual(sentRpc.params.arguments.payload.amount, 500);
  const trigOut = JSON.parse(trigCap.out()) as { providerOrderId: unknown };
  assert.strictEqual(trigOut.providerOrderId, '9007199254740993');

  // 2. plan/apply JSON file loading preserves 9007199254740993 verbatim in the request body.
  const planFlowPath = join(workDir, 'plan-large-id.flow.json');
  await writeFile(
    planFlowPath,
    '{"schema":"archway.flows.definition.v1","slug":"large-id-plan","title":"Large ID","tenant":{"connectProfileSlug":"store-primary"},"trigger":{"id":"start","type":"manual"},"pinData":{"start":{"id":9007199254740993}},"nodes":[{"id":"done","type":"noop"}],"edges":[{"from":"start","port":"out","to":"done"}]}',
  );
  let capturedPlanBody = '';
  const planCap = capture();
  planCap.io.fetch = async (_input, init) => {
    capturedPlanBody = typeof init?.body === 'string' ? init.body : '';
    return new Response(
      '{"ok":true,"before_revision":"cfg_1","plan_hash":"' + 'a'.repeat(64) + '","sampleId":9007199254740993}',
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  assert.equal(await runCli(['plan', planFlowPath, '--api', 'https://example.test'], planCap.io), 0);
  assert.equal(capturedPlanBody.includes('9007199254740993'), true);
  assert.equal(capturedPlanBody.includes('9007199254740992'), false);
  assert.strictEqual((JSON.parse(planCap.out()) as { sampleId: unknown }).sampleId, '9007199254740993');

  // 3. runs & approvals API responses preserve 9007199254740993 verbatim.
  for (const cmd of [['runs'], ['approvals']] as const) {
    const cap = capture();
    cap.io.fetch = async () =>
      new Response(
        '{"ok":true,"runs":[{"id":"run_1","triggerPayload":{"orderId":9007199254740993}}]}',
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    assert.equal(await runCli([...cmd, '--api', 'https://example.test'], cap.io), 0, cmd[0]);
    assert.equal(cap.out().includes('9007199254740993'), true, cmd[0]);
    assert.equal(cap.out().includes('9007199254740992'), false, cmd[0]);
    const parsed = JSON.parse(cap.out()) as { runs: Array<{ triggerPayload: { orderId: unknown } }> };
    assert.strictEqual(parsed.runs[0]?.triggerPayload.orderId, '9007199254740993');
  }

  // 4. watch SSE stream preserves 9007199254740993 verbatim.
  const watchCap = capture();
  watchCap.io.fetch = async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: step\ndata: {"node_id":"extract","output":{"orderId":9007199254740993}}\n\n'));
        controller.enqueue(encoder.encode('event: done\ndata: {"run":{"id":"run_big","status":"succeeded"},"reason":"terminal"}\n\n'));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  assert.equal(await runCli(['watch', 'run_big', '--api', 'https://example.test'], watchCap.io), 0);
  assert.equal(watchCap.out().includes('9007199254740993'), true);
  assert.equal(watchCap.out().includes('9007199254740992'), false);
  const watchEvents = watchCap.out().trim().split('\n').map(line => JSON.parse(line) as { event: string; data: { output?: { orderId: unknown } } });
  assert.strictEqual(watchEvents[0]?.data.output?.orderId, '9007199254740993');
});

test('documented repo-root CLI invocations (node packages/cli/dist/index.js --version and pnpm run flows --version) exit 0', async () => {
  const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
  const pkg = JSON.parse(await readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')) as { version: string };

  const nodeRun = spawnSync(process.execPath, ['packages/cli/dist/index.js', '--version'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(nodeRun.status, 0, `node packages/cli/dist/index.js --version failed: ${nodeRun.stderr}`);
  assert.equal(nodeRun.stdout.trim(), pkg.version);

  const pnpmRun = spawnSync('pnpm', ['run', 'flows', '--version'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(pnpmRun.status, 0, `pnpm run flows --version failed: ${pnpmRun.stderr}`);
  assert.match(pnpmRun.stdout, new RegExp(`\\b${pkg.version.replace(/\./g, '\\.')}\\b`));
});

test('scripts/check-doc-drift.mjs guards docs/PRODUCTION-READINESS.md Developer preview framing and required ops anchors', async () => {
  const pkgRoot = fileURLToPath(new URL('..', import.meta.url));
  const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
  const syntheticRoot = await mkdtemp(join(tmpdir(), 'flows-prod-readiness-drift-'));
  try {
    await mkdir(join(syntheticRoot, 'docs'), { recursive: true });
    for (const relPath of [
      'README.md',
      'docs/AGENT-FIRST-GUIDE.md',
      'docs/MIGRATING-FROM-N8N.md',
      'docs/MIGRATING-FROM-SHOPIFY-FLOW.md',
      'docs/ESTATE-COMPATIBILITY.md',
      'docs/SHOPIFY-QUICKSTART.md',
    ]) {
      await writeFile(join(syntheticRoot, relPath), await readFile(join(repoRoot, relPath), 'utf8'));
    }

    await writeFile(
      join(syntheticRoot, 'docs/PRODUCTION-READINESS.md'),
      '# Ops Guide\n\nArchway Flows is production-ready out of the box.\n',
    );
    const badRun = spawnSync(
      process.execPath,
      ['../../scripts/check-doc-drift.mjs', '--root', syntheticRoot],
      { cwd: pkgRoot, encoding: 'utf8' },
    );
    assert.notEqual(badRun.status, 0, 'Expected check-doc-drift.mjs to reject premature production-ready wording and missing anchors');
    assert.match(badRun.stderr, /\[premature-production-ready\]/);
    assert.match(badRun.stderr, /\[prod-readiness-developer-preview\]/);
    assert.match(badRun.stderr, /\[prod-readiness-backup-drill\]/);
    assert.match(badRun.stderr, /\[prod-readiness-soak\]/);
    assert.match(badRun.stderr, /\[prod-readiness-replay\]/);
    assert.match(badRun.stderr, /\[prod-readiness-qualify-shopify\]/);

    await writeFile(
      join(syntheticRoot, 'docs/PRODUCTION-READINESS.md'),
      await readFile(join(repoRoot, 'docs/PRODUCTION-READINESS.md'), 'utf8'),
    );
    const okRun = spawnSync(
      process.execPath,
      ['../../scripts/check-doc-drift.mjs', '--root', syntheticRoot],
      { cwd: pkgRoot, encoding: 'utf8' },
    );
    assert.equal(okRun.status, 0, `Expected clean docs/PRODUCTION-READINESS.md to pass: ${okRun.stderr}`);
  } finally {
    await rm(syntheticRoot, { recursive: true, force: true });
  }
});

test('diff command ignores layout noise by default, supports --include-layout, flags governance risks, and exits 2 on --fail-on-risk', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-diff-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });

  const baseFlow = JSON.parse(await readFile(example, 'utf8')) as Record<string, unknown>;
  const beforePath = join(workDir, 'before.flow.json');
  const layoutOnlyPath = join(workDir, 'layout-only.flow.json');
  const riskyPath = join(workDir, 'risky.flow.json');
  const id64BeforePath = join(workDir, 'id64-before.flow.json');
  const id64AfterPath = join(workDir, 'id64-after.flow.json');

  await writeFile(beforePath, JSON.stringify(baseFlow, null, 2));

  const layoutOnly = structuredClone(baseFlow) as { ui: unknown };
  layoutOnly.ui = { positions: { on_order_created: { x: 40, y: 120 }, approve_hold: { x: 420, y: 120 } } };
  await writeFile(layoutOnlyPath, JSON.stringify(layoutOnly, null, 2));

  const layoutIgnored = capture();
  assert.equal(await runCli(['diff', beforePath, layoutOnlyPath, '--json', '--fail-on-risk'], layoutIgnored.io), 0);
  const layoutIgnoredOut = JSON.parse(layoutIgnored.out()) as {
    ok: boolean;
    riskGateFailed: boolean;
    metadata: { layoutChanged: boolean };
    summary: { hasChanges: boolean; hasRiskFlags: boolean };
  };
  assert.equal(layoutIgnoredOut.ok, true);
  assert.equal(layoutIgnoredOut.riskGateFailed, false);
  assert.equal(layoutIgnoredOut.summary.hasChanges, false);
  assert.equal(layoutIgnoredOut.summary.hasRiskFlags, false);
  assert.equal(layoutIgnoredOut.metadata.layoutChanged, true);

  const layoutIncluded = capture();
  assert.equal(await runCli(['diff', beforePath, layoutOnlyPath, '--include-layout', '--json'], layoutIncluded.io), 0);
  const layoutIncludedOut = JSON.parse(layoutIncluded.out()) as {
    ok: boolean;
    includeLayout: boolean;
    summary: { hasChanges: boolean; hasRiskFlags: boolean };
  };
  assert.equal(layoutIncludedOut.ok, true);
  assert.equal(layoutIncludedOut.includeLayout, true);
  assert.equal(layoutIncludedOut.summary.hasChanges, true);
  assert.equal(layoutIncludedOut.summary.hasRiskFlags, false);

  const risky = structuredClone(baseFlow) as {
    nodes: Array<Record<string, unknown>>;
    edges: Array<{ from: string; port: string; to: string }>;
  };
  // Drift schemaHash pin on fetch_order_context
  risky.nodes[1]!.schemaHash = `sha256:${'f'.repeat(64)}`;
  // Remove approval gate approve_hold
  risky.nodes = risky.nodes.filter(n => n.id !== 'approve_hold');
  // Add a new external write connect_tool
  risky.nodes.push({
    id: 'refund_order',
    type: 'connect_tool',
    tool: 'shopify_refund_order',
    schemaHash: `sha256:${'9'.repeat(64)}`,
    sideEffects: 'non_idempotent',
    idempotencyKey: { $expr: 'trigger.event_id' },
    args: {},
  });
  risky.edges = [
    { from: 'on_order_created', port: 'out', to: 'check_preorder_or_first' },
    { from: 'check_preorder_or_first', port: 'true', to: 'fetch_order_context' },
    { from: 'fetch_order_context', port: 'out', to: 'refund_order' },
  ];
  await writeFile(riskyPath, JSON.stringify(risky, null, 2));

  // Default run exits 0 and prints human-readable report
  const humanDiff = capture();
  assert.equal(await runCli(['diff', beforePath, riskyPath], humanDiff.io), 0);
  assert.equal(humanDiff.err(), '');
  assert.match(humanDiff.out(), /Risk flags \(3\):/);
  assert.match(humanDiff.out(), /new_external_write/);
  assert.match(humanDiff.out(), /removed_approval_gate/);
  assert.match(humanDiff.out(), /tool_schema_pin_changed/);

  // --fail-on-risk + --json exits 2 with structured riskFlags
  const riskJson = capture();
  assert.equal(await runCli(['diff', beforePath, riskyPath, '--fail-on-risk', '--json'], riskJson.io), 2);
  const riskPayload = JSON.parse(riskJson.out()) as {
    ok: boolean;
    riskGateFailed: boolean;
    riskFlags: Array<{ kind: string; target: string }>;
    summary: { hasChanges: boolean; hasRiskFlags: boolean; riskCount: number };
  };
  assert.equal(riskPayload.ok, false);
  assert.equal(riskPayload.riskGateFailed, true);
  assert.equal(riskPayload.summary.hasChanges, true);
  assert.equal(riskPayload.summary.hasRiskFlags, true);
  assert.equal(riskPayload.summary.riskCount, 3);
  assert.deepEqual(
    riskPayload.riskFlags.map(f => f.kind).sort(),
    ['new_external_write', 'removed_approval_gate', 'tool_schema_pin_changed'],
  );

  // --fail-on-risk human mode exits 2 and reports gate failure on stderr
  const riskHuman = capture();
  assert.equal(await runCli(['diff', beforePath, riskyPath, '--fail-on-risk'], riskHuman.io), 2);
  assert.match(riskHuman.err(), /Risk gate failed: 3 risk flag\(s\) detected/);

  // Lossless 64-bit integer IDs distinguish 9007199254740993 from 9007199254740994
  await writeFile(
    id64BeforePath,
    '{"schema":"archway.flows.definition.v1","slug":"id64","title":"ID64","tenant":{"connectProfileSlug":"store-primary"},"trigger":{"id":"start","type":"manual"},"nodes":[{"id":"n","type":"noop","value":9007199254740993}],"edges":[{"from":"start","port":"out","to":"n"}]}',
  );
  await writeFile(
    id64AfterPath,
    '{"schema":"archway.flows.definition.v1","slug":"id64","title":"ID64","tenant":{"connectProfileSlug":"store-primary"},"trigger":{"id":"start","type":"manual"},"nodes":[{"id":"n","type":"noop","value":9007199254740994}],"edges":[{"from":"start","port":"out","to":"n"}]}',
  );
  const id64Diff = capture();
  assert.equal(await runCli(['diff', id64BeforePath, id64AfterPath, '--json'], id64Diff.io), 0);
  const id64Payload = JSON.parse(id64Diff.out()) as {
    summary: { hasChanges: boolean; modifiedNodes: number };
    nodes: { modified: Array<{ id: string; changedFields: Array<{ field: string; before: string; after: string }> }> };
  };
  assert.equal(id64Payload.summary.hasChanges, true);
  assert.equal(id64Payload.summary.modifiedNodes, 1);
  assert.equal(id64Payload.nodes.modified[0]?.changedFields[0]?.before, '9007199254740993');
  assert.equal(id64Payload.nodes.modified[0]?.changedFields[0]?.after, '9007199254740994');

  // Error handling for missing args and unsupported flags
  for (const [argv, pattern] of [
    [['diff', beforePath], /diff requires two flow JSON file paths/],
    [['diff', beforePath, riskyPath, layoutOnlyPath], /Unexpected positional argument/],
    [['validate', beforePath, '--fail-on-risk'], /--include-layout and --fail-on-risk are only supported by diff/],
    [['validate', beforePath, '--include-layout'], /--include-layout and --fail-on-risk are only supported by diff/],
  ] as Array<[string[], RegExp]>) {
    const failed = capture();
    assert.equal(await runCli(argv, failed.io), 1, argv.join(' '));
    assert.match(JSON.parse(failed.err()).error, pattern);
  }
});

test('diff --fail-on-risk exits 2 on embedded subflow, nested for_each, and warranted agent_loop pin changes, and exits 0 when removing explicit fail onError', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-diff-v19-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });

  const pinA = `sha256:${'a'.repeat(64)}`;
  const pinB = `sha256:${'b'.repeat(64)}`;
  const pinC = `sha256:${'c'.repeat(64)}`;

  const subflowBase = {
    schema: 'archway.flows.definition.v1',
    slug: 'cli-subflow-risk',
    title: 'CLI Subflow Risk',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'run_child',
        type: 'subflow',
        flowSlug: 'child-ops',
        flowVersionId: 'ver_1',
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'child-ops',
          title: 'Child Ops',
          tenant: { connectProfileSlug: 'store-primary' },
          trigger: { id: 'child_start', type: 'subflow' },
          nodes: [
            { id: 'calc_score', type: 'code', code: 'return { score: 1 };' },
            { id: 'get_order', type: 'connect_tool', tool: 'shopify_get_order', schemaHash: pinA, sideEffects: 'none', onError: { strategy: 'fail' }, args: {} },
            { id: 'approve_hold', type: 'approval', governedTool: 'shopify_hold_order', governedSchemaHash: pinB },
            {
              id: 'loop_lines',
              type: 'for_each',
              items: { $expr: 'trigger.items' },
              body: {
                entry: 'noop_line',
                nodes: [{ id: 'noop_line', type: 'noop' }],
                edges: [],
              },
            },
          ],
          edges: [
            { from: 'child_start', port: 'out', to: 'calc_score' },
            { from: 'calc_score', port: 'out', to: 'get_order' },
            { from: 'get_order', port: 'out', to: 'approve_hold' },
            { from: 'approve_hold', port: 'approved', to: 'loop_lines' },
          ],
        },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'run_child' }],
  };

  const basePath = join(workDir, 'subflow-base.flow.json');
  await writeFile(basePath, JSON.stringify(subflowBase, null, 2));

  const runRiskCase = async (name: string, mutate: (doc: typeof subflowBase) => void, expectedKind: string, expectedTarget: string) => {
    const next = structuredClone(subflowBase);
    mutate(next);
    const nextPath = join(workDir, `${name}.flow.json`);
    await writeFile(nextPath, JSON.stringify(next, null, 2));
    const res = capture();
    assert.equal(await runCli(['diff', basePath, nextPath, '--fail-on-risk', '--json'], res.io), 2, name);
    const parsed = JSON.parse(res.out()) as {
      ok: boolean;
      riskGateFailed: boolean;
      riskFlags: Array<{ kind: string; target: string }>;
    };
    assert.equal(parsed.ok, false, name);
    assert.equal(parsed.riskGateFailed, true, name);
    assert.ok(
      parsed.riskFlags.some(f => f.kind === expectedKind && f.target === expectedTarget),
      `${name}: expected ${expectedKind} on ${expectedTarget}, got ${JSON.stringify(parsed.riskFlags)}`,
    );
  };

  await runRiskCase(
    'subflow-code-modified',
    doc => { (doc.nodes[0]!.definition.nodes[0] as Record<string, unknown>).code = 'return { score: 999 };'; },
    'code_node_modified',
    'run_child > subflow > calc_score',
  );
  await runRiskCase(
    'subflow-pin-changed',
    doc => { (doc.nodes[0]!.definition.nodes[1] as Record<string, unknown>).schemaHash = pinC; },
    'tool_schema_pin_changed',
    'run_child > subflow > get_order',
  );
  await runRiskCase(
    'subflow-approval-removed',
    doc => { doc.nodes[0]!.definition.nodes = doc.nodes[0]!.definition.nodes.filter(n => n.id !== 'approve_hold'); },
    'removed_approval_gate',
    'run_child > subflow > approve_hold',
  );
  await runRiskCase(
    'subflow-nested-foreach-write-added',
    doc => {
      const loopNode = doc.nodes[0]!.definition.nodes.find(n => n.id === 'loop_lines') as { body: { nodes: Array<Record<string, unknown>> } };
      loopNode.body.nodes.push({ id: 'post_erp', type: 'http_request', method: 'POST', url: 'https://erp.example/orders' });
    },
    'new_external_write',
    'run_child > subflow > loop_lines > for_each > post_erp',
  );

  // Removing explicit { strategy: 'fail' } inside embedded subflow exits 0 under --fail-on-risk
  const failRemoved = structuredClone(subflowBase);
  delete (failRemoved.nodes[0]!.definition.nodes[1] as Record<string, unknown>).onError;
  const failRemovedPath = join(workDir, 'subflow-fail-removed.flow.json');
  await writeFile(failRemovedPath, JSON.stringify(failRemoved, null, 2));
  const failRemovedRes = capture();
  assert.equal(await runCli(['diff', basePath, failRemovedPath, '--fail-on-risk', '--json'], failRemovedRes.io), 0);
  const failRemovedOut = JSON.parse(failRemovedRes.out()) as { ok: boolean; riskGateFailed: boolean; riskFlags: unknown[] };
  assert.equal(failRemovedOut.ok, true);
  assert.equal(failRemovedOut.riskGateFailed, false);
  assert.equal(failRemovedOut.riskFlags.length, 0);

  // Warranted agent_loop pin modification, addition, and removal all exit 2 under --fail-on-risk
  const agentBase = {
    schema: 'archway.flows.definition.v1',
    slug: 'cli-agent-loop-pins',
    title: 'CLI Agent Loop Pins',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'approve_refund', type: 'approval', governedTool: 'orders.refund', governedSchemaHash: pinA },
      { id: 'approve_cancel', type: 'approval', governedTool: 'orders.cancel', governedSchemaHash: pinC },
      {
        id: 'triage_agent',
        type: 'agent_loop',
        instructions: 'Handle order refunds.',
        allowedTools: ['orders.refund', 'orders.cancel'],
        maxTurns: 4,
        maxTokens: 2048,
        timeoutMs: 30000,
        mutationPolicy: 'warrant_required',
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: 'trigger.id' },
        warrants: {
          'orders.refund': {
            warrantRef: { $expr: 'steps.approve_refund.output.warrant' },
            schemaHash: pinA,
          },
        },
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'approve_refund' },
      { from: 'approve_refund', port: 'approved', to: 'approve_cancel' },
      { from: 'approve_cancel', port: 'approved', to: 'triage_agent' },
    ],
  };

  const agentBasePath = join(workDir, 'agent-base.flow.json');
  await writeFile(agentBasePath, JSON.stringify(agentBase, null, 2));

  const agentMod = structuredClone(agentBase);
  agentMod.nodes[2]!.warrants!['orders.refund']!.schemaHash = pinB;
  const agentModPath = join(workDir, 'agent-mod.flow.json');
  await writeFile(agentModPath, JSON.stringify(agentMod, null, 2));

  const agentAdd = structuredClone(agentBase);
  (agentAdd.nodes[2]!.warrants as Record<string, unknown>)['orders.cancel'] = {
    warrantRef: { $expr: 'steps.approve_cancel.output.warrant' },
    schemaHash: pinC,
  };
  const agentAddPath = join(workDir, 'agent-add.flow.json');
  await writeFile(agentAddPath, JSON.stringify(agentAdd, null, 2));

  const agentRemove = structuredClone(agentAdd);
  delete (agentRemove.nodes[2]!.warrants as Record<string, unknown>)['orders.cancel'];
  const agentRemovePath = join(workDir, 'agent-remove.flow.json');
  await writeFile(agentRemovePath, JSON.stringify(agentRemove, null, 2));

  for (const [label, bPath, aPath] of [
    ['agent-pin-mod', agentBasePath, agentModPath],
    ['agent-pin-add', agentBasePath, agentAddPath],
    ['agent-pin-remove', agentAddPath, agentRemovePath],
  ] as const) {
    const res = capture();
    assert.equal(await runCli(['diff', bPath, aPath, '--fail-on-risk', '--json'], res.io), 2, label);
    const out = JSON.parse(res.out()) as {
      ok: boolean;
      riskGateFailed: boolean;
      riskFlags: Array<{ kind: string; target: string }>;
    };
    assert.equal(out.ok, false, label);
    assert.equal(out.riskGateFailed, true, label);
    assert.ok(
      out.riskFlags.some(f => f.kind === 'tool_schema_pin_changed' && f.target === 'triage_agent'),
      `${label}: expected tool_schema_pin_changed on triage_agent`,
    );
  }
});

test('diff --fail-on-risk catches draft-to-live write activation and live write input changes while passing cosmetic renames and live-to-draft disabling', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-diff-v20-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });

  const pinA = `sha256:${'a'.repeat(64)}`;
  const baseFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'cli-write-activation-risk',
    title: 'CLI Write Activation Risk',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'charge_api',
        type: 'http_request',
        method: 'POST',
        url: 'https://payments.example/v1/charges',
        body: { amount: 10, currency: 'USD' },
        idempotencyKey: { $expr: 'trigger.id' },
        label: 'Charge payment',
      },
      {
        id: 'refund_tool',
        type: 'connect_tool',
        tool: 'shopify_refund_order',
        schemaHash: pinA,
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: 'trigger.id' },
        args: { orderId: 'ord_1', amount: 10 },
      },
      {
        id: 'run_child',
        type: 'subflow',
        flowSlug: 'child-erp-sync',
        flowVersionId: 'ver_1',
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'child-erp-sync',
          title: 'Child ERP Sync',
          tenant: { connectProfileSlug: 'store-primary' },
          trigger: { id: 'child_start', type: 'subflow' },
          nodes: [
            {
              id: 'post_erp',
              type: 'http_request',
              method: 'POST',
              url: 'https://erp.example/orders',
              body: { amount: 10 },
              idempotencyKey: { $expr: 'trigger.id' },
              runMode: 'draft',
            },
          ],
          edges: [{ from: 'child_start', port: 'out', to: 'post_erp' }],
        },
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'charge_api' },
      { from: 'charge_api', port: 'out', to: 'refund_tool' },
      { from: 'refund_tool', port: 'out', to: 'run_child' },
    ],
  };

  const basePath = join(workDir, 'base.flow.json');
  await writeFile(basePath, JSON.stringify(baseFlow, null, 2));

  // 1. Embedded subflow HTTP POST changing runMode: "draft" -> omitted (live) exits 2
  const activated = structuredClone(baseFlow);
  delete (activated.nodes[2]!.definition!.nodes[0] as Record<string, unknown>).runMode;
  const activatedPath = join(workDir, 'subflow-write-activated.flow.json');
  await writeFile(activatedPath, JSON.stringify(activated, null, 2));

  const activatedJson = capture();
  assert.equal(await runCli(['diff', basePath, activatedPath, '--fail-on-risk', '--json'], activatedJson.io), 2);
  const activatedOut = JSON.parse(activatedJson.out()) as {
    ok: boolean;
    riskGateFailed: boolean;
    summary: { hasRiskFlags: boolean };
    riskFlags: Array<{ kind: string; target: string; message: string }>;
  };
  assert.equal(activatedOut.ok, false);
  assert.equal(activatedOut.riskGateFailed, true);
  assert.equal(activatedOut.summary.hasRiskFlags, true);
  assert.ok(
    activatedOut.riskFlags.some(
      f => f.kind === 'external_write_activated' && f.target === 'run_child > subflow > post_erp',
    ),
  );

  // 2. Existing live HTTP POST changing body.amount 10 -> 1000 (same URL & method) exits 2
  const amountChanged = structuredClone(baseFlow);
  (amountChanged.nodes[0]!.body as { amount: number }).amount = 1000;
  const amountChangedPath = join(workDir, 'live-http-amount-changed.flow.json');
  await writeFile(amountChangedPath, JSON.stringify(amountChanged, null, 2));

  const amountJson = capture();
  assert.equal(await runCli(['diff', basePath, amountChangedPath, '--fail-on-risk', '--json'], amountJson.io), 2);
  const amountOut = JSON.parse(amountJson.out()) as {
    ok: boolean;
    riskGateFailed: boolean;
    summary: { hasRiskFlags: boolean };
    riskFlags: Array<{ kind: string; target: string; message: string }>;
  };
  assert.equal(amountOut.ok, false);
  assert.equal(amountOut.riskGateFailed, true);
  assert.equal(amountOut.summary.hasRiskFlags, true);
  assert.ok(
    amountOut.riskFlags.some(
      f => f.kind === 'external_write_modified' && f.target === 'charge_api' && f.message.includes('body'),
    ),
  );

  // 2b. Existing live connect_tool changing args.amount exits 2
  const toolArgsChanged = structuredClone(baseFlow);
  (toolArgsChanged.nodes[1]!.args as { amount: number }).amount = 1000;
  const toolArgsPath = join(workDir, 'live-tool-args-changed.flow.json');
  await writeFile(toolArgsPath, JSON.stringify(toolArgsChanged, null, 2));

  const toolArgsJson = capture();
  assert.equal(await runCli(['diff', basePath, toolArgsPath, '--fail-on-risk', '--json'], toolArgsJson.io), 2);
  const toolArgsOut = JSON.parse(toolArgsJson.out()) as {
    riskFlags: Array<{ kind: string; target: string }>;
  };
  assert.ok(
    toolArgsOut.riskFlags.some(f => f.kind === 'external_write_modified' && f.target === 'refund_tool'),
  );

  // 3. Pure cosmetic rename (label + position) on live HTTP POST exits 0 under --fail-on-risk
  const cosmeticRenamed = structuredClone(baseFlow);
  (cosmeticRenamed.nodes[0] as Record<string, unknown>).label = 'Charge payment (updated label)';
  (cosmeticRenamed.nodes[0] as Record<string, unknown>).position = { x: 240, y: 120 };
  const cosmeticPath = join(workDir, 'live-http-cosmetic.flow.json');
  await writeFile(cosmeticPath, JSON.stringify(cosmeticRenamed, null, 2));

  const cosmeticJson = capture();
  assert.equal(await runCli(['diff', basePath, cosmeticPath, '--fail-on-risk', '--json'], cosmeticJson.io), 0);
  const cosmeticOut = JSON.parse(cosmeticJson.out()) as {
    ok: boolean;
    riskGateFailed: boolean;
    summary: { hasChanges: boolean; hasRiskFlags: boolean };
    riskFlags: unknown[];
  };
  assert.equal(cosmeticOut.ok, true);
  assert.equal(cosmeticOut.riskGateFailed, false);
  assert.equal(cosmeticOut.summary.hasChanges, true);
  assert.equal(cosmeticOut.summary.hasRiskFlags, false);
  assert.equal(cosmeticOut.riskFlags.length, 0);

  // 4. Disabling a live write (live -> draft) exits 0 under --fail-on-risk
  const disabledWrite = structuredClone(baseFlow);
  (disabledWrite.nodes[0] as Record<string, unknown>).runMode = 'draft';
  const disabledPath = join(workDir, 'live-http-disabled.flow.json');
  await writeFile(disabledPath, JSON.stringify(disabledWrite, null, 2));

  const disabledJson = capture();
  assert.equal(await runCli(['diff', basePath, disabledPath, '--fail-on-risk', '--json'], disabledJson.io), 0);
  const disabledOut = JSON.parse(disabledJson.out()) as {
    ok: boolean;
    riskGateFailed: boolean;
    summary: { hasChanges: boolean; hasRiskFlags: boolean };
    riskFlags: unknown[];
  };
  assert.equal(disabledOut.ok, true);
  assert.equal(disabledOut.riskGateFailed, false);
  assert.equal(disabledOut.summary.hasChanges, true);
  assert.equal(disabledOut.summary.hasRiskFlags, false);
  assert.equal(disabledOut.riskFlags.length, 0);
});

test('diff --fail-on-risk exits 2 for edge-defined for_each draft-to-live write activation (item, after_loop, done) while leaving out unflagged, and catches all 4 manual confirmation removal counterexamples', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-diff-v21-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });

  // 1. Edge-defined for_each draft -> live activates item, after_loop, and done writes, while out executes in both
  const makeEdgeLoopFlow = (draft: boolean, multiHop: boolean) => ({
    schema: 'archway.flows.definition.v1',
    slug: 'cli-edge-loop-activation',
    title: 'CLI Edge Loop Activation',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'each', type: 'for_each', items: { $expr: 'trigger.items' }, ...(draft ? { runMode: 'draft' } : {}) },
      ...(multiHop ? [{ id: 'transform', type: 'transform', output: { item: { $expr: 'loop.item' } } }] : []),
      {
        id: 'send',
        type: 'http_request',
        method: 'POST',
        url: 'https://payments.example/v1/charges',
        body: { item: { $expr: 'loop.item' } },
        idempotencyKey: { $expr: 'loop.item.id' },
      },
      {
        id: 'after_write',
        type: 'http_request',
        method: 'POST',
        url: 'https://payments.example/v1/summary',
        body: { done: true },
        idempotencyKey: { $expr: 'trigger.id' },
      },
      {
        id: 'out_write',
        type: 'http_request',
        method: 'POST',
        url: 'https://payments.example/v1/always',
        body: { always: true },
        idempotencyKey: { $expr: 'trigger.id' },
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'each' },
      ...(multiHop
        ? [
            { from: 'each', port: 'item', to: 'transform' },
            { from: 'transform', port: 'out', to: 'send' },
          ]
        : [{ from: 'each', port: 'item', to: 'send' }]),
      { from: 'each', port: 'after_loop', to: 'after_write' },
      { from: 'each', port: 'out', to: 'out_write' },
    ],
  });

  for (const [label, multiHop] of [['direct-edge-loop', false], ['multi-hop-edge-loop', true]] as const) {
    const beforePath = join(workDir, `${label}-before.flow.json`);
    const afterPath = join(workDir, `${label}-after.flow.json`);
    await writeFile(beforePath, JSON.stringify(makeEdgeLoopFlow(true, multiHop), null, 2));
    await writeFile(afterPath, JSON.stringify(makeEdgeLoopFlow(false, multiHop), null, 2));

    const res = capture();
    assert.equal(await runCli(['diff', beforePath, afterPath, '--fail-on-risk', '--json'], res.io), 2, label);
    const out = JSON.parse(res.out()) as {
      ok: boolean;
      riskGateFailed: boolean;
      summary: { hasRiskFlags: boolean };
      riskFlags: Array<{ kind: string; target: string }>;
    };
    assert.equal(out.ok, false, label);
    assert.equal(out.riskGateFailed, true, label);
    assert.equal(out.summary.hasRiskFlags, true, label);
    assert.ok(
      out.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'send'),
      `${label}: expected external_write_activated on send, got ${JSON.stringify(out.riskFlags)}`,
    );
    assert.ok(
      out.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'after_write'),
      `${label}: expected external_write_activated on after_write, got ${JSON.stringify(out.riskFlags)}`,
    );
    assert.equal(
      out.riskFlags.some(f => f.target === 'out_write'),
      false,
      `${label}: out port node executes in both draft and live and must not be flagged`,
    );
  }

  // 1b. V22-P1-04: All 3 Astra v22 continuation-port rows verified against strict dry-run execution + diff --fail-on-risk
  const triggerInput = JSON.stringify({ id: 'evt_v22_cli', items: [{ id: 'item_1' }] });
  const makeContinuationPortFlow = (port: 'after_loop' | 'done' | 'out', draft: boolean) => ({
    schema: 'archway.flows.definition.v1',
    slug: `cli-v22-foreach-${port.replace(/_/g, '-')}`,
    title: `CLI V22 ForEach ${port}`,
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'each',
        type: 'for_each',
        items: { $expr: 'trigger.items' },
        ...(draft ? { runMode: 'draft' } : {}),
      },
      { id: 'item_noop', type: 'noop' },
      {
        id: 'post_continuation',
        type: 'http_request',
        method: 'POST',
        url: 'https://payments.example/v1/finalize',
        body: { eventId: { $expr: 'trigger.id' } },
        idempotencyKey: { $expr: 'trigger.id' },
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'each' },
      { from: 'each', port: 'item', to: 'item_noop' },
      { from: 'each', port, to: 'post_continuation' },
    ],
  });

  for (const [port, expectedExit, shouldActivate] of [
    ['after_loop', 2, true],
    ['done', 2, true],
    ['out', 0, false],
  ] as const) {
    const beforePath = join(workDir, `v22-${port}-before.flow.json`);
    const afterPath = join(workDir, `v22-${port}-after.flow.json`);
    await writeFile(beforePath, JSON.stringify(makeContinuationPortFlow(port, true), null, 2));
    await writeFile(afterPath, JSON.stringify(makeContinuationPortFlow(port, false), null, 2));

    const simBeforeCap = capture();
    assert.equal(
      await runCli(['test', beforePath, '--input', triggerInput, '--strict', '--dry-run'], simBeforeCap.io),
      0,
      `strict dry-run before failed for ${port}: ${simBeforeCap.err()}`,
    );
    const simBeforeOut = JSON.parse(simBeforeCap.out()) as {
      ok: boolean;
      steps: Array<{ nodeId: string }>;
    };
    assert.equal(simBeforeOut.ok, true, `before dry-run ok for ${port}`);
    assert.equal(
      simBeforeOut.steps.some(s => s.nodeId === 'post_continuation'),
      !shouldActivate,
      `before strict runtime parity mismatch for ${port}`,
    );

    const simAfterCap = capture();
    assert.equal(
      await runCli(['test', afterPath, '--input', triggerInput, '--strict', '--dry-run'], simAfterCap.io),
      0,
      `strict dry-run after failed for ${port}: ${simAfterCap.err()}`,
    );
    const simAfterOut = JSON.parse(simAfterCap.out()) as {
      ok: boolean;
      steps: Array<{ nodeId: string }>;
    };
    assert.equal(simAfterOut.ok, true, `after dry-run ok for ${port}`);
    assert.equal(
      simAfterOut.steps.some(s => s.nodeId === 'post_continuation'),
      true,
      `after strict runtime parity mismatch for ${port}`,
    );

    const diffCap = capture();
    assert.equal(
      await runCli(['diff', beforePath, afterPath, '--fail-on-risk', '--json'], diffCap.io),
      expectedExit,
      `diff --fail-on-risk exit mismatch for ${port}`,
    );
    const diffOut = JSON.parse(diffCap.out()) as {
      ok: boolean;
      riskGateFailed: boolean;
      summary: { hasRiskFlags: boolean };
      riskFlags: Array<{ kind: string; target: string }>;
    };
    assert.equal(diffOut.ok, !shouldActivate, port);
    assert.equal(diffOut.riskGateFailed, shouldActivate, port);
    assert.equal(diffOut.summary.hasRiskFlags, shouldActivate, port);
    assert.equal(
      diffOut.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'post_continuation'),
      shouldActivate,
      `${port}: unexpected riskFlags ${JSON.stringify(diffOut.riskFlags)}`,
    );
    if (!shouldActivate) {
      assert.equal(diffOut.riskFlags.length, 0, port);
    }
  }

  // 2. V21-P1-03: All 4 manual confirmation removal counterexamples on HTTP POST exit 2 under --fail-on-risk
  const makeManualHttpFlow = (nodeExtra: Record<string, unknown>) => ({
    schema: 'archway.flows.definition.v1',
    slug: 'cli-manual-gate-removal',
    title: 'CLI Manual Gate Removal',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'send',
        type: 'http_request',
        method: 'POST',
        url: 'https://payments.example/v1/charges',
        body: { amount: 50 },
        idempotencyKey: { $expr: 'trigger.id' },
        ...nodeExtra,
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'send' }],
  });

  const manualCounterexamples: Array<[string, Record<string, unknown>]> = [
    ['manual-only', {}],
    ['manual-with-require-approval', { requireApproval: true }],
    ['manual-with-approval-true', { approval: true }],
    ['manual-with-warrant-ref', { warrantRef: { $expr: 'trigger.warrant' } }],
  ];
  for (const [label, retained] of manualCounterexamples) {
    const beforePath = join(workDir, `${label}-before.flow.json`);
    const afterPath = join(workDir, `${label}-after.flow.json`);
    await writeFile(beforePath, JSON.stringify(makeManualHttpFlow({ runMode: 'manual', ...retained }), null, 2));
    await writeFile(afterPath, JSON.stringify(makeManualHttpFlow({ ...retained }), null, 2));

    const res = capture();
    assert.equal(await runCli(['diff', beforePath, afterPath, '--fail-on-risk', '--json'], res.io), 2, label);
    const out = JSON.parse(res.out()) as {
      ok: boolean;
      riskGateFailed: boolean;
      summary: { hasRiskFlags: boolean };
      riskFlags: Array<{ kind: string; target: string }>;
    };
    assert.equal(out.ok, false, label);
    assert.equal(out.riskGateFailed, true, label);
    assert.equal(out.summary.hasRiskFlags, true, label);
    assert.ok(
      out.riskFlags.some(f => f.kind === 'removed_approval_gate' && f.target === 'send'),
      `${label}: expected removed_approval_gate on send, got ${JSON.stringify(out.riskFlags)}`,
    );
  }
});

test('doctor command reports local readiness cleanly in human and JSON modes', async () => {
  const human = capture();
  assert.equal(await runCli(['doctor'], human.io), 0);
  assert.equal(human.err(), '');
  assert.match(human.out(), /Archway Flows Doctor/);
  assert.match(human.out(), /Required \(local authoring & CLI\):/);
  assert.match(human.out(), /Optional \(Rust WASM parity & self-hosted builds\):/);
  assert.match(human.out(), /✓ Node\.js runtime:/);
  assert.match(human.out(), /✓ @archwayai\/flows-config:/);
  assert.match(human.out(), /Status: READY for local authoring and CLI workflows/);

  const asJson = capture();
  assert.equal(await runCli(['doctor', '--json'], asJson.io), 0);
  assert.equal(asJson.err(), '');
  const report = JSON.parse(asJson.out()) as {
    ok: boolean;
    durationMs: number;
    readyForLocalAuthoring: boolean;
    node: { ok: boolean; required: boolean; major: number; version: string };
    config: { ok: boolean; required: boolean; validatorOk: boolean; exprCacheOk: boolean; simulatorOk: boolean; cache: { maxSize: number } };
    wasm: { available: boolean; required: boolean; probeValid: boolean | null; probeUs: number | null };
    tooling: Record<'docker' | 'temporal' | 'cargo' | 'flows-worker', { available: boolean; required: boolean; path: string | null; purpose: string }>;
  };
  assert.equal(report.ok, true);
  assert.equal(report.readyForLocalAuthoring, true);
  assert.equal(typeof report.durationMs, 'number');
  assert.equal(report.node.ok, true);
  assert.equal(report.node.required, true);
  assert.ok(report.node.major >= 22);
  assert.equal(report.config.ok, true);
  assert.equal(report.config.required, true);
  assert.equal(report.config.validatorOk, true);
  assert.equal(report.config.exprCacheOk, true);
  assert.equal(report.config.simulatorOk, true);
  assert.equal(report.config.cache.maxSize, 1024);
  assert.equal(report.wasm.required, false);
  if (report.wasm.available) {
    assert.equal(report.wasm.probeValid, true);
    assert.equal(typeof report.wasm.probeUs, 'number');
  } else {
    assert.equal(report.wasm.probeValid, null);
    assert.equal(report.wasm.probeUs, null);
  }
  for (const tool of ['docker', 'temporal', 'cargo', 'flows-worker'] as const) {
    assert.equal(typeof report.tooling[tool].available, 'boolean');
    assert.equal(report.tooling[tool].required, false);
    assert.equal(typeof report.tooling[tool].purpose, 'string');
  }

  // Empty PATH still exits 0 because tooling is optional
  const emptyPath = capture();
  emptyPath.io.env = { PATH: '' };
  assert.equal(await runCli(['doctor', '--json'], emptyPath.io), 0);
  const emptyPathReport = JSON.parse(emptyPath.out()) as { ok: boolean; tooling: { docker: { available: boolean } } };
  assert.equal(emptyPathReport.ok, true);
  assert.equal(emptyPathReport.tooling.docker.available, false);

  // Rejects unexpected positional argument
  const badArg = capture();
  assert.equal(await runCli(['doctor', 'extra'], badArg.io), 1);
  assert.match(JSON.parse(badArg.err()).error, /Unexpected positional argument/);
});

test('diff command inspects archway.flows.config.v1 envelopes by slug and enforces --fail-on-risk', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-diff-envelope-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });

  const pinHash = `sha256:${'1'.repeat(64)}`;
  const baseFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'order-hold',
    title: 'Order hold',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'approve_hold', type: 'approval', ui: { x: 100, y: 100 } },
      {
        id: 'apply_hold',
        type: 'connect_tool',
        tool: 'shopify.fulfillment_orders.hold',
        sideEffects: 'non_idempotent',
        runMode: 'draft',
        schemaHash: pinHash,
        args: { orderId: { $expr: 'trigger.id' } },
        idempotencyKey: { $expr: 'trigger.id' },
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'approve_hold' },
      { from: 'approve_hold', port: 'approved', to: 'apply_hold' },
    ],
  };

  const beforePath = join(workDir, 'before.config.json');
  const cosmeticPath = join(workDir, 'cosmetic.config.json');
  const riskyPath = join(workDir, 'risky.config.json');

  await writeFile(beforePath, JSON.stringify({
    schema: 'archway.flows.config.v1',
    schema_version: '1',
    content_sha256: 'a'.repeat(64),
    resources: { flows: [baseFlow] },
  }, null, 2));
  await writeFile(cosmeticPath, JSON.stringify({
    schema: 'archway.flows.config.v1',
    schema_version: '1',
    content_sha256: 'b'.repeat(64),
    resources: {
      flows: [{ ...baseFlow, nodes: [{ ...baseFlow.nodes[0], ui: { x: 400, y: 300 } }, baseFlow.nodes[1]] }],
    },
  }, null, 2));
  await writeFile(riskyPath, JSON.stringify({
    schema: 'archway.flows.config.v1',
    schema_version: '1',
    content_sha256: 'c'.repeat(64),
    resources: {
      flows: [{ ...baseFlow, nodes: [baseFlow.nodes[0], { ...baseFlow.nodes[1], runMode: 'live' }] }],
    },
  }, null, 2));

  const cosmeticCap = capture();
  assert.equal(await runCli(['diff', beforePath, cosmeticPath, '--fail-on-risk', '--json'], cosmeticCap.io), 0);
  const cosmeticJson = JSON.parse(cosmeticCap.out()) as { ok: boolean; summary: { hasChanges: boolean; riskCount: number } };
  assert.equal(cosmeticJson.ok, true);
  assert.equal(cosmeticJson.summary.hasChanges, false);
  assert.equal(cosmeticJson.summary.riskCount, 0);

  const riskyCap = capture();
  assert.equal(await runCli(['diff', beforePath, riskyPath, '--fail-on-risk', '--json'], riskyCap.io), 2);
  const riskyJson = JSON.parse(riskyCap.out()) as {
    ok: boolean;
    riskGateFailed: boolean;
    riskFlags: Array<{ kind: string; target: string }>;
  };
  assert.equal(riskyJson.ok, false);
  assert.equal(riskyJson.riskGateFailed, true);
  assert.ok(riskyJson.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'flow:order-hold > apply_hold'));
});


test('V27-P2-06 / V27-P1-02: CLI test --dry-run --strict reports unified suppressed provenance for shopify-warranted-agent-loop-capture and fails on invalid approval runtime types', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'flows-cli-v27-'));
  const guideLoopFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'shopify-warranted-agent-loop-capture',
    title: 'Warranted Agent Loop Payment Capture',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'on_order_created', type: 'webhook', provider: 'shopify', eventTypes: ['orders/create'] },
    nodes: [
      {
        id: 'approve_capture',
        type: 'approval',
        ledgerAction: 'shopify.order.capture_payment',
        target: { $expr: 'str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))' },
        governedTool: 'shopify_capture_payment',
        governedSchemaHash: 'sha256:d49ef615d54851dbf3ec36e084120ccda67ad6299876dbd1cd27c3ead776d3ca',
        governedArgs: {
          order_id: { $expr: 'str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))' },
          amount: { $expr: 'trigger.payload.total_price' },
          currency: { $expr: 'trigger.payload.currency' },
        },
        expiresInSec: 3600,
        summary: { $expr: "concat('Approve payment capture for order ', trigger.payload.name)" },
      },
      {
        id: 'triage_and_capture',
        type: 'agent_loop',
        instructions: 'Inspect the Shopify order and capture the approved payment only if the authorized balance is still open.',
        input: {
          orderId: { $expr: 'str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))' },
          orderName: { $expr: 'trigger.payload.name' },
          totalPrice: { $expr: 'trigger.payload.total_price' },
          currency: { $expr: 'trigger.payload.currency' },
        },
        mutationPolicy: 'warrant_required',
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: "concat('capture:', trigger.payload.id)" },
        allowedTools: ['shopify_get_order', 'shopify_capture_payment'],
        warrants: {
          shopify_capture_payment: {
            warrantRef: { $expr: 'steps.approve_capture.output.warrant' },
            schemaHash: 'sha256:d49ef615d54851dbf3ec36e084120ccda67ad6299876dbd1cd27c3ead776d3ca',
          },
        },
        maxTurns: 4,
        maxTokens: 2048,
        timeoutMs: 30000,
        outputSchema: {
          type: 'object',
          properties: { captured: { type: 'boolean' }, summary: { type: 'string' } },
          required: ['captured', 'summary'],
          additionalProperties: false,
        },
      },
    ],
    edges: [
      { from: 'on_order_created', port: 'out', to: 'approve_capture' },
      { from: 'approve_capture', port: 'approved', to: 'triage_and_capture' },
    ],
  };

  const flowPath = join(dir, 'shopify-warranted-agent-loop-capture.flow.json');
  await writeFile(flowPath, JSON.stringify(guideLoopFlow, null, 2));
  const payload = JSON.stringify({
    payload: { id: 5678905099, admin_graphql_api_id: 'gid://shopify/Order/5678905099', name: '#1042', total_price: '920.00', currency: 'USD' },
  });

  const cap = capture();
  assert.equal(await runCli(['test', flowPath, '--input', payload, '--dry-run', '--strict'], cap.io), 0);
  const body = JSON.parse(cap.out()) as {
    ok: boolean;
    simulatedDecisionPathVerified: boolean;
    steps: Array<{ nodeId: string; executionKind: string }>;
    provenanceSummary: { suppressed: string[]; simulated: string[] };
    provenance: { counts: { suppressed: number; simulated: number }; steps: Array<{ nodeId: string; provenance: string }> };
  };
  assert.equal(body.ok, true);
  assert.equal(body.simulatedDecisionPathVerified, true);
  assert.equal(body.steps[0]?.executionKind, 'suppressed');
  assert.equal(body.steps[1]?.executionKind, 'suppressed');
  assert.deepEqual(body.provenanceSummary.suppressed, ['approve_capture', 'triage_and_capture']);
  assert.deepEqual(body.provenanceSummary.simulated, []);
  assert.equal(body.provenance.steps[0]?.provenance, 'suppressed');
  assert.equal(body.provenance.steps[1]?.provenance, 'suppressed');
  assert.equal(body.provenance.counts.suppressed, 2);
  assert.equal(body.provenance.counts.simulated, 0);
  for (let i = 0; i < body.steps.length; i++) {
    assert.equal(body.steps[i]!.executionKind, body.provenance.steps[i]!.provenance);
  }

  // V27-P1-02: invalid approval input/governedArgs $expr MUST NOT report simulatedDecisionPathVerified: true
  const badApprovalPath = join(dir, 'bad-approval-expr.flow.json');
  await writeFile(badApprovalPath, JSON.stringify({
    schema: 'archway.flows.definition.v1',
    slug: 'bad-approval-expr',
    title: 'Bad Approval Expr',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'a', type: 'approval', ledgerAction: 'orders.review', target: 'order', input: { $expr: 'trigger.badInput' } }],
    edges: [{ from: 'start', port: 'out', to: 'a' }],
  }));
  const badCap = capture();
  assert.equal(await runCli(['test', badApprovalPath, '--input', '{"badInput":1}', '--dry-run', '--strict'], badCap.io), 1);
  const badBody = JSON.parse(badCap.out()) as { ok: boolean; error?: string; simulatedDecisionPathVerified: boolean };
  assert.equal(badBody.ok, false);
  assert.equal(badBody.error, 'INVALID_APPROVAL');
  assert.equal(badBody.simulatedDecisionPathVerified, false);
});

test('V28-P1-01 / V28-P1-02 / V28-P2-01: CLI test --dry-run --strict enforces strict warrant contracts, dynamic pins, optional agent bounds, and resolved instructions', async () => {
  const readPin = 'sha256:60b186462a419b272936f5f8bd73ba31c6d04f92778aeb4cd3fc77be39db7dc0';
  const capturePin = 'sha256:d49ef615d54851dbf3ec36e084120ccda67ad6299876dbd1cd27c3ead776d3ca';
  const otherPin = `sha256:${'f'.repeat(64)}`;
  const validPayload = JSON.stringify({
    payload: {
      id: 5678905099,
      admin_graphql_api_id: 'gid://shopify/Order/5678905099',
      name: '#1042',
      total_price: '920.00',
      currency: 'USD',
    },
  });

  // Positive control: documented capture workflow from docs/AGENT-FIRST-GUIDE.md
  const guideAgentFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'shopify-warranted-agent-capture',
    title: 'Warranted Agent Payment Capture',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'on_order_created', type: 'webhook', provider: 'shopify', eventTypes: ['orders/create'] },
    nodes: [
      {
        id: 'approve_capture',
        type: 'approval',
        ledgerAction: 'shopify.order.capture_payment',
        target: { $expr: 'str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))' },
        governedTool: 'shopify_capture_payment',
        governedSchemaHash: capturePin,
        governedArgs: {
          order_id: { $expr: 'str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))' },
          amount: { $expr: 'trigger.payload.total_price' },
          currency: { $expr: 'trigger.payload.currency' },
        },
        expiresInSec: 3600,
        summary: { $expr: "concat('Approve payment capture for order ', trigger.payload.name)" },
      },
      {
        id: 'triage_and_capture',
        type: 'agent',
        instructions: 'Inspect the Shopify order and capture the approved payment only if the authorized balance is still open.',
        input: {
          orderId: { $expr: 'str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))' },
          orderName: { $expr: 'trigger.payload.name' },
          totalPrice: { $expr: 'trigger.payload.total_price' },
          currency: { $expr: 'trigger.payload.currency' },
        },
        allowedTools: ['shopify_get_order', 'shopify_capture_payment'],
        schemaHashes: {
          shopify_get_order: readPin,
          shopify_capture_payment: capturePin,
        },
        allowGovernedWrites: true,
        warrantRef: { $expr: 'steps.approve_capture.output.warrant' },
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: "concat('capture:', trigger.payload.id)" },
        maxSteps: 4,
        timeoutMs: 30000,
        outputSchema: {
          type: 'object',
          properties: { captured: { type: 'boolean' }, summary: { type: 'string' } },
          required: ['captured', 'summary'],
          additionalProperties: false,
        },
      },
    ],
    edges: [
      { from: 'on_order_created', port: 'out', to: 'approve_capture' },
      { from: 'approve_capture', port: 'approved', to: 'triage_and_capture' },
    ],
  };

  const runStrictCase = async (name: string, flow: unknown, inputJson: string) => {
    const p = join(dir, `${name}.flow.json`);
    await writeFile(p, JSON.stringify(flow, null, 2));
    const cap = capture();
    const exitCode = await runCli(['test', p, '--input', inputJson, '--dry-run', '--strict'], cap.io);
    const body = JSON.parse(cap.out()) as {
      ok: boolean;
      error?: string;
      simulatedDecisionPathVerified: boolean;
      liveProviderVerified: boolean;
      executedExternalWrites: number;
      validation?: { ok: boolean; findings: Array<{ rule: string; path: string; message: string }> };
    };
    return { exitCode, body, err: cap.err() };
  };

  const positive = await runStrictCase('v28-positive-guide-agent', guideAgentFlow, validPayload);
  assert.equal(positive.exitCode, 0, positive.err);
  assert.equal(positive.body.ok, true);
  assert.equal(positive.body.simulatedDecisionPathVerified, true);
  assert.equal(positive.body.liveProviderVerified, false);
  assert.equal(positive.body.executedExternalWrites, 0);

  // Case 1: Dynamic tool, missing write pin
  // Caught at publish/validation boundary (V28-P1-02) AND by strict simulator defense-in-depth (AGENT_TOOL_NOT_READ_ONLY)
  const case1Flow = structuredClone(guideAgentFlow) as Record<string, unknown>;
  const case1Nodes = case1Flow.nodes as Array<Record<string, unknown>>;
  case1Nodes[0]!.governedTool = { $expr: 'trigger.tool' };
  delete case1Nodes[0]!.governedSchemaHash;
  case1Nodes[1]!.schemaHashes = { shopify_get_order: readPin };
  const case1Payload = JSON.stringify({
    tool: 'shopify_capture_payment',
    payload: { id: 5678905099, admin_graphql_api_id: 'gid://shopify/Order/5678905099', name: '#1042', total_price: '920.00', currency: 'USD' },
  });
  const case1 = await runStrictCase('v28-case1-missing-pin', case1Flow, case1Payload);
  assert.equal(case1.exitCode, 1);
  assert.equal(case1.body.ok, false);
  assert.equal(case1.body.simulatedDecisionPathVerified, false);
  assert.ok(case1.body.validation?.findings.some(f => f.rule === 'R08_AGENT_BOUNDS' && f.path.endsWith('.schemaHashes')));
  const case1LegacySim = await simulateFlowDryRun(case1Flow, {
    triggerPayload: JSON.parse(case1Payload),
    strictKernelExpr: true,
    validator: new PureTsFlowValidator({ allowLegacyApprovals: true }),
  });
  assert.equal(case1LegacySim.ok, false);
  assert.equal(case1LegacySim.error, 'AGENT_TOOL_NOT_READ_ONLY');

  // Case 2: Dynamic schema hash resolving to another valid digest
  const case2Flow = structuredClone(guideAgentFlow) as Record<string, unknown>;
  (case2Flow.nodes as Array<Record<string, unknown>>)[0]!.governedSchemaHash = { $expr: 'trigger.schemaHash' };
  const case2Payload = JSON.stringify({
    schemaHash: otherPin,
    payload: { id: 5678905099, admin_graphql_api_id: 'gid://shopify/Order/5678905099', name: '#1042', total_price: '920.00', currency: 'USD' },
  });
  const case2 = await runStrictCase('v28-case2-hash-mismatch', case2Flow, case2Payload);
  assert.equal(case2.exitCode, 1);
  assert.equal(case2.body.ok, false);
  assert.equal(case2.body.simulatedDecisionPathVerified, false);
  assert.equal(case2.body.error, 'WARRANT_BINDING_MISMATCH');

  // Case 3: Dynamic tool resolving outside allowedTools
  const case3Flow = structuredClone(guideAgentFlow) as Record<string, unknown>;
  (case3Flow.nodes as Array<Record<string, unknown>>)[0]!.governedTool = { $expr: 'trigger.tool' };
  (case3Flow.nodes as Array<Record<string, unknown>>)[0]!.governedSchemaHash = { $expr: 'trigger.schemaHash' };
  const case3Payload = JSON.stringify({
    tool: 'shopify_refund_order',
    schemaHash: capturePin,
    payload: { id: 5678905099, admin_graphql_api_id: 'gid://shopify/Order/5678905099', name: '#1042', total_price: '920.00', currency: 'USD' },
  });
  const case3 = await runStrictCase('v28-case3-tool-outside-allowed', case3Flow, case3Payload);
  assert.equal(case3.exitCode, 1);
  assert.equal(case3.body.ok, false);
  assert.equal(case3.body.simulatedDecisionPathVerified, false);
  assert.equal(case3.body.error, 'WARRANT_BINDING_MISMATCH');

  // Case 4: Two sequential governed agent nodes consuming the SAME approval
  const case4Flow = structuredClone(guideAgentFlow) as Record<string, unknown>;
  const case4Nodes = case4Flow.nodes as Array<Record<string, unknown>>;
  const secondAgent = structuredClone(case4Nodes[1]!);
  secondAgent.id = 'second_capture';
  secondAgent.idempotencyKey = { $expr: "concat('capture-2:', trigger.payload.id)" };
  case4Nodes.push(secondAgent);
  (case4Flow.edges as Array<Record<string, unknown>>).push({ from: 'triage_and_capture', port: 'out', to: 'second_capture' });
  const case4 = await runStrictCase('v28-case4-double-agent-warrant', case4Flow, validPayload);
  assert.equal(case4.exitCode, 1);
  assert.equal(case4.body.ok, false);
  assert.equal(case4.body.simulatedDecisionPathVerified, false);
  assert.equal(case4.body.error, 'WARRANT_ALREADY_CONSUMED');

  // Case 5: Two sequential warranted agent_loop nodes consuming the SAME approval
  const case5Flow = {
    schema: 'archway.flows.definition.v1',
    slug: 'v28-double-agent-loop-warrant',
    title: 'Double Warranted Agent Loop',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'on_order_created', type: 'webhook', provider: 'shopify', eventTypes: ['orders/create'] },
    nodes: [
      structuredClone((guideAgentFlow.nodes as Array<Record<string, unknown>>)[0]!),
      {
        id: 'loop_one',
        type: 'agent_loop',
        instructions: 'Capture payment once.',
        mutationPolicy: 'warrant_required',
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: "concat('loop-1:', trigger.payload.id)" },
        allowedTools: ['shopify_get_order', 'shopify_capture_payment'],
        warrants: {
          shopify_capture_payment: { warrantRef: { $expr: 'steps.approve_capture.output.warrant' }, schemaHash: capturePin },
        },
        maxTurns: 4,
        maxTokens: 2048,
        timeoutMs: 30000,
        outputSchema: { type: 'object', properties: { captured: { type: 'boolean' } }, required: ['captured'], additionalProperties: false },
      },
      {
        id: 'loop_two',
        type: 'agent_loop',
        instructions: 'Attempt second capture with same warrant.',
        mutationPolicy: 'warrant_required',
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: "concat('loop-2:', trigger.payload.id)" },
        allowedTools: ['shopify_get_order', 'shopify_capture_payment'],
        warrants: {
          shopify_capture_payment: { warrantRef: { $expr: 'steps.approve_capture.output.warrant' }, schemaHash: capturePin },
        },
        maxTurns: 4,
        maxTokens: 2048,
        timeoutMs: 30000,
        outputSchema: { type: 'object', properties: { captured: { type: 'boolean' } }, required: ['captured'], additionalProperties: false },
      },
    ],
    edges: [
      { from: 'on_order_created', port: 'out', to: 'approve_capture' },
      { from: 'approve_capture', port: 'approved', to: 'loop_one' },
      { from: 'loop_one', port: 'out', to: 'loop_two' },
    ],
  };
  const case5 = await runStrictCase('v28-case5-double-loop-warrant', case5Flow, validPayload);
  assert.equal(case5.exitCode, 1);
  assert.equal(case5.body.ok, false);
  assert.equal(case5.body.simulatedDecisionPathVerified, false);
  assert.equal(case5.body.error, 'WARRANT_ALREADY_CONSUMED');

  // V28-P2-01: CLI --strict rejects all 8 invalid optional agent bounds and dynamic blank/non-string instructions
  const plainAgentFlow = (extra: Record<string, unknown>) => ({
    schema: 'archway.flows.definition.v1',
    slug: 'v28-agent-bounds-cli',
    title: 'V28 Agent Bounds CLI',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'triage',
        type: 'agent',
        instructions: 'Inspect order.',
        allowedTools: ['shopify_get_order'],
        maxSteps: 4,
        timeoutMs: 30000,
        outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, additionalProperties: false },
        ...extra,
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'triage' }],
  });

  const validFullOpts = await runStrictCase(
    'v28-agent-valid-opts',
    plainAgentFlow({
      instructions: { $expr: 'trigger.instruction' },
      maxTotalTokens: 32000,
      maxOutputTokens: 4096,
      maxToolOutputBytes: 65536,
      maxToolCallsPerTurn: 8,
      temperature: 0.7,
      model: 'gpt-4o-mini',
      preloadToolSchemas: true,
      toolResultSecretPolicy: 'fail_closed',
    }),
    JSON.stringify({ instruction: 'Inspect order #1042' }),
  );
  assert.equal(validFullOpts.exitCode, 0, validFullOpts.err);
  assert.equal(validFullOpts.body.ok, true);
  assert.equal(validFullOpts.body.simulatedDecisionPathVerified, true);

  for (const [label, extra] of [
    ['maxTotalTokens-0', { maxTotalTokens: 0 }],
    ['maxOutputTokens-250001', { maxOutputTokens: 250001 }],
    ['maxToolOutputBytes-524289', { maxToolOutputBytes: 524289 }],
    ['maxToolCallsPerTurn-17', { maxToolCallsPerTurn: 17 }],
    ['temperature-neg', { temperature: -0.1 }],
    ['model-blank', { model: '   ' }],
    ['preloadToolSchemas-str', { preloadToolSchemas: 'true' }],
    ['toolResultSecretPolicy-bad', { toolResultSecretPolicy: 'xxx' }],
  ] as Array<[string, Record<string, unknown>]>) {
    const res = await runStrictCase(`v28-bad-${label}`, plainAgentFlow(extra), '{}');
    assert.equal(res.exitCode, 1, label);
    assert.equal(res.body.ok, false, label);
    assert.equal(res.body.simulatedDecisionPathVerified, false, label);
  }

  for (const [label, inputJson] of [
    ['blank', JSON.stringify({ instruction: '   ' })],
    ['bom', JSON.stringify({ instruction: '\uFEFF' })],
    ['number', JSON.stringify({ instruction: 42 })],
  ] as const) {
    const res = await runStrictCase(
      `v28-bad-instr-${label}`,
      plainAgentFlow({ instructions: { $expr: 'trigger.instruction' } }),
      inputJson,
    );
    assert.equal(res.exitCode, 1, label);
    assert.equal(res.body.ok, false, label);
    assert.equal(res.body.simulatedDecisionPathVerified, false, label);
    assert.equal(res.body.error, 'AGENT_MODEL_ERROR', label);
  }
});

test('V29-P2-03: CLI test --dry-run verification flags match shared computeSimulationVerificationSummary across valid, inconclusive, pin-shadowed, and failing runs', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-verify-parity-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });
  const top25 = exportTop25ConnectTools();
  const getOrder = top25.find(tool => tool.name === 'shopify_get_order');
  assert.ok(getOrder);

  const flowDef = {
    schema: 'archway.flows.definition.v1',
    slug: 'cli-verify-parity',
    title: 'CLI verification contract parity',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'fetch_order',
        type: 'connect_tool',
        tool: 'shopify_get_order',
        schemaHash: getOrder.schemaHash,
        sideEffects: 'none',
        args: { order_id: { $expr: 'trigger.order_id' } },
      },
      {
        id: 'check_vip',
        type: 'branch',
        condition: { op: 'eq', path: 'steps.fetch_order.output.tier', value: 'vip' },
      },
      { id: 'vip_done', type: 'noop' },
      { id: 'std_done', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fetch_order' },
      { from: 'fetch_order', port: 'out', to: 'check_vip' },
      { from: 'check_vip', port: 'true', to: 'vip_done' },
      { from: 'check_vip', port: 'false', to: 'std_done' },
    ],
  };

  // 1. Unpinned inconclusive branch -> matches shared helper (false)
  const unpinnedPath = join(workDir, 'unpinned.flow.json');
  await writeFile(unpinnedPath, JSON.stringify(flowDef));
  const unpinnedCap = capture();
  assert.equal(await runCli(['test', unpinnedPath, '--input', '{"order_id":"ord_1"}', '--dry-run', '--strict'], unpinnedCap.io), 1);
  const unpinnedBody = JSON.parse(unpinnedCap.out()) as Record<string, unknown>;
  const expectedUnpinned = computeSimulationVerificationSummary(unpinnedBody);
  assert.equal(unpinnedBody.liveProviderVerified, expectedUnpinned.liveProviderVerified);
  assert.equal(unpinnedBody.simulatedDecisionPathVerified, expectedUnpinned.simulatedDecisionPathVerified);
  assert.equal(unpinnedBody.liveProviderVerified, false);
  assert.equal(unpinnedBody.simulatedDecisionPathVerified, false);

  // 2. Pinned with matching default trigger -> matches shared helper (true)
  const pinnedPath = join(workDir, 'pinned.flow.json');
  await writeFile(
    pinnedPath,
    JSON.stringify({
      ...flowDef,
      pinData: {
        start: { order_id: 'ord_1' },
        fetch_order: { id: 'ord_1', tier: 'vip' },
      },
    }),
  );
  const pinnedCap = capture();
  assert.equal(await runCli(['test', pinnedPath, '--dry-run', '--strict'], pinnedCap.io), 0);
  const pinnedBody = JSON.parse(pinnedCap.out()) as Record<string, unknown>;
  const expectedPinned = computeSimulationVerificationSummary(pinnedBody);
  assert.equal(pinnedBody.liveProviderVerified, expectedPinned.liveProviderVerified);
  assert.equal(pinnedBody.simulatedDecisionPathVerified, expectedPinned.simulatedDecisionPathVerified);
  assert.equal(pinnedBody.liveProviderVerified, false);
  assert.equal(pinnedBody.simulatedDecisionPathVerified, true);

  // 3. Static pin shadowed by different custom trigger -> pinWarnings -> matches shared helper (false)
  const shadowedCap = capture();
  assert.equal(await runCli(['test', pinnedPath, '--input', '{"order_id":"ord_999"}', '--dry-run', '--strict'], shadowedCap.io), 1);
  const shadowedBody = JSON.parse(shadowedCap.out()) as Record<string, unknown>;
  const expectedShadowed = computeSimulationVerificationSummary(shadowedBody);
  assert.equal(shadowedBody.liveProviderVerified, expectedShadowed.liveProviderVerified);
  assert.equal(shadowedBody.simulatedDecisionPathVerified, expectedShadowed.simulatedDecisionPathVerified);
  assert.equal(shadowedBody.liveProviderVerified, false);
  assert.equal(shadowedBody.simulatedDecisionPathVerified, false);
});

test('V30-P1-02 / V30-P2-03: CLI test --dry-run --strict propagates for_each output.results taint, keeps output.count clean, and honors simulator step.inconclusive', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'flows-cli-v30-loop-'));
  t.after(async () => { await rm(workDir, { recursive: true, force: true }); });
  const top25 = exportTop25ConnectTools();
  const shopifyGetOrder = top25.find(tool => tool.name === 'shopify_get_order');
  assert.ok(shopifyGetOrder, 'shopify_get_order descriptor must exist');

  const directLoopFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'cli-v30-loop-direct',
    title: 'Direct lookup inside for_each',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'orders',
        type: 'for_each',
        items: { $expr: 'trigger.orders' },
        body: [
          {
            id: 'lookup',
            type: 'connect_tool',
            tool: 'shopify_get_order',
            schemaHash: shopifyGetOrder.schemaHash,
            sideEffects: 'none',
            args: { order_id: { $expr: 'loop.item.id' } },
          },
        ],
      },
      {
        id: 'check_paid',
        type: 'branch',
        condition: {
          op: 'any',
          path: 'steps.orders.output.results',
          where: { op: 'eq', path: 'financial_status', value: 'paid' },
        },
      },
      { id: 'paid_done', type: 'noop' },
      { id: 'unpaid_done', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'orders' },
      { from: 'orders', port: 'after_loop', to: 'check_paid' },
      { from: 'check_paid', port: 'true', to: 'paid_done' },
      { from: 'check_paid', port: 'false', to: 'unpaid_done' },
    ],
  };

  const transformLoopFlow = {
    ...directLoopFlow,
    slug: 'cli-v30-loop-transform',
    title: 'Lookup + transform inside for_each',
    nodes: [
      {
        id: 'orders',
        type: 'for_each',
        items: { $expr: 'trigger.orders' },
        body: [
          {
            id: 'lookup',
            type: 'connect_tool',
            tool: 'shopify_get_order',
            schemaHash: shopifyGetOrder.schemaHash,
            sideEffects: 'none',
            args: { order_id: { $expr: 'loop.item.id' } },
          },
          {
            id: 'extract',
            type: 'transform',
            output: { financial_status: { $expr: 'steps.lookup.output.financial_status' } },
          },
        ],
      },
      ...directLoopFlow.nodes.slice(1),
    ],
  };

  const countOnlyLoopFlow = {
    ...directLoopFlow,
    slug: 'cli-v30-loop-count-only',
    title: 'Branch only on output.count over non-synthetic trigger items',
    nodes: [
      directLoopFlow.nodes[0],
      {
        id: 'check_count',
        type: 'branch',
        condition: { op: 'gt', path: 'steps.orders.output.count', value: 0 },
      },
      { id: 'has_items', type: 'noop' },
      { id: 'no_items', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'orders' },
      { from: 'orders', port: 'after_loop', to: 'check_count' },
      { from: 'check_count', port: 'true', to: 'has_items' },
      { from: 'check_count', port: 'false', to: 'no_items' },
    ],
  };

  const inputArg = '{"orders":[{"id":"ord_1"}]}';

  // 1 & 2: Direct lookup AND lookup+transform unpinned -> strict fails (exit 1), inconclusive=['check_paid'], requiredFixtures=['lookup']
  for (const [name, flow] of [['direct', directLoopFlow], ['transform', transformLoopFlow]] as const) {
    const unpinnedFile = join(workDir, `${name}-unpinned.flow.json`);
    await writeFile(unpinnedFile, JSON.stringify(flow));
    const cap = capture();
    assert.equal(await runCli(['test', unpinnedFile, '--input', inputArg, '--dry-run', '--strict'], cap.io), 1, name);
    const body = JSON.parse(cap.out()) as {
      ok: boolean;
      liveProviderVerified: boolean;
      simulatedDecisionPathVerified: boolean;
      requiredFixtures: string[];
      provenance: DryRunProvenanceSummary;
    };
    assert.equal(body.ok, true, name);
    assert.equal(body.liveProviderVerified, false, name);
    assert.equal(body.simulatedDecisionPathVerified, false, name);
    assert.deepEqual(body.provenance.inconclusive, ['check_paid'], name);
    assert.deepEqual(body.requiredFixtures, ['lookup'], name);

    // 3: Pinning paid order fixture clears taint -> strict passes (exit 0), simulatedDecisionPathVerified=true
    const pinnedFile = join(workDir, `${name}-pinned.flow.json`);
    await writeFile(
      pinnedFile,
      JSON.stringify({
        ...flow,
        pinData: {
          start: { orders: [{ id: 'ord_1' }] },
          lookup: { id: 'ord_1', financial_status: 'paid' },
        },
      }),
    );
    const pinCap = capture();
    assert.equal(await runCli(['test', pinnedFile, '--dry-run', '--strict'], pinCap.io), 0, `${name} pinned`);
    const pinBody = JSON.parse(pinCap.out()) as {
      ok: boolean;
      liveProviderVerified: boolean;
      simulatedDecisionPathVerified: boolean;
      requiredFixtures: string[];
      provenance: DryRunProvenanceSummary;
      steps: Array<{ nodeId: string }>;
    };
    assert.equal(pinBody.ok, true, `${name} pinned`);
    assert.equal(pinBody.liveProviderVerified, false, `${name} pinned`);
    assert.equal(pinBody.simulatedDecisionPathVerified, true, `${name} pinned`);
    assert.deepEqual(pinBody.provenance.inconclusive, [], `${name} pinned`);
    assert.deepEqual(pinBody.requiredFixtures, [], `${name} pinned`);
    assert.ok(pinBody.steps.some(s => s.nodeId === 'paid_done'), `${name} pinned route`);
  }

  // 4: Branching only on steps.orders.output.count over non-synthetic trigger items -> strict passes (exit 0)
  const countFile = join(workDir, 'count-only.flow.json');
  await writeFile(countFile, JSON.stringify(countOnlyLoopFlow));
  const countCap = capture();
  assert.equal(await runCli(['test', countFile, '--input', inputArg, '--dry-run', '--strict'], countCap.io), 0);
  const countBody = JSON.parse(countCap.out()) as {
    ok: boolean;
    liveProviderVerified: boolean;
    simulatedDecisionPathVerified: boolean;
    requiredFixtures: string[];
    provenance: DryRunProvenanceSummary;
    steps: Array<{ nodeId: string }>;
  };
  assert.equal(countBody.ok, true);
  assert.equal(countBody.liveProviderVerified, false);
  assert.equal(countBody.simulatedDecisionPathVerified, true);
  assert.deepEqual(countBody.provenance.inconclusive, []);
  assert.deepEqual(countBody.requiredFixtures, []);
  assert.ok(countBody.steps.some(s => s.nodeId === 'has_items'));

  // 5: buildDryRunProvenance honors simulator-emitted step.inconclusive + missingFixtures authoritatively
  const simEmittedProv = buildDryRunProvenance(
    { nodes: [{ id: 'write_order', type: 'connect_tool' }] },
    {
      ok: true,
      dryRun: true,
      executedExternalWrites: 0,
      executedReadOnlyHooks: 0,
      finalStatus: 'succeeded',
      steps: [
        {
          nodeId: 'write_order',
          type: 'connect_tool',
          status: 'succeeded',
          usedPinData: false,
          skippedWrite: true,
          inconclusive: true,
          missingFixtures: ['lookup'],
        },
      ],
    },
  );
  assert.deepEqual(simEmittedProv.inconclusive, ['write_order']);
  assert.equal(simEmittedProv.steps[0]?.inconclusive, true);
  assert.deepEqual(simEmittedProv.steps[0]?.dependsOnSyntheticSteps, ['lookup']);
});
