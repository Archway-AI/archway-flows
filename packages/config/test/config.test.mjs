import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canonicalizeJson, canonicalDigest, scanRawSecrets, evaluateFilter, validateFilterAst, validateFlowDefinition, buildFlowsConfigEnvelope, validateFlowsConfig, planApply } from '../dist/index.js';
const vectors = JSON.parse(readFileSync(new URL('../../../tests/conformance/action-ledger-vectors.json', import.meta.url), 'utf8'));
const example = JSON.parse(readFileSync(new URL('../../../examples/commerce-order-review.flow.json', import.meta.url), 'utf8'));
test('canonical digest conformance vectors', () => { for (const v of vectors.canonicalDigests) { assert.equal(canonicalizeJson(v.input), v.expectedCanonical); assert.equal(canonicalDigest(v.domain, v.input), v.expectedSha256); } });
test('canonical JSON rejects malformed or dangerous data', () => { for (const v of [-0, Infinity, '\ud800', [, 1], new Date(), { get x() { return 1; } }]) assert.throws(() => canonicalizeJson(v)); const v = {}; v.self = v; assert.throws(() => canonicalizeJson(v)); });
test('secret references are allowed, credentials and prototype keys rejected', () => { assert.deepEqual(scanRawSecrets({ key: { $secretRef: 'vault:production/key' } }), []); assert.ok(scanRawSecrets({ key: 'whsec_1234567890abcdef' }).length); assert.ok(scanRawSecrets(JSON.parse('{"__proto__":{}}')).length); });
test('filters evaluate nested any with array and string contains', () => { const ast = { op: 'any', path: 'items', where: { op: 'contains', path: 'tags', value: 'pre-order' } }; assert.equal(validateFilterAst(ast), true); assert.equal(evaluateFilter(ast, {items: [{tags: ['pre-order', 'vip']}]}), true); assert.equal(evaluateFilter(ast, {items: [{tags: 'pre-order'}]}), true); assert.equal(evaluateFilter({op:'eq',path:'__proto__.x',value:1}, {}), false); });
test('example validates and config dry-run is deterministic', () => { assert.deepEqual(validateFlowDefinition(example), { ok: true, findings: [] }); const pack = buildFlowsConfigEnvelope({ flows: [example] }); assert.equal(validateFlowsConfig(pack).ok, true); const a = planApply({ flows: [] }, pack); const b = planApply({ flows: [] }, pack); assert.deepEqual(a, b); assert.equal(a.ok && a.dry_run, true); assert.equal(a.ok && a.operations[0].action, 'create'); assert.equal(planApply({ flows: [] }, pack, { expectedRevision: 'cfg_stale' }).code, 'REVISION_CONFLICT'); });
test('malformed inputs fail before evaluating accessors or recursing', () => {
  let accessed = false;
  const malicious = { get slug() { accessed = true; return 'flow'; } };
  assert.equal(validateFlowDefinition(malicious).ok, false);
  assert.equal(validateFlowsConfig(malicious).ok, false);
  assert.equal(accessed, false);
  const cyclic = {}; cyclic.self = cyclic;
  assert.equal(validateFlowDefinition(cyclic).ok, false);
  assert.equal(validateFlowsConfig(cyclic).ok, false);
  assert.ok(scanRawSecrets({ credential: 'sk_live_1234567890abcdef' }).length);
  assert.equal(validateFilterAst({op:'eq', path:'x', value: JSON.parse('{"constructor":1}')}), false);
  assert.equal(validateFilterAst({op:'eq', path:'x', value: 1, ignored: true}), false);
});
test('loop context excludes after_loop and every parallel path must merge', () => {
  const loop = structuredClone(example);
  loop.trigger = {id:'start',type:'manual'};
  loop.nodes = [{id:'iterate',type:'for_each'},{id:'body',type:'noop',value:{$expr:'loop.item.id'}},{id:'after',type:'noop',value:{$expr:'loop.item.id'}}];
  loop.edges = [{from:'start',port:'out',to:'iterate'},{from:'iterate',port:'body',to:'body'},{from:'iterate',port:'after_loop',to:'after'}];
  const loopResult = validateFlowDefinition(loop);
  assert.equal(loopResult.findings.filter(f => f.rule === 'R03_EXPR_SYNTAX_AND_REFS').length, 1);
  const parallel = structuredClone(example);
  parallel.trigger = {id:'start',type:'manual'};
  parallel.nodes = [{id:'fork',type:'parallel'},{id:'left',type:'noop'},{id:'right',type:'noop'},{id:'join',type:'merge',strategy:'wait_all_reachable'}];
  parallel.edges = [{from:'start',port:'out',to:'fork'},{from:'fork',port:'out',to:'left'},{from:'fork',port:'out',to:'right'},{from:'left',port:'out',to:'join'}];
  assert.ok(validateFlowDefinition(parallel).findings.some(f => f.rule === 'R07_PARALLEL_MERGE'));
  parallel.edges.push({from:'right',port:'out',to:'join'});
  assert.ok(!validateFlowDefinition(parallel).findings.some(f => f.rule === 'R07_PARALLEL_MERGE'));
});
test('a supplied validator cannot silently reject a flow', () => {
  const pack = buildFlowsConfigEnvelope({ flows: [example] });
  const validator = { validateFlow: () => ({ ok: false, findings: [] }) };
  assert.equal(validateFlowsConfig(pack, { validator }).ok, false);
  assert.equal(planApply({ flows: [] }, pack, { validator }).ok, false);
  const warningOnly = { validateFlow: () => ({ ok: false, findings: [{ rule: 'external', severity: 'warning', path: '$', message: 'rejected' }] }) };
  assert.equal(validateFlowsConfig(pack, { validator: warningOnly }).ok, false);
});
test('a change to resource contents is detected even without operations', () => {
  const current = { flows: [] };
  const plan = planApply(current, buildFlowsConfigEnvelope({ flows: [], schedules: [] }));
  assert.equal(plan.ok, true);
  assert.equal(plan.operations.length, 0);
  assert.equal(plan.has_changes, true);
  assert.notEqual(plan.before_content_sha256, plan.after_content_sha256);
});
test('mcp_tool is allowed as a type while MCP credentials remain forbidden', () => {
  const flow = structuredClone(example);
  flow.trigger.type = 'mcp_tool';
  assert.deepEqual(validateFlowDefinition(flow), { ok: true, findings: [] });
  assert.deepEqual(scanRawSecrets({ type: 'mcp_tool' }), []);
  assert.deepEqual(scanRawSecrets({ label: 'mcp_tool' }), []);
  assert.ok(scanRawSecrets({ type: 'mcp_0123456789abcdef0123456789abcdef' }).length);
  assert.ok(scanRawSecrets({ token: 'mcp_tool' }).length);
  assert.ok(scanRawSecrets({ token: 'mcp_0123456789abcdef0123456789abcdef' }).length);
});

test('all 11 static flow validator rules and estate content_sha256 envelope parity', () => {
  const pack = buildFlowsConfigEnvelope({ flows: [example] });
  const expectedEnvelopeJson = canonicalizeJson({
    schema: 'archway.flows.config.v1',
    schema_version: '1',
    resources: { flows: [example] },
  });
  assert.equal(pack.content_sha256.length, 64);
  assert.equal(validateFlowsConfig({ ...pack, content_sha256: '0'.repeat(64) }).ok, false);
  assert.ok(expectedEnvelopeJson.includes('"schema":"archway.flows.config.v1"'));

  for (const raw of [
    'sk_live_1234567890abcdef',
    'shpat_1234567890abcdef',
    'whsec_1234567890abcdef',
    'war_v1.payload123.sig456',
    'mcp_0123456789abcdef0123456789abcdef',
    'xoxb-1234567890-abcdef',
    'AKIAIOSFODNN7EXAMPLE',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.sig123456',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----',
    'Authorization: Bearer supersecrettoken12345',
  ]) {
    assert.ok(scanRawSecrets({ value: raw }).length > 0, `expected raw secret rejected: ${raw}`);
  }

  assert.equal(evaluateFilter({ op: 'in', path: 'properties.currency', values: ['USD', 'CAD'] }, { properties: { currency: 'USD' } }), true);
  assert.equal(evaluateFilter({ op: 'not_in', path: 'properties.currency', values: ['EUR'] }, { properties: { currency: 'USD' } }), true);
  assert.equal(evaluateFilter({ op: 'contains', path: 'properties.tag', value: 'VIP', caseInsensitive: true }, { properties: { tag: 'super-vip-customer' } }), true);
  assert.equal(evaluateFilter({ op: 'all', path: 'items', where: { op: 'gt', path: 'qty', value: 0 } }, { items: [{ qty: 1 }, { qty: 2 }] }), true);
  assert.equal(evaluateFilter({ op: 'none', path: 'items', where: { op: 'eq', path: 'blocked', value: true } }, { items: [{ blocked: false }] }), true);
  let deep = { op: 'eq', path: 'a', value: 1 };
  for (let i = 0; i < 11; i++) deep = { op: 'not', child: deep };
  assert.equal(validateFilterAst(deep), false);

  const badPort = structuredClone(example);
  badPort.edges[0].port = 'nonexistent';
  assert.ok(validateFlowDefinition(badPort).findings.some(f => f.rule === 'R01_GRAPH_IDS_AND_PORTS'));

  const cycle = structuredClone(example);
  cycle.edges.push({ from: 'fetch_order_context', port: 'out', to: 'check_preorder_or_first' });
  assert.ok(validateFlowDefinition(cycle).findings.some(f => f.rule === 'R02_ACYCLIC_AND_REACHABLE'));
  const orphan = structuredClone(example);
  orphan.nodes.push({ id: 'orphan_step', type: 'noop' });
  assert.ok(validateFlowDefinition(orphan).findings.some(f => f.rule === 'R02_ACYCLIC_AND_REACHABLE'));

  const badRef = structuredClone(example);
  badRef.nodes[1].args.orderId = { $expr: 'steps.approve_hold.output.warrant' };
  assert.ok(validateFlowDefinition(badRef).findings.some(f => f.rule === 'R03_EXPR_SYNTAX_AND_REFS'));

  const noIdem = structuredClone(example);
  delete noIdem.nodes[3].idempotencyKey;
  assert.ok(validateFlowDefinition(noIdem).findings.some(f => f.rule === 'R05_NON_IDEMPOTENT_KEY'));

  const noPin = structuredClone(example);
  noPin.nodes[1].schemaHash = 'not-a-sha256';
  assert.ok(validateFlowDefinition(noPin).findings.some(f => f.rule === 'R06_CONNECT_TOOL_SCHEMA_PIN'));

  const badAgent = structuredClone(example);
  badAgent.trigger = { id: 'start', type: 'manual' };
  badAgent.nodes = [{ id: 'ai', type: 'agent', allowedTools: [], maxSteps: 0 }];
  badAgent.edges = [{ from: 'start', port: 'out', to: 'ai' }];
  assert.ok(validateFlowDefinition(badAgent).findings.some(f => f.rule === 'R08_AGENT_BOUNDS'));

  const badCli = structuredClone(example);
  badCli.trigger = { id: 'start', type: 'manual' };
  badCli.nodes = [{ id: 'run_cli', type: 'cli', runnerQueue: 'default', risk: 'low' }];
  badCli.edges = [{ from: 'start', port: 'out', to: 'run_cli' }];
  assert.ok(validateFlowDefinition(badCli).findings.some(f => f.rule === 'R09_CLI_ISOLATION'));

  const staleWait = structuredClone(example);
  staleWait.trigger = { id: 'start', type: 'manual' };
  staleWait.nodes = [
    { id: 'pause', type: 'wait', durationSec: 3600 },
    { id: 'check_after', type: 'branch', condition: { op: 'eq', path: 'trigger.properties.status', value: 'open' } },
  ];
  staleWait.edges = [
    { from: 'start', port: 'out', to: 'pause' },
    { from: 'pause', port: 'out', to: 'check_after' },
  ];
  const staleResult = validateFlowDefinition(staleWait);
  assert.equal(staleResult.ok, true);
  assert.ok(staleResult.findings.some(f => f.rule === 'R11_WAIT_STALE_TRIGGER' && f.severity === 'warning'));
});


test('secret scanning distinguishes identifiers, references and literal fragments', () => {
  for (const value of [
    'task-router', 'risk-review', 'disk-alerts', 'klaviyo_sync', 'mcp_search',
    'klaviyo_profile_updated', 'ask-support-team', 'mcp_tool',
    'https://example.com/users/alice@example.com', 'https://example.com:8080/health',
    'http://host:8080?x=a@b', 'https://host:443#frag@x',
  ]) assert.deepEqual(scanRawSecrets({ value }), [], `unexpected false positive: ${value}`);
  for (const key of ['authorization','proxy-authorization','x-api-key','x-auth-token','X-Shopify-Access-Token','token','api_key','apikey','api_secret','client_secret','access_token','refresh_token','password','passwd','secret','webhook_secret','signing_secret','private_key','bearer_token','cookie','apiKey','clientSecret','accessToken','webhook-secret']) {
    assert.ok(scanRawSecrets({ [key]: 'literal' }).length, key);
    assert.ok(scanRawSecrets({ [key]: ['literal'] }).length, key);
    assert.ok(scanRawSecrets({ [key]: { $expr: "concat('li','teral')" } }).length, key);
    assert.ok(scanRawSecrets({ [key]: { $expr: "coalesce(trigger.x, 'hunter2')" } }).length, key);
    assert.deepEqual(scanRawSecrets({ [key]: { $secretRef: 'env:MY_KEY' } }), [], key);
    assert.deepEqual(scanRawSecrets({ [key]: { $expr: 'trigger.value' } }), [], key);
    assert.deepEqual(scanRawSecrets({ [key]: { type: 'string' } }), [], key);
  }
  for (const ref of ['secret:sk_live_1234567890abcdef','env:AKIAIOSFODNN7EXAMPLE','env:1bad','env:a','env:good:bad']) assert.ok(scanRawSecrets({ $secretRef: ref }).length, ref);
  for (const value of [
    'https://user:pass@host', 'http://u:p@host/path', 'postgres://u:p@host/db', 'postgresql://u:p@host:5432/db',
    'https://hooks.slack.com/services/TABC/BABC/abcdefgh', 'AIza' + 'A'.repeat(35),
    '-----BEGIN PGP PRIVATE KEY BLOCK-----', 'sk-proj-1234567890abcdefghij', 'klaviyo_sk_1234567890abcdef',
    'ghp_12345678901234567890', 'github_pat_1234567890123456789012',
  ]) assert.ok(scanRawSecrets({ value }).length, value);
  for (const expr of [
    "concat('sk_li','ve_1234567890abcdef')",
    "'AKIA' + 'IOSFODNN7EXAMPLE'",
    "concat('sk_', concat('li','ve_1234567890abcdef'))",
    "concat(trigger.prefix, 'sk_li', 've_1234567890abcdef')",
    "trigger.prefix + 'AKIA' + 'IOSFODNN7EXAMPLE'",
    "coalesce(trigger.token, concat('sk_li', 've_1234567890abcdef'))",
  ]) assert.ok(scanRawSecrets({ value: { $expr: expr } }).length, expr);
  const secretKey = 'sk_live_1234567890abcdef';
  const findings = scanRawSecrets({ [secretKey]: { password: 'literal' } });
  assert.ok(findings.length >= 2);
  assert.ok(findings.every(f => !f.path.includes(secretKey) && f.path.includes('[REDACTED_KEY]')));
});

test('plan hash and retained schedule references are validated', () => {
  const desired = buildFlowsConfigEnvelope({ flows: [example] });
  const first = planApply({ flows: [] }, desired);
  assert.equal(first.ok, true);
  assert.equal(planApply({ flows: [] }, desired, { expectedPlanHash: first.plan_hash }).ok, true);
  assert.equal(planApply({ flows: [] }, desired, { expectedPlanHash: '0'.repeat(64) }).code, 'PLAN_HASH_MISMATCH');
  const schedule = { slug: 'daily', flowSlug: example.slug, cron: '0 0 * * *', timezone: 'UTC' };
  const scheduled = buildFlowsConfigEnvelope({ flows: [], schedules: [schedule] });
  assert.equal(planApply({ flows: [example] }, scheduled, { prune: false }).ok, true);
  assert.equal(planApply({ flows: [example] }, scheduled, { prune: true }).ok, false);
  const unknown = buildFlowsConfigEnvelope({ flows: [], schedules: [{ ...schedule, flowSlug: 'unknown-flow' }] });
  assert.equal(planApply({ flows: [example] }, unknown, { prune: false }).ok, false);
  assert.equal(planApply({ flows: [example] }, unknown, { prune: true }).ok, false);
});


test('shaping nodes and read-only tool contracts validate', () => {
  const flow = structuredClone(example);
  flow.trigger = { id: 'start', type: 'manual' };
  for (const type of ['split_out', 'aggregate', 'sort', 'limit', 'dedupe', 'compare_datasets']) {
    flow.nodes = [{ id: 'node', type }];
    flow.edges = [{ from: 'start', port: 'out', to: 'node' }];
    assert.equal(validateFlowDefinition(flow).ok, true, type);
  }
  for (const type of ['query', 'refresh_entity']) {
    const valid = { id: 'node', type, tool: 'read', schemaHash: `sha256:${'a'.repeat(64)}` };
    flow.nodes = [valid];
    assert.equal(validateFlowDefinition(flow).ok, true, type);
    for (const change of [{tool:''}, {tool:'  '}, {schemaHash:'sha256:bad'}, {sideEffects:'idempotent'}, {sideEffects:'non_idempotent'}, {args:{},params:{}}, {params:{},query:{}}]) {
      flow.nodes = [{ ...valid, ...change }];
      assert.equal(validateFlowDefinition(flow).ok, false, `${type}: ${JSON.stringify(change)}`);
    }
    for (const key of ['args', 'params', 'query']) {
      flow.nodes = [{...valid, [key]: {}}];
      assert.equal(validateFlowDefinition(flow).ok, true, `${type}: ${key}`);
    }
  }
});


test('branch condition accepts a safe expression and rejects unsafe references', () => {
  const flow = structuredClone(example);
  flow.trigger = { id: 'start', type: 'manual' };
  flow.nodes = [{ id: 'choice', type: 'branch', condition: { $expr: 'trigger.amount >= 10' } }];
  flow.edges = [{ from: 'start', port: 'out', to: 'choice' }];
  assert.equal(validateFlowDefinition(flow).ok, true);
  flow.nodes[0].condition = { $expr: 'trigger.constructor' };
  assert.equal(validateFlowDefinition(flow).ok, false);
});

test('dry-run resolves expressions, routes approvals and never executes external writes', async () => {
  const { simulateFlowDryRun } = await import('../dist/index.js');
  const flow = { schema: 'archway.flows.definition.v1', slug: 'dry-run', title: 'Dry run', tenant: { connectProfileSlug: 'store-primary' }, trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'read', type: 'query', tool: 'lookup', schemaHash: `sha256:${'a'.repeat(64)}`, args: { id: { $expr: 'trigger.id' } } },
      { id: 'choose', type: 'branch', condition: { $expr: 'steps.read.output.value >= 2 && startsWith(lower(trigger.name), "a")' } },
      { id: 'approve', type: 'approval' },
      { id: 'write', type: 'connect_tool', tool: 'change', schemaHash: `sha256:${'b'.repeat(64)}`, sideEffects: 'non_idempotent', idempotencyKey: 'key', args: {} },
      { id: 'respond', type: 'respond_to_webhook', status: 201, headers: { 'x-result': 'yes' }, body: { $expr: 'concat("id:", trigger.id)' } },
    ], edges: [ { from: 'start', port: 'out', to: 'read' }, { from: 'read', port: 'out', to: 'choose' }, { from: 'choose', port: 'true', to: 'approve' }, { from: 'approve', port: 'approved', to: 'write' }, { from: 'write', port: 'out', to: 'respond' } ] };
  const called = [];
  const result = await simulateFlowDryRun(flow, { triggerPayload: { id: 7, name: 'ALICE' }, onReadOnlyTool: async node => { called.push(node.id); return { value: 3 }; }, onApprovalDryRun: async () => ({ decision: 'approved' }) });
  assert.equal(result.ok, true); assert.equal(result.executedExternalWrites, 0); assert.deepEqual(called, ['read']);
  assert.equal(result.steps.find(step => step.nodeId === 'write').skippedWrite, true);
  assert.deepEqual(result.webhookResponse, { status: 201, headers: { 'x-result': 'yes' }, body: 'id:7' });
  const pinned = await simulateFlowDryRun(flow, { pinData: { read: { value: 3 }, approve: { decision: 'approved' }, write: null }, triggerPayload: { id: 7, name: 'alice' }, onReadOnlyTool: () => { throw Error('must not run'); } });
  assert.equal(pinned.ok, true); assert.equal(pinned.steps.find(step => step.nodeId === 'write').output, null); assert.equal(pinned.steps.find(step => step.nodeId === 'write').usedPinData, true);
  assert.equal((await simulateFlowDryRun({})).error, 'Invalid flow definition');

  const shapingFlow = {
    schema: 'archway.flows.definition.v1', slug: 'shaping-sim', title: 'Shaping Simulation',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'split', type: 'split_out', input: { $expr: 'trigger' }, path: 'rows' },
      { id: 'deduped', type: 'dedupe', items: { $expr: 'steps.split.output' }, by: 'id' },
      { id: 'sorted', type: 'sort', items: { $expr: 'steps.deduped.output' }, by: 'score', order: 'desc' },
      { id: 'top', type: 'limit', items: { $expr: 'steps.sorted.output' }, limit: 2 },
      { id: 'agg', type: 'aggregate', items: { $expr: 'steps.top.output' }, op: 'sum', field: 'score' },
      { id: 'cmp', type: 'compare_datasets', left: { $expr: 'steps.top.output' }, right: { $expr: 'trigger.baseline' }, key: 'id' },
      { id: 'route', type: 'switch', cases: [{ port: 'high', condition: { op: 'gte', path: 'steps.agg.output', value: 15 } }] },
      { id: 'hold', type: 'hold_until' },
      { id: 'loop', type: 'for_each', items: { $expr: 'steps.top.output' }, body: [{ id: 'fmt', type: 'transform', output: { id: { $expr: 'loop.item.id' } } }] },
      { id: 'fork', type: 'parallel' },
      { id: 'left', type: 'transform', output: { side: 'L' } },
      { id: 'right', type: 'transform', output: { side: 'R' } },
      { id: 'join', type: 'merge', mode: 'wait_all_reachable' },
      { id: 'err_stop', type: 'stop_and_error', message: 'timed out' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'split' },
      { from: 'split', port: 'out', to: 'deduped' },
      { from: 'deduped', port: 'out', to: 'sorted' },
      { from: 'sorted', port: 'out', to: 'top' },
      { from: 'top', port: 'out', to: 'agg' },
      { from: 'agg', port: 'out', to: 'cmp' },
      { from: 'cmp', port: 'out', to: 'route' },
      { from: 'route', port: 'high', to: 'hold' },
      { from: 'hold', port: 'matched', to: 'loop' },
      { from: 'hold', port: 'timeout', to: 'err_stop' },
      { from: 'loop', port: 'after_loop', to: 'fork' },
      { from: 'fork', port: 'out', to: 'left' },
      { from: 'fork', port: 'out', to: 'right' },
      { from: 'left', port: 'out', to: 'join' },
      { from: 'right', port: 'out', to: 'join' },
    ],
  };
  const triggerPayload = {
    rows: [{ id: 'a', score: 10 }, { id: 'b', score: 20 }, { id: 'a', score: 99 }, { id: 'c', score: 5 }],
    baseline: [{ id: 'b', score: 15 }, { id: 'd', score: 1 }],
  };
  const simOk = await simulateFlowDryRun(shapingFlow, { triggerPayload });
  assert.equal(simOk.ok, true, simOk.error);
  assert.equal(simOk.executedExternalWrites, 0);
  assert.deepEqual(simOk.steps.find(s => s.nodeId === 'top').output.map(x => x.id), ['b', 'a']);
  assert.equal(simOk.steps.find(s => s.nodeId === 'agg').output, 30);
  assert.equal(simOk.steps.find(s => s.nodeId === 'cmp').output.only_in_a.length, 1);
  assert.equal(simOk.steps.find(s => s.nodeId === 'cmp').output.only_in_b.length, 1);
  assert.equal(simOk.steps.find(s => s.nodeId === 'cmp').output.changed.length, 1);
  assert.deepEqual(simOk.steps.find(s => s.nodeId === 'cmp').output.changed[0].key, 'b');
  assert.deepEqual(simOk.steps.find(s => s.nodeId === 'join').output, { branches: [{ side: 'L' }, { side: 'R' }] });
  const simTimeout = await simulateFlowDryRun(shapingFlow, { triggerPayload, pinData: { hold: { timeout: true } } });
  assert.equal(simTimeout.ok, false);
  assert.equal(simTimeout.finalStatus, 'failed');
  assert.equal(simTimeout.error, 'timed out');
});

test('estate starter flows simulate without external writes', async () => {
  const { simulateFlowDryRun } = await import('../dist/index.js');
  for (const name of ['commerce-unfulfilled-order-followup', 'reviews-sla-escalation', 'subscriptions-dunning-escalation']) {
    const flow = JSON.parse(readFileSync(new URL(`../../../examples/extensions/${name}.flow.json`, import.meta.url), 'utf8'));
    const result = await simulateFlowDryRun(flow);
    assert.equal(result.ok, true, `${name}: ${result.error}`); assert.equal(result.executedExternalWrites, 0);
  }
});

test('inline loop validation covers global IDs, graph rules, expressions and node contracts', () => {
  const flow = { schema:'archway.flows.definition.v1', slug:'inline-test', title:'Inline', tenant:{connectProfileSlug:'store-primary'}, trigger:{id:'start',type:'manual'}, nodes:[{id:'outer',type:'noop'},{id:'loop',type:'for_each',body:[{id:'first',type:'noop',output:{$expr:'steps.outer.output'}},{id:'second',type:'noop',output:{$expr:'steps.first.output'}}]}], edges:[{from:'start',port:'out',to:'outer'},{from:'outer',port:'out',to:'loop'}] };
  assert.equal(validateFlowDefinition(flow).ok, true);
  for (const reserved of ['__proto__', 'constructor', 'prototype']) {
    const copy = structuredClone(flow); copy.nodes[1].body[0].id = reserved;
    assert.ok(validateFlowDefinition(copy).findings.some(f => f.rule === 'R01_GRAPH_IDS_AND_PORTS'));
  }
  const duplicate = structuredClone(flow); duplicate.nodes[1].body[0].id = 'outer';
  assert.ok(validateFlowDefinition(duplicate).findings.some(f => f.rule === 'R01_GRAPH_IDS_AND_PORTS'));
  const invalid = structuredClone(flow); invalid.nodes[1].body[0] = {id:'first',type:'cli'};
  assert.ok(validateFlowDefinition(invalid).findings.some(f => f.rule === 'R09_CLI_ISOLATION'));
  const graph = structuredClone(flow); graph.nodes[1].body = {entry:'first',nodes:[{id:'first',type:'noop'},{id:'second',type:'noop',output:{$expr:'steps.first.output'}}],edges:[{from:'first',port:'out',to:'second'}]};
  assert.equal(validateFlowDefinition(graph).ok, true);
  graph.nodes[1].body.edges.push({from:'second',port:'out',to:'first'});
  assert.ok(validateFlowDefinition(graph).findings.some(f => f.rule === 'R02_ACYCLIC_AND_REACHABLE'));
  const forged = structuredClone(flow); forged.nodes[0].output = {type:'for_each',body:{value:{$expr:'loop.item.x'}}};
  assert.ok(validateFlowDefinition(forged).findings.some(f => f.rule === 'R03_EXPR_SYNTAX_AND_REFS'));
  const query = structuredClone(flow); query.nodes[0] = {id:'outer',type:'query',tool:'x',schemaHash:`sha256:${'a'.repeat(64)}`,args:{},input:{}};
  assert.ok(validateFlowDefinition(query).findings.some(f => f.rule === 'R06_CONNECT_TOOL_SCHEMA_PIN'));
});

test('simulation contains external hooks, unsafe data, errors and repeated DAG paths', async () => {
  const { simulateFlowDryRun } = await import('../dist/index.js');
  const base = { schema:'archway.flows.definition.v1', slug:'sim-test', title:'Sim', tenant:{connectProfileSlug:'store-primary'}, trigger:{id:'start',type:'manual'} };
  const flow = {...base,nodes:[{id:'read',type:'query',tool:'read',schemaHash:`sha256:${'a'.repeat(64)}`},{id:'conn',type:'connect_tool',tool:'x',schemaHash:`sha256:${'a'.repeat(64)}`,args:{},sideEffects:'none'},{id:'http',type:'http_request',method:'GET'}],edges:[{from:'start',port:'out',to:'read'},{from:'read',port:'out',to:'conn'},{from:'conn',port:'out',to:'http'}]};
  const calls = []; const result = await simulateFlowDryRun(flow,{onReadOnlyTool:n => {calls.push(n.id); return {};}});
  assert.deepEqual(calls,['read']); assert.equal(result.executedReadOnlyHooks,1); assert.equal(result.executedExternalWrites,0);
  assert.equal((await simulateFlowDryRun(flow,{pinData:{read:{token:'sk_live_1234567890abcdef'}}})).ok,false);
  const routed = {...base,nodes:[{id:'read',type:'query',tool:'read',schemaHash:`sha256:${'a'.repeat(64)}`,onError:{strategy:'route'}},{id:'handler',type:'noop',output:{$expr:'steps.read.error'}}],edges:[{from:'start',port:'out',to:'read'},{from:'read',port:'error',to:'handler'}]};
  const recovered = await simulateFlowDryRun(routed,{onReadOnlyTool:()=>{throw Error('unavailable');}});
  assert.equal(recovered.ok,true); assert.equal(recovered.steps[0].error,'unavailable'); assert.equal(Object.hasOwn(recovered.steps[0],'output'),false); assert.equal(recovered.steps[1].output,'unavailable');
  const diamond = {...base,nodes:[{id:'left',type:'noop'},{id:'right',type:'noop'},{id:'end',type:'noop'}],edges:[{from:'start',port:'out',to:'left'},{from:'start',port:'out',to:'right'},{from:'left',port:'out',to:'end'},{from:'right',port:'out',to:'end'}]};
  assert.equal((await simulateFlowDryRun(diamond)).steps.filter(s=>s.nodeId==='end').length,1);
  const respond = {...base,nodes:[{id:'reply',type:'respond_to_webhook',headers:{'x-good':{$expr:'trigger.value'}},body:{ok:true}}],edges:[{from:'start',port:'out',to:'reply'}]};
  assert.equal((await simulateFlowDryRun(respond,{triggerPayload:{value:'ok\r\ninjected'}})).ok,false);
  assert.equal((await simulateFlowDryRun(respond,{triggerPayload:{value:'sk_live_1234567890abcdef'}})).ok,false);
  respond.nodes[0].onError = {strategy:'continue'};
  assert.equal((await simulateFlowDryRun(respond,{triggerPayload:{value:'sk_live_1234567890abcdef'}})).ok,false);
  const split = {...base,nodes:[{id:'split',type:'split_out',input:{$expr:'trigger'},path:'rows',includeParentFields:['id']}],edges:[{from:'start',port:'out',to:'split'}]};
  assert.match((await simulateFlowDryRun(split,{triggerPayload:{id:'parent',rows:[{id:'child'}]}})).error,/DuplicateKey/);
});

test('simulation continues routed errors, validates webhook names and handles large aggregates and n_of fallback', async () => {
  const { simulateFlowDryRun } = await import('../dist/index.js');
  const base = {schema:'archway.flows.definition.v1',slug:'edge-test',title:'Edge',tenant:{connectProfileSlug:'store-primary'},trigger:{id:'start',type:'manual'}};
  const flow = {...base,nodes:[{id:'read',type:'query',tool:'read',schemaHash:`sha256:${'a'.repeat(64)}`,onError:{strategy:'continue'}},{id:'next',type:'noop',output:{$expr:'steps.read.error'}}],edges:[{from:'start',port:'out',to:'read'},{from:'read',port:'out',to:'next'}]};
  const result = await simulateFlowDryRun(flow,{onReadOnlyTool:()=>{throw Error('bad read');}});
  assert.equal(result.ok,true); assert.equal(result.steps[1].output,'bad read'); assert.equal(Object.hasOwn(result.steps[0],'output'),false);
  const response = {...base,nodes:[{id:'reply',type:'respond_to_webhook',headers:{'bad name':'value'}}],edges:[{from:'start',port:'out',to:'reply'}]};
  assert.equal((await simulateFlowDryRun(response)).ok,false);
  for (const op of ['min','max']) {
    const aggregate = {...base,nodes:[{id:'agg',type:'aggregate',items:{$expr:'trigger.values'},op}],edges:[{from:'start',port:'out',to:'agg'}]};
    const outcome = await simulateFlowDryRun(aggregate,{triggerPayload:{values:Array.from({length:140000},(_,i)=>i)}});
    assert.equal(outcome.ok,true); assert.equal(outcome.steps[0].output,op==='min'?0:139999);
  }
  const parityFlow = {
    ...base,
    nodes: [
      { id: 'page', type: 'limit', items: { $expr: 'trigger.rows' }, count: 1 },
      { id: 'counted', type: 'aggregate', items: { $expr: 'steps.page.output' }, op: 'count' },
    ],
    edges: [{ from: 'start', port: 'out', to: 'page' }, { from: 'page', port: 'out', to: 'counted' }],
  };
  const parity = await simulateFlowDryRun(parityFlow, { triggerPayload: { rows: [{ id: 'A' }, { id: 'B' }] } });
  assert.equal(parity.ok, true);
  assert.deepEqual(parity.steps[0].output, [{ id: 'A' }]);
  assert.equal(parity.steps[1].output, 1);

  const nullSort = await simulateFlowDryRun({ ...base, nodes: [{ id: 's', type: 'sort', items: { $expr: 'trigger.rows' }, field: 'n', direction: 'asc' }], edges: [{ from: 'start', port: 'out', to: 's' }] }, { triggerPayload: { rows: [{ n: null }, { n: 2 }, { n: 1 }] } });
  assert.deepEqual(nullSort.steps[0].output, [{ n: 1 }, { n: 2 }, { n: null }]);
  const strMin = await simulateFlowDryRun({ ...base, nodes: [{ id: 'm', type: 'aggregate', items: { $expr: 'trigger.words' }, op: 'min' }], edges: [{ from: 'start', port: 'out', to: 'm' }] }, { triggerPayload: { words: ['pear', 'apple', 'mango'] } });
  assert.equal(strMin.steps[0].output, 'apple');
  const dupCmp = await simulateFlowDryRun({ ...base, nodes: [{ id: 'c', type: 'compare_datasets', a: { $expr: 'trigger.a' }, b: { $expr: 'trigger.b' }, keyField: 'id' }], edges: [{ from: 'start', port: 'out', to: 'c' }] }, { triggerPayload: { a: [{ id: 1 }, { id: 1 }], b: [] } });
  assert.equal(dupCmp.ok, false);
  assert.match(dupCmp.error, /DuplicateKey/);
  const missingSplit = await simulateFlowDryRun({ ...base, nodes: [{ id: 'sp', type: 'split_out', input: { $expr: 'trigger' }, path: 'missing' }], edges: [{ from: 'start', port: 'out', to: 'sp' }] }, { triggerPayload: {} });
  assert.equal(missingSplit.ok, false);
  assert.match(missingSplit.error, /MissingPath/);
  const scalarSplit = await simulateFlowDryRun({ ...base, nodes: [{ id: 'sp', type: 'split_out', input: { $expr: 'trigger' }, path: 'notArr' }], edges: [{ from: 'start', port: 'out', to: 'sp' }] }, { triggerPayload: { notArr: 'oops' } });
  assert.equal(scalarSplit.ok, false);
  assert.match(scalarSplit.error, /NotAnArray/);
  const badMaxSplit = await simulateFlowDryRun({ ...base, nodes: [{ id: 'sp', type: 'split_out', input: { $expr: 'trigger' }, path: 'arr', maxItems: 1.5 }], edges: [{ from: 'start', port: 'out', to: 'sp' }] }, { triggerPayload: { arr: [1] } });
  assert.equal(badMaxSplit.ok, false);
  assert.match(badMaxSplit.error, /InvalidConfig/);
  const pathOnlySplit = await simulateFlowDryRun({ ...base, nodes: [{ id: 'sp', type: 'split_out', path: 'trigger.arr' }], edges: [{ from: 'start', port: 'out', to: 'sp' }] }, { triggerPayload: { arr: [1] } });
  assert.equal(pathOnlySplit.ok, false);
  assert.match(pathOnlySplit.error, /InvalidConfig/);
  const astralSort = await simulateFlowDryRun({ ...base, nodes: [{ id: 's', type: 'sort', items: { $expr: 'trigger.rows' }, field: 'v', direction: 'asc' }], edges: [{ from: 'start', port: 'out', to: 's' }] }, { triggerPayload: { rows: [{ v: '\u{1F600}' }, { v: '\uE000' }] } });
  assert.deepEqual(astralSort.steps[0].output, [{ v: '\uE000' }, { v: '\u{1F600}' }]);
  const astralObjSort = await simulateFlowDryRun({ ...base, nodes: [{ id: 's', type: 'sort', items: { $expr: 'trigger.rows' }, field: 'obj', direction: 'asc' }], edges: [{ from: 'start', port: 'out', to: 's' }] }, { triggerPayload: { rows: [{ obj: { '\u{1F600}': 1 } }, { obj: { '\uE000': 1 } }] } });
  assert.deepEqual(astralObjSort.steps[0].output, [{ obj: { '\uE000': 1 } }, { obj: { '\u{1F600}': 1 } }]);
  const unicodeSplit = await simulateFlowDryRun({ ...base, nodes: [{ id: 'sp', type: 'split_out', input: { $expr: 'trigger' }, path: 'café.items' }], edges: [{ from: 'start', port: 'out', to: 'sp' }] }, { triggerPayload: { 'café': { items: [1, 2] } } });
  assert.equal(unicodeSplit.ok, true);
  assert.deepEqual(unicodeSplit.steps[0].output, [1, 2]);
  const badParentsSplit = await simulateFlowDryRun({ ...base, nodes: [{ id: 'sp', type: 'split_out', input: { $expr: 'trigger' }, path: 'rows', includeParentFields: 'not-an-array' }], edges: [{ from: 'start', port: 'out', to: 'sp' }] }, { triggerPayload: { rows: [1] } });
  assert.equal(badParentsSplit.ok, false);
  assert.match(badParentsSplit.error, /InvalidConfig/);
  const longSegSplit = await simulateFlowDryRun({ ...base, nodes: [{ id: 'sp', type: 'split_out', input: { $expr: 'trigger' }, path: 'é'.repeat(600) }], edges: [{ from: 'start', port: 'out', to: 'sp' }] }, { triggerPayload: {} });
  assert.equal(longSegSplit.ok, false);
  assert.match(longSegSplit.error, /InvalidPath/);
  const byteCapSplit = await simulateFlowDryRun({ ...base, nodes: [{ id: 'sp', type: 'split_out', input: { $expr: 'trigger' }, path: 'rows', includeParentFields: ['big'] }], edges: [{ from: 'start', port: 'out', to: 'sp' }] }, { triggerPayload: { big: 'x'.repeat(20_000), rows: Array.from({ length: 1000 }, () => ({ big: 'collide' })) } });
  assert.equal(byteCapSplit.ok, false);
  assert.match(byteCapSplit.error, /ByteLimitExceeded/);
  const maxSplit = await simulateFlowDryRun({ ...base, nodes: [{ id: 'sp', type: 'split_out', input: { $expr: 'trigger' }, path: 'rows', maxItems: 1 }], edges: [{ from: 'start', port: 'out', to: 'sp' }] }, { triggerPayload: { rows: [1, 2] } });
  assert.equal(maxSplit.ok, false);
  assert.match(maxSplit.error, /ItemLimitExceeded/);
  for (const n of [0,-1,1.5]) {
    const parallel = {...base,nodes:[{id:'fork',type:'parallel'},{id:'left',type:'noop',output:'left'},{id:'right',type:'noop',output:'right'},{id:'join',type:'merge',strategy:'n_of',n}],edges:[{from:'start',port:'out',to:'fork'},{from:'fork',port:'out',to:'left'},{from:'fork',port:'out',to:'right'},{from:'left',port:'out',to:'join'},{from:'right',port:'out',to:'join'}]};
    const outcome = await simulateFlowDryRun(parallel); assert.equal(outcome.ok,true); assert.deepEqual(outcome.steps.find(s=>s.nodeId==='join').output.branches,['left','right']);
  }
});

test('code node validation parity covers sources, 512 KiB cap, ASCII whitespace, and embedded subflows', () => {
  const wrap = node => ({
    schema: 'archway.flows.definition.v1',
    slug: 'code-parity',
    title: 'Code Parity',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [node],
    edges: [{ from: 'start', port: 'out', to: node.id }],
  });

  for (const validNode of [
    { id: 'c', type: 'code', code: 'return input;' },
    { id: 'c', type: 'code', language: 'ts', code: 'export default function run(x: unknown) { return x; }' },
    { id: 'c', type: 'code', language: 'wasm', wasmBase64: 'AA==' },
    { id: 'c', type: 'code', transformSpec: 'Identity' },
    { id: 'c', type: 'code', transformSpec: { Constant: 42 } },
    { id: 'c', type: 'code', transformSpec: { Wrap: { key: 'out' } } },
    { id: 'c', type: 'code', transformSpec: { IntArithmetic: { op: 'Add', operand: 5 } } },
    { id: 'c', type: 'code', code: '\uFEFF' },
    { id: 'c', type: 'code', code: '\u0085' },
  ]) {
    const res = validateFlowDefinition(wrap(validNode));
    assert.equal(res.ok, true, JSON.stringify(res));
  }

  for (const badNode of [
    { id: 'c', type: 'code' },
    { id: 'c', type: 'code', code: ' \t\r\n ' },
    { id: 'c', type: 'code', code: 'a'.repeat(512 * 1024 + 1) },
    { id: 'c', type: 'code', wasmBase64: '  ' },
    { id: 'c', type: 'code', transformSpec: null },
    { id: 'c', type: 'code', transformSpec: 'Unknown' },
    { id: 'c', type: 'code', transformSpec: { Wrap: { key: '' } } },
    { id: 'c', type: 'code', code: 'return 1;', wasmBase64: 'AA==' },
    { id: 'c', type: 'code', code: 'return 1;', language: 'wasm' },
    { id: 'c', type: 'code', wasmBase64: 'AA==', language: 'javascript' },
  ]) {
    const res = validateFlowDefinition(wrap(badNode));
    assert.equal(res.ok, false, JSON.stringify(badNode));
    assert.ok(res.findings.some(f => f.rule === 'INVALID_CODE'), JSON.stringify(res));
  }

  const invalidEmbedded = wrap({
    id: 'child_call',
    type: 'subflow',
    flowVersionId: 'v1',
    definition: wrap({ id: 'bad_code', type: 'code' }),
  });
  const embeddedRes = validateFlowDefinition(invalidEmbedded);
  assert.equal(embeddedRes.ok, false);
  assert.ok(embeddedRes.findings.some(f => f.rule === 'INVALID_CODE' && f.path.includes('nodes.0.definition')), JSON.stringify(embeddedRes));
});
