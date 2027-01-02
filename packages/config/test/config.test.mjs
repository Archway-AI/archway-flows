import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canonicalizeJson, canonicalDigest, scanRawSecrets, evaluateExpression, evaluateKernelExpr, evaluateKernelExprUncached, parseKernelExpr, parseKernelExprUncached, getKernelExprCacheStats, clearKernelExprCache, MAX_EXPR_CACHE_ENTRIES, diffFlowDefinitions, diffFlowDocuments, isFlowsConfigEnvelope, hasResolvedDynamicIdentity, evaluateFilter, validateFilterAst, validateFlowDefinition, validateWave4Contracts, isLlmNodeConfig, buildFlowsConfigEnvelope, validateFlowsConfig, planApply, simulateFlowDryRun, TENANT_ORG_ID_RE, SYSTEM_CALLBACK_REGISTRY_ORG_ID, isValidTenantOrgId, assertValidTenantOrgId, parseIngressConfig } from '../dist/index.js';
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

test('trim trailing dots in one pass', () => {
  assert.deepEqual(scanRawSecrets({ note: 'Bearer abc...' }), []);
  assert.deepEqual(scanRawSecrets({ note: 'Basic authentication.' }), []);
  assert.deepEqual(scanRawSecrets({ note: 'Bearer Authentication...' }), []);
  assert.deepEqual(scanRawSecrets({ note: `Bearer ${'a'.repeat(23)}.` }), []);
  assert.deepEqual(scanRawSecrets({ note: `Bearer ${'A'.repeat(23)}...` }), []);
  assert.deepEqual(scanRawSecrets({ note: `Basic ${'.'.repeat(16)}` }), []);
  assert.ok(scanRawSecrets({ note: `Bearer ${'a'.repeat(24)}.` }).length > 0);
  assert.ok(scanRawSecrets({ note: `Bearer ${'A'.repeat(24)}...` }).length > 0);
  assert.ok(scanRawSecrets({ note: 'Bearer tok12345...' }).length > 0);
  const start = performance.now();
  assert.ok(scanRawSecrets({ note: `Bearer ${'.'.repeat(100_000)}x` }).length > 0);
  assert.ok(scanRawSecrets({ note: `Basic ${'.'.repeat(100_000)}x` }).length > 0);
  assert.ok(performance.now() - start < 1000);
});

test('read tokens in one pass', () => {
  assert.ok(scanRawSecrets({ note: 'received eyJabcdef.ghijkl.mnopqr in header' }).length > 0);
  assert.ok(scanRawSecrets({ note: 'prefix-eyJabcdef.ghijkl.mnopqr' }).length > 0);
  assert.deepEqual(scanRawSecrets({ note: 'eyJabcde.ghijkl.mnopqr' }), []);
  assert.deepEqual(scanRawSecrets({ note: 'eyJabcdef.ghijk.mnopqr' }), []);
  assert.deepEqual(scanRawSecrets({ note: 'eyJabcdef.ghijkl.mnopq' }), []);
  assert.deepEqual(scanRawSecrets({ note: 'fooeyJabcdef.ghijkl.mnopqr' }), []);
  const start = performance.now();
  assert.deepEqual(scanRawSecrets({ note: 'eyJ-'.repeat(25_000) }), []);
  assert.ok(performance.now() - start < 1000);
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
      { id: 'approve', type: 'approval', ledgerAction: 'org.action.review', target: 'item:1' },
      { id: 'write', type: 'connect_tool', tool: 'change', schemaHash: `sha256:${'b'.repeat(64)}`, sideEffects: 'non_idempotent', idempotencyKey: 'key', args: {} },
      { id: 'respond', type: 'respond_to_webhook', status: 201, headers: { 'x-result': 'yes' }, body: { $expr: 'concat("id:", trigger.id)' } },
    ], edges: [ { from: 'start', port: 'out', to: 'read' }, { from: 'read', port: 'out', to: 'choose' }, { from: 'choose', port: 'true', to: 'approve' }, { from: 'approve', port: 'approved', to: 'write' }, { from: 'write', port: 'out', to: 'respond' } ] };
  const called = [];
  const result = await simulateFlowDryRun(flow, { triggerPayload: { id: 7, name: 'ALICE' }, onReadOnlyTool: async node => { called.push(node.id); return { value: 3 }; }, onApprovalDryRun: async () => ({ decision: 'approved' }) });
  assert.equal(result.ok, true); assert.equal(result.executedExternalWrites, 0); assert.deepEqual(called, ['read']);
  assert.equal(result.steps.find(step => step.nodeId === 'write').skippedWrite, true);
  assert.deepEqual(result.webhookResponse, { status: 201, headers: { 'x-result': 'yes' }, body: 'id:7' });
  assert.deepEqual(result.steps.find(step => step.nodeId === 'respond').output, { status: 201, headers: { 'x-result': 'yes' }, body: 'id:7', responded: true });
  const multiRespond = {
    schema: 'archway.flows.definition.v1',
    slug: 'multi-respond',
    title: 'Multi respond',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'webhook' },
    nodes: [
      { id: 'first', type: 'respond_to_webhook', status: 202, body: { ok: true } },
      { id: 'check', type: 'branch', condition: { $expr: 'steps.first.output.responded' } },
      { id: 'second', type: 'respond_to_webhook', status: 200, body: { ok: false } },
      { id: 'after', type: 'branch', condition: { $expr: 'steps.second.output.responded' } },
      { id: 'sent_second', type: 'noop' },
      { id: 'already_sent', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'first' },
      { from: 'first', port: 'out', to: 'check' },
      { from: 'check', port: 'true', to: 'second' },
      { from: 'check', port: 'false', to: 'sent_second' },
      { from: 'second', port: 'out', to: 'after' },
      { from: 'after', port: 'true', to: 'sent_second' },
      { from: 'after', port: 'false', to: 'already_sent' },
    ],
  };
  const multiResult = await simulateFlowDryRun(multiRespond, { strictKernelExpr: true });
  assert.equal(multiResult.ok, true, multiResult.error);
  assert.deepEqual(multiResult.webhookResponse, { status: 202, headers: {}, body: { ok: true } });
  assert.equal(multiResult.steps.find(s => s.nodeId === 'first').output.responded, true);
  assert.equal(multiResult.steps.find(s => s.nodeId === 'second').output.responded, false);
  assert.ok(multiResult.steps.some(s => s.nodeId === 'already_sent'));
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
  for (const [headerName, headerValue] of [
    ['Location', 'https://evil.example'],
    ['Refresh', '0; url=https://evil.example'],
    ['Set-Cookie', 'sid=1'],
    ['Proxy-Authenticate', 'Basic'],
    ['Access-Control-Allow-Origin', '*'],
    ['X-Forwarded-For', '1.2.3.4'],
    ['x-tab', 'a\tb'],
    ['x-c1', 'a\u0085b'],
  ]) {
    const blockedReply = {
      ...base,
      nodes: [{ id: 'reply', type: 'respond_to_webhook', status: 200, headers: { [headerName]: { $expr: 'trigger.v' } }, body: { ok: true } }],
      edges: [{ from: 'start', port: 'out', to: 'reply' }],
    };
    const strictOutcome = await simulateFlowDryRun(blockedReply, { strictKernelExpr: true, triggerPayload: { v: headerValue } });
    assert.equal(strictOutcome.ok, false, headerName);
    assert.equal(strictOutcome.error, 'INVALID_WEBHOOK_RESPONSE', headerName);
  }
  const scopedWebhookLoop = {
    ...base,
    trigger: { id: 'start', type: 'webhook' },
    nodes: [
      {
        id: 'each',
        type: 'for_each',
        batchSize: 2,
        items: { $expr: 'trigger.items' },
        body: [
          { id: 'inner_reply', type: 'respond_to_webhook', status: 202, body: { item: { $expr: 'loop.item' } } },
        ],
      },
      { id: 'parent_reply', type: 'respond_to_webhook', status: 200, body: { parent: true } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'each' },
      { from: 'each', port: 'after_loop', to: 'parent_reply' },
    ],
  };
  const scopedLoopOut = await simulateFlowDryRun(scopedWebhookLoop, {
    strictKernelExpr: true,
    triggerPayload: { items: ['a', 'b', 'c'] },
  });
  assert.equal(scopedLoopOut.ok, true);
  const innerReplies = scopedLoopOut.steps.filter(s => s.nodeId === 'inner_reply');
  assert.equal(innerReplies.length, 3);
  assert.equal(innerReplies[0].output.responded, true);
  assert.equal(innerReplies[1].output.responded, false);
  assert.equal(innerReplies[2].output.responded, true);
  const parentReply = scopedLoopOut.steps.find(s => s.nodeId === 'parent_reply');
  assert.equal(parentReply.output.responded, true);
  assert.deepEqual(scopedLoopOut.webhookResponse, { status: 200, headers: {}, body: { parent: true } });

  const hugeLoopFlow = {
    ...base,
    nodes: [
      {
        id: 'each',
        type: 'for_each',
        items: { $expr: 'trigger.items' },
        body: [
          { id: 'chunk', type: 'transform', output: { text: 'a'.repeat(500) } },
        ],
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'each' }],
  };
  const budgetAbort = await simulateFlowDryRun(hugeLoopFlow, {
    strictKernelExpr: true,
    triggerPayload: { items: Array.from({ length: 400 }, (_, i) => i) },
    maxStepOutputBytes: 4096,
    maxTotalOutputBytes: 100_000,
  });
  assert.equal(budgetAbort.ok, false);
  assert.equal(budgetAbort.error, 'SIMULATION_STEP_OUTPUT_TOO_LARGE:each');
  assert.ok(budgetAbort.steps.length < 20);

  const totalBudgetAbort = await simulateFlowDryRun(hugeLoopFlow, {
    strictKernelExpr: true,
    triggerPayload: { items: Array.from({ length: 400 }, (_, i) => i) },
    maxStepOutputBytes: 100_000,
    maxTotalOutputBytes: 4096,
  });
  assert.equal(totalBudgetAbort.ok, false);
  assert.ok(totalBudgetAbort.error.startsWith('SIMULATION_TOTAL_OUTPUT_TOO_LARGE:'));
  assert.ok(totalBudgetAbort.steps.length < 20);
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

test('simulator and kernel-expr preserve 64-bit integer precision and loop.index validation', async () => {
  const { simulateFlowDryRun, evaluateKernelExpr, validateFlowDefinition } = await import('../dist/index.js');
  const wrap = (node) => ({
    schema: 'archway.flows.definition.v1',
    slug: 'bigint-parity',
    title: 'Bigint Parity',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [node],
    edges: [{ from: 'start', port: 'out', to: node.id }],
  });
  const bigIntFlow = wrap({
    id: 'big',
    type: 'transform',
    output: {
      a: { $expr: 'concat("id-", 9007199254740993)' },
      b: { $expr: 'concat(coalesce(null, coalesce(null, 9007199254740993)))' },
      c: { $expr: 'concat(int("9007199254740993"))' },
      d: { $expr: 'str(int(1e16))' },
      e: { $expr: 'str(int(9007199254740992.0))' },
    },
  });
  const bigSim = await simulateFlowDryRun(bigIntFlow);
  assert.equal(bigSim.ok, true, JSON.stringify(bigSim));
  assert.deepEqual(bigSim.steps[0].output, {
    a: evaluateKernelExpr('concat("id-", 9007199254740993)', {}),
    b: evaluateKernelExpr('concat(coalesce(null, coalesce(null, 9007199254740993)))', {}),
    c: evaluateKernelExpr('concat(int("9007199254740993"))', {}),
    d: evaluateKernelExpr('str(int(1e16))', {}),
    e: evaluateKernelExpr('str(int(9007199254740992.0))', {}),
  });
  assert.equal(bigSim.steps[0].output.a, 'id-9007199254740993');
  assert.equal(bigSim.steps[0].output.b, '9007199254740993');
  assert.equal(bigSim.steps[0].output.c, '9007199254740993');
  assert.equal(bigSim.steps[0].output.d, '10000000000000000');
  assert.equal(bigSim.steps[0].output.e, '9007199254740992');

  const underflowSim = await simulateFlowDryRun(wrap({
    id: 'underflow',
    type: 'transform',
    output: { x: { $expr: 'str(int(-9223372036854775809))' } },
  }));
  assert.equal(underflowSim.ok, false);
  const rawUnderflowSim = await simulateFlowDryRun(wrap({
    id: 'raw_underflow',
    type: 'transform',
    output: { x: { $expr: 'str(-9223372036854775809)' } },
  }));
  assert.equal(rawUnderflowSim.ok, false);
  const rawU64Sim = await simulateFlowDryRun(wrap({
    id: 'raw_u64',
    type: 'transform',
    output: { a: { $expr: 'str(9223372036854775808)' }, b: { $expr: 'str(18446744073709551615)' } },
  }));
  assert.equal(rawU64Sim.ok, true, JSON.stringify(rawU64Sim));
  assert.deepEqual(rawU64Sim.steps[0].output, {
    a: evaluateKernelExpr('str(9223372036854775808)', {}),
    b: evaluateKernelExpr('str(18446744073709551615)', {}),
  });
  const rawU64OverflowSim = await simulateFlowDryRun(wrap({
    id: 'raw_u64_over',
    type: 'transform',
    output: { x: { $expr: 'str(18446744073709551616)' } },
  }));
  assert.equal(rawU64OverflowSim.ok, false);
  const badLenSim = await simulateFlowDryRun(wrap({
    id: 'bad_len',
    type: 'transform',
    output: { x: { $expr: 'len(trigger.missing)' } },
  }));
  assert.equal(badLenSim.ok, false);
  const badLowerSim = await simulateFlowDryRun(wrap({
    id: 'bad_lower',
    type: 'transform',
    output: { x: { $expr: 'lower(123)' } },
  }));
  assert.equal(badLowerSim.ok, false);
  for (const badExpr of [
    'len("abc", 2)',
    'lower("HELLO", 2)',
    'upper("hi", 2)',
    'coalesce("ok", 18446744073709551616)',
    'coalesce("ok", -9223372036854775809)',
    'coalesce("ok", len("a", 2))',
    'coalesce("ok", lower("a", 2))',
    'coalesce("ok", upper("a", 2))',
    'coalesce("ok", str("a", 2))',
    'coalesce("ok", int(1, 2))',
    'coalesce("ok", concat())',
    'coalesce("ok", coalesce())',
    'coalesce("ok", vars)',
    'coalesce("ok", unknownFn("hi"))',
    'coalesce("ok", 01)',
    'coalesce("ok", 1e999)',
    `steps.${'a'.repeat(64)}.output`,
  ]) {
    const sim = await simulateFlowDryRun(wrap({
      id: 'bad_parity',
      type: 'transform',
      output: { x: { $expr: badExpr } },
    }));
    assert.equal(sim.ok, false, `Expected simulator to reject ${badExpr}`);
    assert.throws(() => evaluateKernelExpr(badExpr, {}), `Expected kernel-expr to reject ${badExpr}`);
  }
  const strictLengthReject = await simulateFlowDryRun(wrap({
    id: 'bad_strict_length',
    type: 'transform',
    output: { x: { $expr: 'coalesce("ok", length("hi"))' } },
  }), { strictKernelExpr: true });
  assert.equal(strictLengthReject.ok, false);
  assert.throws(() => evaluateKernelExpr('coalesce("ok", length("hi"))', {}));

  const chainedBranchFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'chained-branch',
    title: 'Chained branch',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'alpha', type: 'branch', condition: { op: 'exists', path: 'trigger', value: true } },
      { id: 'beta', type: 'branch', condition: { $expr: 'steps.alpha.output.result' } },
      { id: 'done', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'alpha' },
      { from: 'alpha', port: 'true', to: 'beta' },
      { from: 'beta', port: 'true', to: 'done' },
    ],
  };
  const chainedBranchSim = await simulateFlowDryRun(chainedBranchFlow, { triggerPayload: { ok: true } });
  assert.equal(chainedBranchSim.ok, true, JSON.stringify(chainedBranchSim));
  assert.deepEqual(chainedBranchSim.steps[0]?.output, { result: true });
  assert.deepEqual(chainedBranchSim.steps.map(s => s.nodeId), ['alpha', 'beta', 'done']);

  const nonBoolSwitchSim = await simulateFlowDryRun({
    schema: 'archway.flows.definition.v1',
    slug: 'non-bool-switch',
    title: 'Non-bool switch',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'sw', type: 'switch', cases: [{ port: 'a', condition: { $expr: '"false"' } }] }],
    edges: [{ from: 'start', port: 'out', to: 'sw' }],
  });
  assert.equal(nonBoolSwitchSim.ok, false);
  assert.equal(nonBoolSwitchSim.steps[0]?.error, 'EXPECTED_BOOLEAN');

  const implicitLoopEntryFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'implicit-loop-entry',
    title: 'Implicit loop entry',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{
      id: 'each',
      type: 'for_each',
      items: { $expr: 'trigger.items' },
      body: {
        nodes: [
          { id: 'step_one', type: 'transform', output: { seen: { $expr: 'loop.item' } } },
          { id: 'step_two', type: 'transform', output: { next: { $expr: 'steps.step_one.output.seen' } } },
        ],
      },
    }],
    edges: [{ from: 'start', port: 'out', to: 'each' }],
  };
  assert.equal(validateFlowDefinition(implicitLoopEntryFlow).ok, true);
  const implicitLoopSim = await simulateFlowDryRun(implicitLoopEntryFlow, { triggerPayload: { items: ['a', 'b'] } });
  assert.equal(implicitLoopSim.ok, true, JSON.stringify(implicitLoopSim));
  assert.deepEqual(
    implicitLoopSim.steps.filter(s => s.nodeId === 'step_two').map(s => s.output),
    [{ next: 'a' }, { next: 'b' }],
  );

  const loopClearStateFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'loop-clear-steps',
    title: 'Loop clear steps',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{
      id: 'each',
      type: 'for_each',
      items: { $expr: 'trigger.items' },
      body: {
        entry: 'gate',
        nodes: [
          { id: 'gate', type: 'branch', condition: { op: 'eq', path: 'loop.item.flag', value: true } },
          { id: 'set_val', type: 'transform', output: { seen: { $expr: 'loop.item.id' } } },
          { id: 'read_val', type: 'transform', output: { val: { $expr: 'coalesce(steps.set_val.output.seen, "none")' } } },
        ],
        edges: [
          { from: 'gate', port: 'true', to: 'set_val' },
          { from: 'set_val', port: 'out', to: 'read_val' },
          { from: 'gate', port: 'false', to: 'read_val' },
        ],
      },
    }],
    edges: [{ from: 'start', port: 'out', to: 'each' }],
  };
  const loopClearSim = await simulateFlowDryRun(loopClearStateFlow, {
    triggerPayload: { items: [{ id: 'first', flag: true }, { id: 'second', flag: false }] },
    strictKernelExpr: true,
  });
  assert.equal(loopClearSim.ok, true, JSON.stringify(loopClearSim));
  assert.deepEqual(
    loopClearSim.steps.filter(s => s.nodeId === 'read_val').map(s => s.output),
    [{ val: 'first' }, { val: 'none' }],
  );

  assert.throws(() => evaluateKernelExpr('str(trigger)', { trigger: { id: 9007199254740992 } }));

  const strictDedupeHyphen = await simulateFlowDryRun(wrap({
    id: 'dd',
    type: 'dedupe',
    items: { $expr: 'trigger.items' },
    keyExpr: 'loop.item.order-id',
  }), {
    triggerPayload: { items: [{ 'order-id': 'a' }, { 'order-id': 'a' }, { 'order-id': 'b' }] },
    strictKernelExpr: true,
  });
  assert.equal(strictDedupeHyphen.ok, true, JSON.stringify(strictDedupeHyphen));
  assert.equal(strictDedupeHyphen.steps[0]?.output?.length, 2);

  const strictDedupeExprObj = await simulateFlowDryRun(wrap({
    id: 'dd2',
    type: 'dedupe',
    items: { $expr: 'trigger.items' },
    keyExpr: { $expr: 'loop.item.order-id' },
  }), {
    triggerPayload: { items: [{ 'order-id': 'x' }, { 'order-id': 'x' }, { 'order-id': 'y' }] },
    strictKernelExpr: true,
  });
  assert.equal(strictDedupeExprObj.ok, true, JSON.stringify(strictDedupeExprObj));
  assert.equal(strictDedupeExprObj.steps[0]?.output?.length, 2);

  const strictDedupeLowerKey = await simulateFlowDryRun(wrap({
    id: 'dd_lower',
    type: 'dedupe',
    items: { $expr: 'trigger.items' },
    key: 'lower(loop.item.id)',
  }), {
    triggerPayload: { items: [{ id: 'A' }, { id: 'a' }, { id: 'B' }] },
    strictKernelExpr: true,
  });
  assert.equal(strictDedupeLowerKey.ok, true, JSON.stringify(strictDedupeLowerKey));
  assert.equal(strictDedupeLowerKey.steps[0]?.output?.length, 2);

  const badDedupeByLoopExpr = validateFlowDefinition(wrap({
    id: 'dd3',
    type: 'dedupe',
    items: { $expr: 'trigger.items' },
    by: { $expr: 'loop.item.id' },
  }));
  assert.equal(badDedupeByLoopExpr.ok, false);

  const joinByKeyFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'join-key-parity',
    title: 'Join key parity',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'fork', type: 'parallel', branches: ['left', 'right'] },
      { id: 'l', type: 'transform', output: [{ id: 'k1', a: 1 }] },
      { id: 'r', type: 'transform', output: [{ id: 'k1', b: 2 }] },
      { id: 'join', type: 'merge', mode: 'join_by_key', joinKey: { $expr: 'concat(trigger.id, "-", str(loop.index))' } },
      { id: 'after', type: 'transform', output: { items: { $expr: 'steps.join.output.items' } } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fork' },
      { from: 'fork', port: 'left', to: 'l' },
      { from: 'fork', port: 'right', to: 'r' },
      { from: 'l', port: 'out', to: 'join' },
      { from: 'r', port: 'out', to: 'join' },
      { from: 'join', port: 'out', to: 'after' },
    ],
  };
  const joinSim = await simulateFlowDryRun(joinByKeyFlow, { strictKernelExpr: true });
  assert.equal(joinSim.ok, true, JSON.stringify(joinSim));
  assert.deepEqual(joinSim.steps.find(s => s.nodeId === 'after')?.output, { items: [{ id: 'k1', a: 1, b: 2 }] });
  assert.equal(joinSim.steps.find(s => s.nodeId === 'join')?.output?.mode, 'join_by_key');
  assert.deepEqual(joinSim.steps.find(s => s.nodeId === 'join')?.output?.byKey, { 's:k1-0': { id: 'k1', a: 1, b: 2 } });

  const ghostDedupeKey = validateFlowDefinition(wrap({
    id: 'dd_ghost',
    type: 'dedupe',
    items: { $expr: 'trigger.items' },
    keyExpr: 'steps.ghost.output.id',
  }));
  assert.equal(ghostDedupeKey.ok, false);

  const emptyBadDedupeKey = await simulateFlowDryRun(wrap({
    id: 'dd_empty_bad',
    type: 'dedupe',
    items: { $expr: 'trigger.items' },
    key: 'length(loop.item.id)',
  }), { triggerPayload: { items: [] }, strictKernelExpr: true });
  assert.equal(emptyBadDedupeKey.ok, false);

  const unsafeIntDedupeKey = await simulateFlowDryRun(wrap({
    id: 'dd_unsafe_int',
    type: 'dedupe',
    items: { $expr: 'trigger.items' },
    key: 'int(loop.item.id)',
  }), {
    triggerPayload: { items: [{ id: '9007199254740992' }, { id: '9007199254740993' }] },
    strictKernelExpr: true,
  });
  assert.equal(unsafeIntDedupeKey.ok, false);

  const implicitUnreachedMerge = {
    schema: 'archway.flows.definition.v1',
    slug: 'implicit-branch-merge',
    title: 'Implicit branch merge',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'fork', type: 'parallel' },
      { id: 'left_branch', type: 'transform', output: [{ id: 'a', src: 'left' }] },
      { id: 'right_gate', type: 'branch', condition: { op: 'eq', path: 'trigger.takeRight', value: true } },
      { id: 'right_branch', type: 'transform', output: [{ id: 'b', src: 'right' }] },
      { id: 'right_skip', type: 'transform', output: [{ id: 'skip', src: 'skipped' }] },
      { id: 'join', type: 'merge', mode: 'join_by_key', joinKey: 'id' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fork' },
      { from: 'fork', port: 'out', to: 'left_branch' },
      { from: 'fork', port: 'out', to: 'right_gate' },
      { from: 'left_branch', port: 'out', to: 'join' },
      { from: 'right_gate', port: 'true', to: 'right_branch' },
      { from: 'right_gate', port: 'false', to: 'right_skip' },
      { from: 'right_branch', port: 'out', to: 'join' },
    ],
  };
  const implicitMergeSim = await simulateFlowDryRun(implicitUnreachedMerge, {
    triggerPayload: { takeRight: false },
    strictKernelExpr: true,
  });
  assert.equal(implicitMergeSim.ok, true, JSON.stringify(implicitMergeSim));
  const mergeOut = implicitMergeSim.steps.find(s => s.nodeId === 'join')?.output;
  assert.deepEqual(Object.keys(mergeOut.branches), ['left_branch']);
  assert.deepEqual(mergeOut.items, [{ id: 'a', src: 'left' }]);

  const nonDominatingRefFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'non-dom-ref',
    title: 'Non dom ref',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'br', type: 'branch', condition: { op: 'eq', path: 'trigger.ok', value: true } },
      { id: 'only_true', type: 'transform', output: { id: '1' } },
      { id: 'dd', type: 'dedupe', items: { $expr: 'trigger.items' }, keyExpr: 'steps.only_true.output.id' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'br' },
      { from: 'br', port: 'true', to: 'only_true' },
      { from: 'only_true', port: 'out', to: 'dd' },
      { from: 'br', port: 'false', to: 'dd' },
    ],
  };
  assert.equal(validateFlowDefinition(nonDominatingRefFlow).ok, false);

  const validKeyExprBadKey = await simulateFlowDryRun(wrap({
    id: 'dd_both',
    type: 'dedupe',
    items: { $expr: 'trigger.items' },
    keyExpr: 'loop.item.id',
    key: 'length(loop.item.id)',
  }), { triggerPayload: { items: [] }, strictKernelExpr: true });
  assert.equal(validKeyExprBadKey.ok, false);

  const hyphenDedupeField = validateFlowDefinition(wrap({
    id: 'dd_hyphen_field',
    type: 'dedupe',
    items: { $expr: 'trigger.items' },
    field: 'order-id',
  }));
  assert.equal(hyphenDedupeField.ok, false);

  const unsafeBoundaryInt = await simulateFlowDryRun(wrap({
    id: 'bad_int_out',
    type: 'transform',
    output: { id: { $expr: 'int("9007199254740993")' } },
  }), { strictKernelExpr: true });
  assert.equal(unsafeBoundaryInt.ok, false);

  const deepPath = 'a.b.c.d.e.f.g.h.id';
  const mkDeep = (id) => ({ a: { b: { c: { d: { e: { f: { g: { h: { id } } } } } } } } });
  const deepDedupe = await simulateFlowDryRun(wrap({
    id: 'dd_deep',
    type: 'dedupe',
    items: { $expr: 'trigger.items' },
    field: deepPath,
  }), { triggerPayload: { items: [mkDeep('1'), mkDeep('2')] }, strictKernelExpr: true });
  assert.equal(deepDedupe.ok, true, JSON.stringify(deepDedupe));
  assert.equal(deepDedupe.steps[0]?.output?.length, 2);

  const makeMergeParityFlow = (mode, extra = {}) => ({
    schema: 'archway.flows.definition.v1',
    slug: `merge-${mode.replaceAll('_', '-')}`,
    title: `Merge ${mode}`,
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'fork', type: 'parallel' },
      { id: 'b1_gate', type: 'branch', condition: { op: 'eq', path: 'trigger.first', value: true } },
      { id: 'b1_hit', type: 'transform', output: { v: 1 } },
      { id: 'b1_skip', type: 'noop' },
      { id: 'b2_hit', type: 'transform', output: { v: 2 } },
      { id: 'join', type: 'merge', mode, ...extra },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fork' },
      { from: 'fork', port: 'branch_a', to: 'b1_gate' },
      { from: 'fork', port: 'branch_b', to: 'b2_hit' },
      { from: 'b1_gate', port: 'true', to: 'b1_hit' },
      { from: 'b1_gate', port: 'false', to: 'b1_skip' },
      { from: 'b1_hit', port: 'out', to: 'join' },
      { from: 'b2_hit', port: 'out', to: 'join' },
    ],
  });
  const firstCompletedSim = await simulateFlowDryRun(makeMergeParityFlow('first_completed'), {
    triggerPayload: { first: false },
    strictKernelExpr: true,
  });
  assert.equal(firstCompletedSim.ok, true, JSON.stringify(firstCompletedSim));
  assert.equal(firstCompletedSim.steps.find(s => s.nodeId === 'join')?.output?.winner, 'branch_b');

  const nOfFailSim = await simulateFlowDryRun(makeMergeParityFlow('n_of', { n: 2 }), {
    triggerPayload: { first: false },
    strictKernelExpr: true,
  });
  assert.equal(nOfFailSim.ok, false);
  assert.match(nOfFailSim.error ?? '', /MERGE_QUORUM_NOT_MET/);

  const waitAllSim = await simulateFlowDryRun(makeMergeParityFlow('wait_all_reachable'), {
    triggerPayload: { first: false },
    strictKernelExpr: true,
  });
  assert.equal(waitAllSim.ok, true, JSON.stringify(waitAllSim));
  assert.deepEqual(waitAllSim.steps.find(s => s.nodeId === 'join')?.output, {
    mode: 'wait_all_reachable',
    branches: { branch_b: { v: 2 } },
    skipped: ['branch_a'],
  });

  const strictDedupeBadPlus = await simulateFlowDryRun(wrap({
    id: 'dd_bad',
    type: 'dedupe',
    items: { $expr: 'trigger.items' },
    keyExpr: 'loop.item.id + 1',
  }), {
    triggerPayload: { items: [{ id: 1 }] },
    strictKernelExpr: true,
  });
  assert.equal(strictDedupeBadPlus.ok, false);
  assert.throws(() => evaluateKernelExpr('str(int(-9223372036854775809))', {}));
  assert.throws(() => evaluateKernelExpr('str(-9223372036854775809)', {}));
  assert.throws(() => evaluateKernelExpr('str(18446744073709551616)', {}));
  assert.throws(() => evaluateKernelExpr('len(trigger.missing)', { trigger: {} }));
  assert.throws(() => evaluateKernelExpr('lower(123)', {}));

  const nameOnlySwitch = {
    schema: 'archway.flows.definition.v1',
    slug: 'name-switch',
    title: 'Name Switch',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'sw', type: 'switch', cases: [{ name: 'gold', condition: { op: 'exists', path: 'trigger', value: true } }] },
      { id: 'done', type: 'noop', output: { routed: 'gold' } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'sw' },
      { from: 'sw', port: 'gold', to: 'done' },
    ],
  };
  assert.equal(validateFlowDefinition(nameOnlySwitch).ok, true);
  const nameSwitchSim = await simulateFlowDryRun(nameOnlySwitch, { triggerPayload: { tier: 'gold' } });
  assert.equal(nameSwitchSim.ok, true, JSON.stringify(nameSwitchSim));
  assert.deepEqual(nameSwitchSim.steps.map(s => s.nodeId), ['sw', 'done']);
  assert.deepEqual(nameSwitchSim.steps[0].output, { port: 'gold', matched: true });

  const loopIndexFlow = wrap({
    id: 'each',
    type: 'for_each',
    items: { $expr: 'trigger.items' },
    body: [{
      id: 'inner',
      type: 'connect_tool',
      tool: 't',
      schemaHash: `sha256:${'a'.repeat(64)}`,
      sideEffects: 'non_idempotent',
      idempotencyKey: { $expr: 'concat("row-", str(loop.index))' },
      args: { item: { $expr: 'loop.item' } },
    }],
  });
  assert.equal(validateFlowDefinition(loopIndexFlow).ok, true);

  const badLoopIndexProp = wrap({
    id: 'each',
    type: 'for_each',
    items: { $expr: 'trigger.items' },
    body: [{ id: 'inner', type: 'transform', output: { x: { $expr: 'loop.index.fake' } } }],
  });
  assert.equal(validateFlowDefinition(badLoopIndexProp).ok, false);

  const invalidSecondaryDedupeKey = wrap({
    id: 'dd_sec',
    type: 'dedupe',
    items: { $expr: 'trigger.items' },
    keyExpr: 'loop.item.id',
    key: 'length(loop.item.id)',
  });
  assert.equal(validateFlowDefinition(invalidSecondaryDedupeKey).ok, false);

  const mixedParallelPorts = {
    schema: 'archway.flows.definition.v1',
    slug: 'mixed-parallel',
    title: 'Mixed parallel',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'fork', type: 'parallel' },
      { id: 'a', type: 'noop' },
      { id: 'b', type: 'noop' },
      { id: 'join', type: 'merge', mode: 'wait_all_reachable' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fork' },
      { from: 'fork', port: 'branch_a', to: 'a' },
      { from: 'fork', port: 'out', to: 'b' },
      { from: 'a', port: 'out', to: 'join' },
      { from: 'b', port: 'out', to: 'join' },
    ],
  };
  assert.equal(validateFlowDefinition(mixedParallelPorts).ok, false);

  const bareStepRefNonDom = {
    schema: 'archway.flows.definition.v1',
    slug: 'bare-step-ref',
    title: 'Bare step ref',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'br', type: 'branch', condition: { op: 'eq', path: 'trigger.go', value: true } },
      { id: 'a', type: 'transform', output: { x: 1 } },
      { id: 'b', type: 'noop' },
      { id: 'after', type: 'transform', output: { ref: { $expr: 'steps.a' } } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'br' },
      { from: 'br', port: 'true', to: 'a' },
      { from: 'br', port: 'false', to: 'b' },
      { from: 'a', port: 'out', to: 'after' },
      { from: 'b', port: 'out', to: 'after' },
    ],
  };
  assert.equal(validateFlowDefinition(bareStepRefNonDom).ok, true);

  assert.throws(() => evaluateKernelExpr('int("9007199254740993")', {}));
  assert.equal(evaluateKernelExpr('str(int("9007199254740993"))', {}), '9007199254740993');

  const defaultDeepDedupe = await simulateFlowDryRun(wrap({
    id: 'dd_deep_default',
    type: 'dedupe',
    items: { $expr: 'trigger.items' },
    keyExpr: 'loop.item.a.b.c.d.e.f.g.h.id',
  }), {
    triggerPayload: {
      items: [
        { a: { b: { c: { d: { e: { f: { g: { h: { id: 'x' } } } } } } } } },
        { a: { b: { c: { d: { e: { f: { g: { h: { id: 'y' } } } } } } } } },
      ],
    },
  });
  assert.equal(defaultDeepDedupe.ok, true, JSON.stringify(defaultDeepDedupe));
  assert.equal(defaultDeepDedupe.steps[0]?.output?.length, 2);

  const firstCompletedIsolation = {
    schema: 'archway.flows.definition.v1',
    slug: 'first-completed-isolation',
    title: 'First completed isolation',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'fork', type: 'parallel' },
      { id: 'a_step', type: 'transform', output: { from: 'a' } },
      { id: 'b_step', type: 'transform', output: { from: 'b' } },
      { id: 'join', type: 'merge', mode: 'first_completed' },
      { id: 'after', type: 'transform', output: { leaked: { $expr: 'coalesce(steps.b_step.output.from, "clean")' } } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fork' },
      { from: 'fork', port: 'branch_a', to: 'a_step' },
      { from: 'fork', port: 'branch_b', to: 'b_step' },
      { from: 'a_step', port: 'out', to: 'join' },
      { from: 'b_step', port: 'out', to: 'join' },
      { from: 'join', port: 'out', to: 'after' },
    ],
  };
  const isoSim = await simulateFlowDryRun(firstCompletedIsolation, { strictKernelExpr: true });
  assert.equal(isoSim.ok, true, JSON.stringify(isoSim));
  assert.equal(isoSim.steps.find(s => s.nodeId === 'after')?.output?.leaked, 'clean');

  const firstCompletedWithFailedBranch = {
    schema: 'archway.flows.definition.v1',
    slug: 'first-completed-fail',
    title: 'First completed fail tolerance',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'fork', type: 'parallel' },
      { id: 'a_fail', type: 'aggregate', items: { $expr: 'trigger.bad' }, op: 'sum' },
      { id: 'b_ok', type: 'transform', output: { ok: true } },
      { id: 'join', type: 'merge', mode: 'first_completed' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fork' },
      { from: 'fork', port: 'branch_a', to: 'a_fail' },
      { from: 'fork', port: 'branch_b', to: 'b_ok' },
      { from: 'a_fail', port: 'out', to: 'join' },
      { from: 'b_ok', port: 'out', to: 'join' },
    ],
  };
  const failTolSim = await simulateFlowDryRun(firstCompletedWithFailedBranch, {
    triggerPayload: { bad: ['not-a-num'] },
    strictKernelExpr: true,
  });
  assert.equal(failTolSim.ok, true, JSON.stringify(failTolSim));
  assert.equal(failTolSim.steps.find(s => s.nodeId === 'join')?.output?.winner, 'branch_b');
  assert.equal(failTolSim.steps.find(s => s.nodeId === 'join')?.output?.errors?.branch_a, 'DATA_ERROR');

  const mergeRouteErrorFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'merge-route-error',
    title: 'Merge route error',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'fork', type: 'parallel' },
      { id: 'a_fail', type: 'aggregate', items: { $expr: 'trigger.bad' }, op: 'sum' },
      { id: 'b_ok', type: 'transform', output: { ok: true } },
      { id: 'join', type: 'merge', mode: 'n_of', n: 2, onError: { strategy: 'route' } },
      { id: 'fallback', type: 'transform', output: { errCode: { $expr: 'steps.join.error.code' }, bRan: { $expr: 'coalesce(steps.b_ok.output.ok, false)' } } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fork' },
      { from: 'fork', port: 'branch_a', to: 'a_fail' },
      { from: 'fork', port: 'branch_b', to: 'b_ok' },
      { from: 'a_fail', port: 'out', to: 'join' },
      { from: 'b_ok', port: 'out', to: 'join' },
      { from: 'join', port: 'error', to: 'fallback' },
    ],
  };
  const routeErrSim = await simulateFlowDryRun(mergeRouteErrorFlow, {
    triggerPayload: { bad: ['x'] },
    strictKernelExpr: true,
  });
  assert.equal(routeErrSim.ok, true, JSON.stringify(routeErrSim));
  assert.deepEqual(routeErrSim.steps.find(s => s.nodeId === 'fallback')?.output, {
    errCode: 'MERGE_QUORUM_NOT_MET',
    bRan: false,
  });

  const duplicatePortQuorum = {
    schema: 'archway.flows.definition.v1',
    slug: 'dup-port-quorum',
    title: 'Dup port quorum',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'fork', type: 'parallel', branches: ['branch_a', 'branch_b'] },
      { id: 'a1', type: 'transform', output: { n: 1 } },
      { id: 'a2', type: 'transform', output: { n: 2 } },
      { id: 'b_fail', type: 'aggregate', items: { $expr: 'trigger.bad' }, op: 'sum' },
      { id: 'join', type: 'merge', mode: 'n_of', n: 2 },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fork' },
      { from: 'fork', port: 'branch_a', to: 'a1' },
      { from: 'fork', port: 'branch_a', to: 'a2' },
      { from: 'fork', port: 'branch_b', to: 'b_fail' },
      { from: 'a1', port: 'out', to: 'join' },
      { from: 'a2', port: 'out', to: 'join' },
      { from: 'b_fail', port: 'out', to: 'join' },
    ],
  };
  const dupPortSim = await simulateFlowDryRun(duplicatePortQuorum, {
    triggerPayload: { bad: ['x'] },
    strictKernelExpr: true,
  });
  assert.equal(dupPortSim.ok, false);
  assert.match(dupPortSim.error ?? '', /MERGE_QUORUM_NOT_MET/);

  const missingJoinKeyFlow = makeMergeParityFlow('join_by_key');
  assert.equal(validateFlowDefinition(missingJoinKeyFlow).ok, false);

  const loopContractFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'loop-contract',
    title: 'Loop contract',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'each',
        type: 'for_each',
        items: { $expr: 'trigger.items' },
        body: [{ id: 'fmt', type: 'transform', output: { doubled: { $expr: 'concat("v:", str(loop.item.id))' } } }],
      },
      { id: 'after', type: 'transform', output: { count: { $expr: 'steps.each.output.count' }, results: { $expr: 'steps.each.output.results' } } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'each' },
      { from: 'each', port: 'after_loop', to: 'after' },
    ],
  };
  const loopSim = await simulateFlowDryRun(loopContractFlow, {
    triggerPayload: { items: [{ id: 1 }, { id: 2 }] },
    strictKernelExpr: true,
  });
  assert.equal(loopSim.ok, true, JSON.stringify(loopSim));
  assert.deepEqual(loopSim.steps.find(s => s.nodeId === 'each')?.output, {
    count: 2,
    batchCount: 1,
    results: [{ doubled: 'v:1' }, { doubled: 'v:2' }],
  });
  assert.deepEqual(loopSim.steps.find(s => s.nodeId === 'after')?.output, {
    count: 2,
    results: [{ doubled: 'v:1' }, { doubled: 'v:2' }],
  });

  const exprLimitSim = await simulateFlowDryRun(wrap({
    id: 'lim',
    type: 'limit',
    items: { $expr: 'trigger.items' },
    limit: { $expr: 'trigger.n' },
  }), {
    triggerPayload: { items: ['a', 'b', 'c'], n: 2 },
    strictKernelExpr: true,
  });
  assert.equal(exprLimitSim.ok, true, JSON.stringify(exprLimitSim));
  assert.deepEqual(exprLimitSim.steps[0]?.output, ['a', 'b']);

  const aggBadType = await simulateFlowDryRun(wrap({
    id: 'agg',
    type: 'aggregate',
    items: { $expr: 'trigger.items' },
    op: 'sum',
  }), {
    triggerPayload: { items: ['12', true] },
    strictKernelExpr: true,
  });
  assert.equal(aggBadType.ok, false);

  const aggOverflow = await simulateFlowDryRun(wrap({
    id: 'agg_ov',
    type: 'aggregate',
    items: { $expr: 'trigger.items' },
    op: 'sum',
  }), {
    triggerPayload: { items: [9007199254740991, 2] },
    strictKernelExpr: true,
  });
  assert.equal(aggOverflow.ok, false);

  const strictNoop = await simulateFlowDryRun(wrap({
    id: 'np',
    type: 'noop',
    output: { skipped: true },
  }), { strictKernelExpr: true });
  assert.equal(strictNoop.ok, true);
  assert.deepEqual(strictNoop.steps[0]?.output, {});

  const nestedCoalesceNonDom = {
    schema: 'archway.flows.definition.v1',
    slug: 'nested-coalesce-dom',
    title: 'Nested coalesce dom',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'br', type: 'branch', condition: { op: 'eq', path: 'trigger.go', value: true } },
      { id: 'a', type: 'transform', output: { x: 1 } },
      { id: 'b', type: 'noop' },
      { id: 'after', type: 'transform', output: { v: { $expr: 'coalesce(str(steps.a.output), "fallback")' } } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'br' },
      { from: 'br', port: 'true', to: 'a' },
      { from: 'br', port: 'false', to: 'b' },
      { from: 'a', port: 'out', to: 'after' },
      { from: 'b', port: 'out', to: 'after' },
    ],
  };
  assert.equal(validateFlowDefinition(nestedCoalesceNonDom).ok, false);

  const directEdgeMergeFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'direct-edge-merge',
    title: 'Direct edge merge',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'fork', type: 'parallel', branches: ['branch_a', 'branch_b'] },
      { id: 'a_step', type: 'transform', output: { ok: 1 } },
      { id: 'join', type: 'merge', mode: 'n_of', n: 2 },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fork' },
      { from: 'fork', port: 'branch_a', to: 'a_step' },
      { from: 'a_step', port: 'out', to: 'join' },
      { from: 'fork', port: 'branch_b', to: 'join' },
    ],
  };
  const directEdgeSim = await simulateFlowDryRun(directEdgeMergeFlow, { strictKernelExpr: true });
  assert.equal(directEdgeSim.ok, true, JSON.stringify(directEdgeSim));
  assert.deepEqual(directEdgeSim.steps.find(s => s.nodeId === 'join')?.output?.branches, {
    branch_a: { ok: 1 },
    branch_b: null,
  });

  const forkErrorNotCatchingMerge = {
    schema: 'archway.flows.definition.v1',
    slug: 'fork-err-no-double',
    title: 'Fork err no double',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'fork', type: 'parallel', branches: ['branch_a', 'branch_b'], onError: { strategy: 'route' } },
      { id: 'a_fail', type: 'aggregate', items: { $expr: 'trigger.bad' }, op: 'sum' },
      { id: 'b_ok', type: 'transform', output: { ok: true } },
      { id: 'join', type: 'merge', mode: 'n_of', n: 2 },
      { id: 'fork_recover', type: 'transform', output: { wrong: true } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fork' },
      { from: 'fork', port: 'branch_a', to: 'a_fail' },
      { from: 'fork', port: 'branch_b', to: 'b_ok' },
      { from: 'fork', port: 'error', to: 'fork_recover' },
      { from: 'a_fail', port: 'out', to: 'join' },
      { from: 'b_ok', port: 'out', to: 'join' },
    ],
  };
  assert.equal(validateFlowDefinition(forkErrorNotCatchingMerge).ok, true);
  const noDoubleSim = await simulateFlowDryRun(forkErrorNotCatchingMerge, {
    triggerPayload: { bad: ['x'] },
    strictKernelExpr: true,
  });
  assert.equal(noDoubleSim.ok, false);
  assert.equal(noDoubleSim.steps.some(s => s.nodeId === 'fork_recover'), false);

  const defaultHyphenDedupe = await simulateFlowDryRun(wrap({
    id: 'dd_hyphen',
    type: 'dedupe',
    items: { $expr: 'trigger.items' },
    keyExpr: 'loop.item.a.b.c.order-id',
  }), {
    triggerPayload: {
      items: [
        { a: { b: { c: { 'order-id': '1' } } } },
        { a: { b: { c: { 'order-id': '2' } } } },
      ],
    },
  });
  assert.equal(defaultHyphenDedupe.ok, true, JSON.stringify(defaultHyphenDedupe));
  assert.equal(defaultHyphenDedupe.steps[0]?.output?.length, 2);

  const nestedLoopFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'nested-loop-envelope',
    title: 'Nested loop envelope',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'outer',
        type: 'for_each',
        items: { $expr: 'trigger.groups' },
        body: [
          {
            id: 'inner',
            type: 'for_each',
            items: { $expr: 'loop.item' },
            body: [{ id: 'leaf', type: 'transform', output: { v: { $expr: 'loop.item' } } }],
          },
        ],
      },
      { id: 'after', type: 'transform', output: { res: { $expr: 'steps.outer.output' } } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'outer' },
      { from: 'outer', port: 'done', to: 'after' },
    ],
  };
  const nestedLoopSim = await simulateFlowDryRun(nestedLoopFlow, {
    triggerPayload: { groups: [[1, 2], [3]] },
    strictKernelExpr: true,
  });
  assert.equal(nestedLoopSim.ok, true, JSON.stringify(nestedLoopSim));
  assert.deepEqual(nestedLoopSim.steps.find(s => s.nodeId === 'after')?.output?.res, {
    count: 2,
    batchCount: 1,
    results: [
      { count: 2, batchCount: 1, results: [{ v: 1 }, { v: 2 }] },
      { count: 1, batchCount: 1, results: [{ v: 3 }] },
    ],
  });

  const badBatchLoop = await simulateFlowDryRun(wrap({
    id: 'bad_loop',
    type: 'for_each',
    items: { $expr: 'trigger.items' },
    batchSize: 0,
    body: [{ id: 'leaf', type: 'noop' }],
  }), { triggerPayload: { items: [1] }, strictKernelExpr: true });
  assert.equal(badBatchLoop.ok, false);

  const badNullLimit = await simulateFlowDryRun(wrap({
    id: 'bad_lim',
    type: 'limit',
    items: { $expr: 'trigger.items' },
    limit: null,
  }), { triggerPayload: { items: [1, 2] }, strictKernelExpr: true });
  assert.equal(badNullLimit.ok, false);

  const strictAvgOk = await simulateFlowDryRun(wrap({
    id: 'strict_avg',
    type: 'aggregate',
    items: { $expr: 'trigger.items' },
    op: 'avg',
  }), { triggerPayload: { items: [1, 2] }, strictKernelExpr: true });
  assert.equal(strictAvgOk.ok, true);
  assert.equal(strictAvgOk.steps[0]?.output, 1.5);

  const strictUnsupportedAgg = await simulateFlowDryRun(wrap({
    id: 'bad_agg',
    type: 'aggregate',
    items: { $expr: 'trigger.items' },
    op: 'median',
  }), { triggerPayload: { items: [1, 2] }, strictKernelExpr: true });
  assert.equal(strictUnsupportedAgg.ok, false);

  assert.throws(() => evaluateKernelExpr('-0', {}));
  assert.throws(() => evaluateKernelExpr('-0.0', {}));

  const transformSpecFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'transform-spec-parity',
    title: 'Transform spec parity',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'shape',
        type: 'transform',
        input: { a: 1, dropMe: 2, oldKey: 'v' },
        pick: ['a', 'oldKey'],
        fields: { hold: true, doubled: { $expr: 'trigger.x' } },
        rename: { oldKey: 'newKey' },
      },
      { id: 'check', type: 'branch', condition: { op: 'eq', path: 'steps.shape.output.hold', value: true } },
      { id: 'yes', type: 'noop' },
      { id: 'no', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'shape' },
      { from: 'shape', port: 'out', to: 'check' },
      { from: 'check', port: 'true', to: 'yes' },
      { from: 'check', port: 'false', to: 'no' },
    ],
  };
  const transformSim = await simulateFlowDryRun(transformSpecFlow, {
    triggerPayload: { x: 42 },
    strictKernelExpr: true,
  });
  assert.equal(transformSim.ok, true, JSON.stringify(transformSim));
  assert.deepEqual(transformSim.steps.find(s => s.nodeId === 'shape')?.output, {
    a: 1,
    hold: true,
    doubled: 42,
    newKey: 'v',
  });
  assert.equal(transformSim.steps.some(s => s.nodeId === 'yes'), true);

  const exprRecoveryFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'expr-recovery-code',
    title: 'Expr recovery code',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'bad', type: 'transform', output: { x: { $expr: 'int("not_a_number")' } }, onError: { strategy: 'route' } },
      { id: 'caught', type: 'transform', output: { code: { $expr: 'steps.bad.error.code' } } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'bad' },
      { from: 'bad', port: 'error', to: 'caught' },
    ],
  };
  const exprRecSim = await simulateFlowDryRun(exprRecoveryFlow, { triggerPayload: {}, strictKernelExpr: true });
  assert.equal(exprRecSim.ok, true, JSON.stringify(exprRecSim));
  assert.equal(exprRecSim.steps.find(s => s.nodeId === 'caught')?.output?.code, 'INVALID_EXPRESSION');

  const namedBranchParallel = {
    schema: 'archway.flows.definition.v1',
    slug: 'named-branch-parallel',
    title: 'Named branch parallel',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'fork', type: 'parallel', branches: [{ name: 'alpha' }, { port: 'beta' }] },
      { id: 'a', type: 'noop' },
      { id: 'b', type: 'noop' },
      { id: 'join', type: 'merge', mode: 'wait_all_reachable' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fork' },
      { from: 'fork', port: 'alpha', to: 'a' },
      { from: 'fork', port: 'beta', to: 'b' },
      { from: 'a', port: 'out', to: 'join' },
      { from: 'b', port: 'out', to: 'join' },
    ],
  };
  assert.equal(validateFlowDefinition(namedBranchParallel, { strict: true }).ok, true);

  const strategyOnlyMerge = {
    ...namedBranchParallel,
    nodes: [
      { id: 'fork', type: 'parallel', branches: ['alpha', 'beta'] },
      { id: 'a', type: 'noop' },
      { id: 'b', type: 'noop' },
      { id: 'join', type: 'merge', strategy: 'wait_all_reachable' },
    ],
  };
  assert.equal(validateFlowDefinition(strategyOnlyMerge, { strict: true }).ok, false);

  const countOnlyNofMerge = {
    ...namedBranchParallel,
    nodes: [
      { id: 'fork', type: 'parallel', branches: ['alpha', 'beta'] },
      { id: 'a', type: 'noop' },
      { id: 'b', type: 'noop' },
      { id: 'join', type: 'merge', mode: 'n_of', count: 1 },
    ],
  };
  assert.equal(validateFlowDefinition(countOnlyNofMerge, { strict: true }).ok, false);

  const emptyBodyLoop = {
    schema: 'archway.flows.definition.v1',
    slug: 'empty-body-loop',
    title: 'Empty body loop',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'loop', type: 'for_each', items: { $expr: 'trigger.items' } }],
    edges: [{ from: 'start', port: 'out', to: 'loop' }],
  };
  const emptyBodySim = await simulateFlowDryRun(emptyBodyLoop, { triggerPayload: { items: [1] }, strictKernelExpr: true });
  assert.equal(emptyBodySim.ok, false);
  assert.equal(emptyBodySim.error, 'INVALID_FOREACH');

  const bareLimitSim = await simulateFlowDryRun(wrap({
    id: 'lim',
    type: 'limit',
    items: 'trigger.items',
    limit: 1,
  }), { triggerPayload: { items: [1, 2] }, strictKernelExpr: true });
  assert.equal(bareLimitSim.ok, false);
  assert.equal(bareLimitSim.error, 'DATA_ERROR');

  const inputOverItemsLimit = await simulateFlowDryRun(wrap({
    id: 'lim',
    type: 'limit',
    items: [1],
    input: [2],
    limit: 1,
  }), { strictKernelExpr: true });
  assert.equal(inputOverItemsLimit.ok, true);
  assert.deepEqual(inputOverItemsLimit.steps.find(s => s.nodeId === 'lim')?.output, [2]);

  const mixedGroupBy = await simulateFlowDryRun(wrap({
    id: 'agg',
    type: 'aggregate',
    input: [{ k: 1 }, { k: '1' }],
    op: 'group_by',
    field: 'k',
  }), { strictKernelExpr: true });
  assert.equal(mixedGroupBy.ok, false);
  assert.equal(mixedGroupBy.error, 'DUPLICATE_KEY');

  const emptyFieldsArrayTransform = {
    schema: 'archway.flows.definition.v1',
    slug: 'empty-fields-array-transform',
    title: 'Empty fields array transform',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 't', type: 'transform', output: [1, 2], fields: {}, onError: { strategy: 'route' } },
      { id: 'ok_next', type: 'noop' },
      { id: 'err_next', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 't' },
      { from: 't', port: 'out', to: 'ok_next' },
      { from: 't', port: 'error', to: 'err_next' },
    ],
  };
  const emptyFieldsSim = await simulateFlowDryRun(emptyFieldsArrayTransform, { strictKernelExpr: true });
  assert.equal(emptyFieldsSim.ok, true, JSON.stringify(emptyFieldsSim));
  assert.deepEqual(emptyFieldsSim.steps.find(s => s.nodeId === 't')?.output, [1, 2]);
  assert.equal(emptyFieldsSim.steps.some(s => s.nodeId === 'ok_next'), true);
  assert.equal(emptyFieldsSim.steps.some(s => s.nodeId === 'err_next'), false);

  const fieldsExprErrorFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'fields-expr-error-code',
    title: 'Fields expr error code',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 't', type: 'transform', input: { a: 1 }, fields: { bad: { $expr: 'int("oops")' } }, onError: { strategy: 'route' } },
      { id: 'caught', type: 'transform', output: { code: { $expr: 'steps.t.error.code' } } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 't' },
      { from: 't', port: 'error', to: 'caught' },
    ],
  };
  const fieldsErrSim = await simulateFlowDryRun(fieldsExprErrorFlow, { strictKernelExpr: true });
  assert.equal(fieldsErrSim.ok, true, JSON.stringify(fieldsErrSim));
  assert.equal(fieldsErrSim.steps.find(s => s.nodeId === 'caught')?.output?.code, 'DATA_ERROR');
});

test('validator validates poll, form, and chat triggers with strict parity', () => {
  const hash = `sha256:${'a'.repeat(64)}`;
  const wrapTrigger = (trigger) => ({
    schema: 'archway.flows.definition.v1',
    slug: 'trigger-parity-check',
    title: 'Trigger Parity Check',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger,
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  });

  assert.equal(validateFlowDefinition(wrapTrigger({
    id: 'start',
    type: 'poll',
    intervalSec: 120,
    source: {
      kind: 'connect_tool',
      tool: 'stripe_list_disputes',
      schemaHash: hash,
      cursorParam: 'starting_after',
      sideEffects: 'none',
    },
    itemsPath: 'disputes',
    cursorPath: 'next_cursor',
    dedupeKeyPath: 'dispute_id',
    maxItemsPerPoll: 50,
  }), { strict: true }).ok, true);

  assert.equal(validateFlowDefinition(wrapTrigger({
    id: 'start',
    type: 'poll',
    cron: '*/5 * * * *',
    source: {
      kind: 'http_request',
      method: 'GET',
      url: 'https://api.example.com/events',
      headers: { Authorization: { $secretRef: 'vault:example/token' } },
      cursorQueryParam: 'since',
    },
    itemsPath: '$',
    dedupeKeyPath: 'id',
  }), { strict: true }).ok, true);

  for (const badCron of ['     ', '* * * * * *', '*/0 * * * *', '60 * * * *']) {
    const res = validateFlowDefinition(wrapTrigger({
      id: 'start',
      type: 'poll',
      cron: badCron,
      source: { kind: 'http_request', url: 'https://api.example.com' },
      itemsPath: '$',
      dedupeKeyPath: 'id',
    }), { strict: true });
    assert.equal(res.ok, false, JSON.stringify(badCron));
    assert.ok(res.findings.some(f => f.path === '$.trigger.cron'), JSON.stringify(res.findings));
  }

  for (const badPoll of [
    { id: 'start', type: 'poll', cron: '*/5 * * * *', intervalSec: 60, source: { kind: 'http_request', url: 'https://api.example.com' }, itemsPath: '$', dedupeKeyPath: 'id' },
    { id: 'start', type: 'poll', intervalSec: 10, source: { kind: 'http_request', url: 'https://api.example.com' }, itemsPath: '$', dedupeKeyPath: 'id' },
    { id: 'start', type: 'poll', intervalSec: 60, source: { kind: 'http_request', method: 'POST', url: 'https://api.example.com' }, itemsPath: '$', dedupeKeyPath: 'id' },
    { id: 'start', type: 'poll', intervalSec: 60, source: { kind: 'http_request', url: `https://api.example.com/${'é'.repeat(1100)}` }, itemsPath: '$', dedupeKeyPath: 'id' },
    { id: 'start', type: 'poll', intervalSec: 60, source: { kind: 'http_request', url: 'https://api.example.com', headers: { Host: 'evil.example' } }, itemsPath: '$', dedupeKeyPath: 'id' },
    { id: 'start', type: 'poll', intervalSec: 60, source: { kind: 'http_request', url: 'https://api.example.com', headers: { 'X-Forwarded-For': '127.0.0.1' } }, itemsPath: '$', dedupeKeyPath: 'id' },
    { id: 'start', type: 'poll', intervalSec: 60, source: { kind: 'connect_tool', tool: 'stripe_list_disputes', schemaHash: hash, sideEffects: 'non_idempotent' }, itemsPath: 'disputes', dedupeKeyPath: 'id' },
    { id: 'start', type: 'poll', intervalSec: 60, source: { kind: 'connect_tool', tool: 'stripe_list_disputes', schemaHash: 'bad' }, itemsPath: 'disputes', dedupeKeyPath: 'id' },
    { id: 'start', type: 'poll', intervalSec: 60, source: { kind: 'connect_tool', tool: 'stripe_list_disputes', schemaHash: hash, sideEffects: 'none' }, itemsPath: 'disputes', cursorPath: 'next_cursor', dedupeKeyPath: 'id' },
    { id: 'start', type: 'poll', intervalSec: 60, source: { kind: 'http_request', url: 'https://api.example.com' }, itemsPath: 'items', cursorPath: 'next_cursor', dedupeKeyPath: 'id' },
    { id: 'start', type: 'poll', intervalSec: 60, source: { kind: 'http_request', url: 'https://api.example.com' }, itemsPath: '__proto__', dedupeKeyPath: 'id' },
  ]) {
    const res = validateFlowDefinition(wrapTrigger(badPoll), { strict: true });
    assert.equal(res.ok, false, JSON.stringify(badPoll));
    assert.ok(res.findings.some(f => f.rule === 'INVALID_POLL_TRIGGER'), JSON.stringify(res.findings));
  }

  // Descriptor-aware toolSchemas parity (M3 + H11): catches wrong pin, static minimum, missing readOnly, unknown tool
  const stripeSchemas = new Map([[
    'stripe_list_disputes',
    {
      name: 'stripe_list_disputes',
      schemaHash: hash,
      inputSchema: {
        type: 'object',
        properties: { limit: { type: 'integer', minimum: 1, maximum: 100 } },
        additionalProperties: false,
      },
      readOnly: true,
    },
  ]]);
  const badMinPoll = validateFlowDefinition(wrapTrigger({
    id: 'start',
    type: 'poll',
    intervalSec: 60,
    source: { kind: 'connect_tool', tool: 'stripe_list_disputes', schemaHash: hash, args: { limit: 0 }, sideEffects: 'none' },
    itemsPath: 'disputes',
    dedupeKeyPath: 'id',
  }), { strict: true, toolSchemas: stripeSchemas });
  assert.equal(badMinPoll.ok, false);
  assert.ok(badMinPoll.findings.some(f => f.rule === 'INVALID_ARGUMENTS'));

  const badHashPoll = validateFlowDefinition(wrapTrigger({
    id: 'start',
    type: 'poll',
    intervalSec: 60,
    source: { kind: 'connect_tool', tool: 'stripe_list_disputes', schemaHash: `sha256:${'b'.repeat(64)}`, sideEffects: 'none' },
    itemsPath: 'disputes',
    dedupeKeyPath: 'id',
  }), { strict: true, toolSchemas: stripeSchemas });
  assert.equal(badHashPoll.ok, false);
  assert.ok(badHashPoll.findings.some(f => f.rule === 'SCHEMA_HASH_MISMATCH'));

  // H11: mutating, unannotated (readOnly omitted), and unknown tools rejected for poll source
  const mutatingSchemas = new Map([
    [
      'stripe_create_refund',
      {
        name: 'stripe_create_refund',
        schemaHash: hash,
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        readOnly: false,
      },
    ],
    [
      'unannotated_tool',
      {
        name: 'unannotated_tool',
        schemaHash: hash,
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      },
    ],
  ]);
  const mutatingPoll = validateFlowDefinition(wrapTrigger({
    id: 'start',
    type: 'poll',
    intervalSec: 60,
    source: { kind: 'connect_tool', tool: 'stripe_create_refund', schemaHash: hash, sideEffects: 'none' },
    itemsPath: 'items',
    dedupeKeyPath: 'id',
  }), { strict: true, toolSchemas: mutatingSchemas });
  assert.equal(mutatingPoll.ok, false);
  assert.ok(mutatingPoll.findings.some(f => f.rule === 'INVALID_POLL_TRIGGER'));

  const unannotatedPoll = validateFlowDefinition(wrapTrigger({
    id: 'start',
    type: 'poll',
    intervalSec: 60,
    source: { kind: 'connect_tool', tool: 'unannotated_tool', schemaHash: hash, sideEffects: 'none' },
    itemsPath: 'items',
    dedupeKeyPath: 'id',
  }), { strict: true, toolSchemas: mutatingSchemas });
  assert.equal(unannotatedPoll.ok, false);
  assert.ok(unannotatedPoll.findings.some(f => f.rule === 'INVALID_POLL_TRIGGER'));

  const unknownToolPoll = validateFlowDefinition(wrapTrigger({
    id: 'start',
    type: 'poll',
    intervalSec: 60,
    source: { kind: 'connect_tool', tool: 'unknown_custom_tool', schemaHash: hash, sideEffects: 'none' },
    itemsPath: 'items',
    dedupeKeyPath: 'id',
  }), { strict: true, toolSchemas: stripeSchemas });
  assert.equal(unknownToolPoll.ok, false);
  assert.ok(unknownToolPoll.findings.some(f => f.rule === 'UNKNOWN_TOOL'));

  // Static poll args enforce minLength/maxLength and reject $expr / $secretRef templates
  const slackSchemas = new Map([[
    'slack_list_channel_messages',
    {
      name: 'slack_list_channel_messages',
      schemaHash: hash,
      inputSchema: {
        type: 'object',
        properties: { channel: { type: 'string', minLength: 1, maxLength: 64 } },
        required: ['channel'],
        additionalProperties: false,
      },
      readOnly: true,
    },
  ]]);
  for (const badArgs of [
    { channel: '' },
    { channel: 'c'.repeat(65) },
    { channel: { $expr: 'vars.channel' } },
    { channel: { $secretRef: 'vault:slack/channel' } },
  ]) {
    const res = validateFlowDefinition(wrapTrigger({
      id: 'start',
      type: 'poll',
      intervalSec: 60,
      source: { kind: 'connect_tool', tool: 'slack_list_channel_messages', schemaHash: hash, args: badArgs, sideEffects: 'none' },
      itemsPath: 'messages',
      dedupeKeyPath: 'ts',
    }), { strict: true, toolSchemas: slackSchemas });
    assert.equal(res.ok, false, JSON.stringify(badArgs));
    assert.ok(res.findings.some(f => f.rule === 'INVALID_ARGUMENTS'), JSON.stringify(res.findings));
  }
  const exprWithoutSchemas = validateFlowDefinition(wrapTrigger({
    id: 'start',
    type: 'poll',
    intervalSec: 60,
    source: { kind: 'connect_tool', tool: 'slack_list_channel_messages', schemaHash: hash, args: { channel: { $expr: 'vars.channel' } }, sideEffects: 'none' },
    itemsPath: 'messages',
    dedupeKeyPath: 'ts',
  }), { strict: true });
  assert.equal(exprWithoutSchemas.ok, false);
  assert.ok(exprWithoutSchemas.findings.some(f => f.rule === 'INVALID_ARGUMENTS'));

  // cursorParam colliding with static args, single-record outputSchema, and duplicate-case HTTP headers rejected
  const collidingCursorRes = validateFlowDefinition(wrapTrigger({
    id: 'start',
    type: 'poll',
    intervalSec: 60,
    source: { kind: 'connect_tool', tool: 'slack_list_channel_messages', schemaHash: hash, args: { channel: '#ops' }, cursorParam: 'channel', sideEffects: 'none' },
    itemsPath: 'messages',
    cursorPath: 'next_cursor',
    dedupeKeyPath: 'ts',
  }), { strict: true, toolSchemas: slackSchemas });
  assert.equal(collidingCursorRes.ok, false);
  assert.ok(collidingCursorRes.findings.some(f => f.rule === 'INVALID_POLL_TRIGGER' && f.path === '$.trigger.source.cursorParam'));

  const singleObjSchemas = new Map([[
    'shopify_get_order',
    {
      name: 'shopify_get_order',
      schemaHash: hash,
      inputSchema: { type: 'object', properties: { order_id: { type: 'string', minLength: 1 } }, required: ['order_id'], additionalProperties: false },
      outputSchema: { type: 'object', properties: { order_id: { type: 'string' } }, additionalProperties: false },
      readOnly: true,
    },
  ]]);
  const singleObjRes = validateFlowDefinition(wrapTrigger({
    id: 'start',
    type: 'poll',
    intervalSec: 60,
    source: { kind: 'connect_tool', tool: 'shopify_get_order', schemaHash: hash, args: { order_id: 'ord_1' }, sideEffects: 'none' },
    itemsPath: 'orders',
    dedupeKeyPath: 'order_id',
  }), { strict: true, toolSchemas: singleObjSchemas });
  assert.equal(singleObjRes.ok, false);
  assert.ok(singleObjRes.findings.some(f => f.rule === 'INVALID_POLL_TRIGGER' && f.path === '$.trigger.itemsPath'));

  for (const badHeaders of [
    { 'X-Account': 'a', 'x-account': 'b' },
    { __PROTO__: 'a' },
    { CONSTRUCTOR: 'a' },
  ]) {
    const dupHeaderRes = validateFlowDefinition(wrapTrigger({
      id: 'start',
      type: 'poll',
      intervalSec: 60,
      source: { kind: 'http_request', method: 'GET', url: 'https://api.example.com/events', headers: badHeaders },
      itemsPath: '$',
      dedupeKeyPath: 'id',
    }), { strict: true });
    assert.equal(dupHeaderRes.ok, false, JSON.stringify(badHeaders));
    assert.ok(dupHeaderRes.findings.some(f => f.rule === 'INVALID_POLL_TRIGGER' && f.path === '$.trigger.source.headers'));
  }

  // Prefixed $secretRef HTTP poll header parity (standalone + config envelope); unsupported prefix rejected
  const prefixedHttpPollFlow = wrapTrigger({
    id: 'start',
    type: 'poll',
    intervalSec: 60,
    source: {
      kind: 'http_request',
      method: 'GET',
      url: 'https://api.example.com/events',
      headers: { Authorization: { $secretRef: 'vault:poller/token', prefix: 'Bearer ' } },
    },
    itemsPath: '$',
    dedupeKeyPath: 'id',
  });
  assert.equal(validateFlowDefinition(prefixedHttpPollFlow, { strict: true }).ok, true);
  assert.equal(validateFlowsConfig(buildFlowsConfigEnvelope({ flows: [prefixedHttpPollFlow] })).ok, true);
  const badPrefixHttpPollFlow = wrapTrigger({
    id: 'start',
    type: 'poll',
    intervalSec: 60,
    source: {
      kind: 'http_request',
      method: 'GET',
      url: 'https://api.example.com/events',
      headers: { Authorization: { $secretRef: 'vault:poller/token', prefix: 'Custom ' } },
    },
    itemsPath: '$',
    dedupeKeyPath: 'id',
  });
  assert.equal(validateFlowDefinition(badPrefixHttpPollFlow, { strict: true }).ok, false);
  // Parity with Rust secrets::inspect: reject double-dot secretRef and literal X-Session-Cookie header
  assert.equal(
    validateFlowDefinition(wrapTrigger({
      id: 'start',
      type: 'poll',
      intervalSec: 60,
      source: {
        kind: 'http_request',
        method: 'GET',
        url: 'https://api.example.com/events',
        headers: { Authorization: { $secretRef: 'vault:foo..bar', prefix: 'Bearer ' } },
      },
      itemsPath: '$',
      dedupeKeyPath: 'id',
    }), { strict: true }).ok,
    false,
  );
  assert.equal(
    validateFlowDefinition(wrapTrigger({
      id: 'start',
      type: 'poll',
      intervalSec: 60,
      source: {
        kind: 'http_request',
        method: 'GET',
        url: 'https://api.example.com/events',
        headers: { 'X-Session-Cookie': 'sid=12345' },
      },
      itemsPath: '$',
      dedupeKeyPath: 'id',
    }), { strict: true }).ok,
    false,
  );
  assert.ok(scanRawSecrets({ headers: { 'X-Custom-Header': 'Bearer abcdef12' } }).length > 0);
  assert.equal(scanRawSecrets({ note: 'Basic authentication.' }).length, 0);
  // Secret scanner must never invoke accessor getters on type/kind
  let getterCalls = 0;
  const accessorNode = {};
  Object.defineProperty(accessorNode, 'type', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return 'http_request';
    },
  });
  const accessorFindings = scanRawSecrets({ nodes: [accessorNode] });
  assert.equal(getterCalls, 0);
  assert.ok(accessorFindings.some(f => f.message === 'Accessors are forbidden'));

  // Schema-valued additionalProperties, contradictory const+enum cursor, and empty scalar outputs rejected
  const weirdToolSchemas = new Map([[
    'weird_poll_tool',
    {
      name: 'weird_poll_tool',
      schemaHash: hash,
      inputSchema: {
        type: 'object',
        properties: {
          bad_enum_cursor: { enum: [1, 2] },
          contradictory_cursor: { const: 'a', enum: ['b'] },
        },
        additionalProperties: { type: 'integer' },
      },
      outputSchema: {
        type: 'object',
        properties: {
          str_enum: { enum: ['a', 'b'] },
          empty_const_cursor: { const: '' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                flag: { enum: [true, false] },
                empty_enum: { enum: [''] },
              },
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
      readOnly: true,
    },
  ]]);
  for (const [badCursor, badItems, badDedupe, badCursorOut, expectedPath] of [
    ['extra_int_cursor', 'items', 'id', undefined, '$.trigger.source.cursorParam'],
    ['bad_enum_cursor', 'items', 'id', undefined, '$.trigger.source.cursorParam'],
    ['contradictory_cursor', 'items', 'id', undefined, '$.trigger.source.cursorParam'],
    [undefined, 'str_enum', 'id', undefined, '$.trigger.itemsPath'],
    [undefined, 'items', 'flag', undefined, '$.trigger.dedupeKeyPath'],
    [undefined, 'items', 'empty_enum', undefined, '$.trigger.dedupeKeyPath'],
    [undefined, 'items', 'id', 'empty_const_cursor', '$.trigger.cursorPath'],
  ]) {
    const res = validateFlowDefinition(wrapTrigger({
      id: 'start',
      type: 'poll',
      intervalSec: 60,
      source: {
        kind: 'connect_tool',
        tool: 'weird_poll_tool',
        schemaHash: hash,
        ...(badCursor ? { cursorParam: badCursor } : {}),
        sideEffects: 'none',
      },
      itemsPath: badItems,
      ...(badCursorOut ? { cursorPath: badCursorOut } : {}),
      dedupeKeyPath: badDedupe,
    }), { strict: true, toolSchemas: weirdToolSchemas });
    assert.equal(res.ok, false, expectedPath);
    assert.ok(res.findings.some(f => f.rule === 'INVALID_POLL_TRIGGER' && f.path === expectedPath), JSON.stringify(res.findings));
  }

  const contradictoryAddlSchemas = new Map([[
    'contradictory_addl_tool',
    {
      name: 'contradictory_addl_tool',
      schemaHash: hash,
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: { const: 'a', enum: ['b'] },
      },
      outputSchema: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false },
          },
        },
        additionalProperties: false,
      },
      readOnly: true,
    },
  ]]);
  const contradictoryAddlRes = validateFlowDefinition(wrapTrigger({
    id: 'start',
    type: 'poll',
    intervalSec: 60,
    source: {
      kind: 'connect_tool',
      tool: 'contradictory_addl_tool',
      schemaHash: hash,
      cursorParam: 'extra_cursor',
      sideEffects: 'none',
    },
    itemsPath: 'items',
    dedupeKeyPath: 'id',
  }), { strict: true, toolSchemas: contradictoryAddlSchemas });
  assert.equal(contradictoryAddlRes.ok, false);
  assert.ok(contradictoryAddlRes.findings.some(f => f.rule === 'INVALID_POLL_TRIGGER' && f.path === '$.trigger.source.cursorParam'));

  // M3: explicit params: null is preserved (not coerced to {}) and fails object inputSchema
  const nullParamsQuery = validateFlowDefinition({
    schema: 'archway.flows.definition.v1',
    slug: 'null-params-check',
    title: 'Null Params Check',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'q', type: 'query', tool: 'stripe_list_disputes', schemaHash: hash, params: null }],
    edges: [{ from: 'start', port: 'out', to: 'q' }],
  }, { strict: true, toolSchemas: stripeSchemas });
  assert.equal(nullParamsQuery.ok, false);
  assert.ok(nullParamsQuery.findings.some(f => f.rule === 'INVALID_ARGUMENTS'));

  assert.equal(validateFlowDefinition(wrapTrigger({
    id: 'start',
    type: 'form',
    authMode: 'public_signed',
    title: 'Intake',
    submitLabel: 'Submit',
    fields: [
      { name: 'email', label: 'Email', type: 'email', required: true },
      { name: 'priority', label: 'Priority', type: 'select', options: ['low', 'urgent'] },
    ],
    inputSchema: {
      type: 'object',
      properties: {
        email: { type: 'string', minLength: 3 },
        priority: { type: 'string', enum: ['low', 'urgent'] },
      },
      required: ['email'],
      additionalProperties: false,
    },
  }), { strict: true }).ok, true);

  for (const badForm of [
    { id: 'start', type: 'form' },
    { id: 'start', type: 'form', authMode: 'anonymous', fields: [{ name: 'a', label: 'A', type: 'string' }] },
    { id: 'start', type: 'form', fields: [] },
    { id: 'start', type: 'form', fields: [{ name: 'a', label: 'A', type: 'string' }, { name: 'a', label: 'B', type: 'string' }] },
    { id: 'start', type: 'form', fields: [{ name: 'tier', label: 'Tier', type: 'select', options: [] }] },
    { id: 'start', type: 'form', inputSchema: { type: 'array' } },
    { id: 'start', type: 'form', inputSchema: { type: 'object' } },
    { id: 'start', type: 'form', inputSchema: { type: 'object', properties: { email: { type: 'string', format: 'email' } } } },
    { id: 'start', type: 'form', inputSchema: { type: 'object', $ref: '#/defs/x', properties: { a: { type: 'string' } } } },
    { id: 'start', type: 'form', inputSchema: { type: 'object', properties: { a: { type: 'string', enum: 'not-array' } } } },
    { id: 'start', type: 'form', inputSchema: { type: 'object', properties: { a: { type: 'string', enum: [] } } } },
    { id: 'start', type: 'form', inputSchema: { type: 'object', properties: { a: { type: 'integer', enum: ['wrong'] } } } },
    { id: 'start', type: 'form', inputSchema: { type: 'object', properties: { a: { type: 'integer', minimum: 5, const: 4 } } } },
    { id: 'start', type: 'form', inputSchema: { type: 'object', properties: { a: { type: 'integer', minimum: 5, enum: [4] } } } },
    { id: 'start', type: 'form', inputSchema: { type: 'object', properties: { a: { type: 'string', minLength: 5, const: 'ab' } } } },
    { id: 'start', type: 'form', inputSchema: { type: 'object', properties: { a: { type: 'string', enum: ['x'], const: 'y' } }, required: ['a'] } },
    { id: 'start', type: 'form', inputSchema: { type: 'object', properties: { a: { type: 'integer', minimum: 5, maximum: 2 } } } },
    { id: 'start', type: 'form', inputSchema: { type: 'object', properties: { a: { type: 'string' } }, required: ['missing'], additionalProperties: false } },
    { id: 'start', type: 'form', inputSchema: { type: 'object', properties: { a: { type: 'string', pattern: '^(a+)+$' } } } },
  ]) {
    const res = validateFlowDefinition(wrapTrigger(badForm), { strict: true });
    assert.equal(res.ok, false, JSON.stringify(badForm));
    assert.ok(res.findings.some(f => f.rule === 'INVALID_FORM_TRIGGER'), JSON.stringify(res.findings));
  }
  assert.equal(
    validateFlowDefinition(
      wrapTrigger({ id: 'start', type: 'form', inputSchema: { type: 'object', properties: { a: { type: 'string', enum: ['x', 'y'], const: 'y' } }, required: ['a'] } }),
      { strict: true },
    ).ok,
    true,
  );
  assert.equal(
    validateFlowDefinition(
      wrapTrigger({ id: 'start', type: 'form', inputSchema: JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}') }),
      { strict: true },
    ).ok,
    false,
  );

  assert.equal(validateFlowDefinition(wrapTrigger({
    id: 'start',
    type: 'chat',
    authMode: 'authenticated',
    sessionKeyPath: 'metadata.session_id',
    welcomeMessage: 'Hello',
    maxMessageBytes: 4096,
  }), { strict: true }).ok, true);

  for (const badChat of [
    { id: 'start', type: 'chat', authMode: 'open' },
    { id: 'start', type: 'chat', sessionKeyPath: 'constructor.polluted' },
    { id: 'start', type: 'chat', maxMessageBytes: 32 },
    { id: 'start', type: 'chat', maxMessageBytes: 100_000 },
  ]) {
    const res = validateFlowDefinition(wrapTrigger(badChat), { strict: true });
    assert.equal(res.ok, false, JSON.stringify(badChat));
    assert.ok(res.findings.some(f => f.rule === 'INVALID_CHAT_TRIGGER'), JSON.stringify(res.findings));
  }

  // Config-as-code rejects explicit schedules targeting poll flows (including partial-update retention in both directions) and invalid 5-field cron
  const pollFlowDef = wrapTrigger({
    id: 'start',
    type: 'poll',
    intervalSec: 120,
    source: { kind: 'http_request', url: 'https://api.example.com/events' },
    itemsPath: '$',
    dedupeKeyPath: 'id',
  });
  const pollConflictEnv = buildFlowsConfigEnvelope({
    flows: [pollFlowDef],
    schedules: [{ slug: 'manual-dup', flowSlug: pollFlowDef.slug, cron: '*/5 * * * *', timezone: 'UTC' }],
  });
  const pollConflictPlan = planApply({ flows: [] }, pollConflictEnv);
  assert.equal(pollConflictPlan.ok, false);
  assert.ok(pollConflictPlan.findings.some(f => f.rule === 'CONFIG_POLL_SCHEDULE_CONFLICT'));

  // Partial-update direction 1: adding a schedule targeting an existing retained poll flow
  const partialAddSchedEnv = buildFlowsConfigEnvelope({
    flows: [],
    schedules: [{ slug: 'retained-poll-sched', flowSlug: pollFlowDef.slug, cron: '*/5 * * * *', timezone: 'UTC' }],
  });
  const partialAddSchedPlan = planApply({ flows: [pollFlowDef] }, partialAddSchedEnv, { prune: false });
  assert.equal(partialAddSchedPlan.ok, false);
  assert.ok(partialAddSchedPlan.findings.some(f => f.rule === 'CONFIG_POLL_SCHEDULE_CONFLICT'));

  // Partial-update direction 2: updating an existing scheduled flow to poll while its schedule is retained
  const manualFlowDef = wrapTrigger({ id: 'start', type: 'manual' });
  const partialSwitchPollEnv = buildFlowsConfigEnvelope({ flows: [pollFlowDef] });
  const partialSwitchPollPlan = planApply(
    { flows: [manualFlowDef], schedules: [{ slug: 'existing-sched', flowSlug: manualFlowDef.slug, cron: '*/5 * * * *', timezone: 'UTC' }] },
    partialSwitchPollEnv,
    { prune: false },
  );
  assert.equal(partialSwitchPollPlan.ok, false);
  assert.ok(partialSwitchPollPlan.findings.some(f => f.rule === 'CONFIG_POLL_SCHEDULE_CONFLICT'));

  const badCronEnv = buildFlowsConfigEnvelope({
    flows: [manualFlowDef],
    schedules: [{ slug: 'bad-cron', flowSlug: manualFlowDef.slug, cron: '* * * * * *', timezone: 'UTC' }],
  });
  const badCronPlan = planApply({ flows: [] }, badCronEnv);
  assert.equal(badCronPlan.ok, false);
  assert.ok(badCronPlan.findings.some(f => f.rule === 'CONFIG_INVALID_CRON'));
});

test('simulator enforces incremental output byte budgets during transform expansion before materializing oversized objects', async () => {
  const repeatedOutput = {};
  for (let i = 0; i < 100; i++) {
    repeatedOutput[`k${String(i).padStart(3, '0')}`] = { $expr: 'trigger.big' };
  }
  const bigTransformFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'incremental-output-budget',
    title: 'Incremental output budget',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'explode', type: 'transform', output: repeatedOutput }],
    edges: [{ from: 'start', port: 'out', to: 'explode' }],
  };
  const sim = await simulateFlowDryRun(bigTransformFlow, {
    triggerPayload: { big: 'x'.repeat(30_000) },
    strictKernelExpr: true,
    maxStepOutputBytes: 65_536,
    maxTotalOutputBytes: 1_048_576,
  });
  assert.equal(sim.ok, false);
  assert.equal(sim.error, 'SIMULATION_STEP_OUTPUT_TOO_LARGE:explode');
  assert.equal(sim.steps.length, 0);

  const fieldsFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'incremental-fields-budget',
    title: 'Incremental fields budget',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'explode_fields', type: 'transform', input: { seed: 1 }, fields: repeatedOutput }],
    edges: [{ from: 'start', port: 'out', to: 'explode_fields' }],
  };
  const fieldsSim = await simulateFlowDryRun(fieldsFlow, {
    triggerPayload: { big: 'y'.repeat(30_000) },
    strictKernelExpr: true,
    maxStepOutputBytes: 65_536,
    maxTotalOutputBytes: 1_048_576,
  });
  assert.equal(fieldsSim.ok, false);
  assert.equal(fieldsSim.error, 'SIMULATION_STEP_OUTPUT_TOO_LARGE:explode_fields');
});

test('simulator enforces connect_tool strict idempotencyKey and warrantRef preflight rules', async () => {
  const pin = `sha256:${'c'.repeat(64)}`;
  const numericKeyFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'connect-numeric-key',
    title: 'Connect numeric key',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'post',
        type: 'connect_tool',
        tool: 'slack_post',
        schemaHash: pin,
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: 'trigger.numId' },
        args: { text: 'hi' },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'post' }],
  };
  const numSim = await simulateFlowDryRun(numericKeyFlow, {
    triggerPayload: { numId: 42 },
    strictKernelExpr: true,
  });
  assert.equal(numSim.ok, false);
  assert.equal(numSim.error, 'MISSING_IDEMPOTENCY_KEY');
  assert.equal(numSim.steps[0]?.status, 'failed');
  assert.equal(numSim.steps[0]?.error, 'MISSING_IDEMPOTENCY_KEY');

  const emptySim = await simulateFlowDryRun(numericKeyFlow, {
    triggerPayload: { numId: '   ' },
    strictKernelExpr: true,
  });
  assert.equal(emptySim.ok, false);
  assert.equal(emptySim.error, 'MISSING_IDEMPOTENCY_KEY');

  const badWarrantFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'connect-bad-warrant',
    title: 'Connect bad warrant',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'post',
        type: 'connect_tool',
        tool: 'slack_post',
        schemaHash: pin,
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: "concat('k-', trigger.id)" },
        warrantRef: { $expr: 'trigger.missingWarrant' },
        args: { text: 'hi' },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'post' }],
  };
  const warrantSim = await simulateFlowDryRun(badWarrantFlow, {
    triggerPayload: { id: '1' },
    strictKernelExpr: true,
  });
  assert.equal(warrantSim.ok, false);
  assert.equal(warrantSim.error, 'WARRANT_INVALID');
});

test('non-default transforms bound intermediate allocations while allowing shrinking transforms and exact first-key replacement', async () => {
  const repeatedInput = {};
  for (let i = 0; i < 100; i++) {
    repeatedInput[`k${String(i).padStart(3, '0')}`] = { $expr: 'trigger.big' };
  }
  const hugePickFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'huge-pick-intermediate',
    title: 'Huge pick intermediate',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'pick_big', type: 'transform', input: repeatedInput, pick: ['k000'] }],
    edges: [{ from: 'start', port: 'out', to: 'pick_big' }],
  };
  const hugeSim = await simulateFlowDryRun(hugePickFlow, {
    triggerPayload: { big: 'x'.repeat(30_000) },
    strictKernelExpr: true,
    maxStepOutputBytes: 65_536,
    maxTotalOutputBytes: 1_048_576,
  });
  assert.equal(hugeSim.ok, false);
  assert.equal(hugeSim.error, 'SIMULATION_STEP_OUTPUT_TOO_LARGE:pick_big');

  const shrinkFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'shrink-transform',
    title: 'Shrink transform',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'shrink',
        type: 'transform',
        input: { big: { $expr: 'trigger.big' } },
        fields: { big: 'ok' },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'shrink' }],
  };
  const shrinkSim = await simulateFlowDryRun(shrinkFlow, {
    triggerPayload: { big: 'z'.repeat(66_000) },
    strictKernelExpr: true,
    maxStepOutputBytes: 65_536,
  });
  assert.equal(shrinkSim.ok, true, JSON.stringify(shrinkSim));
  assert.deepEqual(shrinkSim.steps[0]?.output, { big: 'ok' });

  const exactReplaceFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'exact-first-key-replace',
    title: 'Exact first key replace',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'replace_first',
        type: 'transform',
        input: { a: 'longvalue', b: 2 },
        fields: { a: 1 },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'replace_first' }],
  };
  const okAt13 = await simulateFlowDryRun(exactReplaceFlow, {
    triggerPayload: {},
    strictKernelExpr: true,
    maxStepOutputBytes: 13,
  });
  assert.equal(okAt13.ok, true, JSON.stringify(okAt13));
  assert.equal(JSON.stringify(okAt13.steps[0]?.output).length, 13);

  const failAt12 = await simulateFlowDryRun(exactReplaceFlow, {
    triggerPayload: {},
    strictKernelExpr: true,
    maxStepOutputBytes: 12,
  });
  assert.equal(failAt12.ok, false);
  assert.equal(failAt12.error, 'SIMULATION_STEP_OUTPUT_TOO_LARGE:replace_first');
});

test('http_request strict idempotencyKey rejects missing dynamic identity operands', async () => {
  const httpFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'http-dynamic-idemp',
    title: 'HTTP dynamic idempotency',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'post_order',
        type: 'http_request',
        method: 'POST',
        url: 'https://api.example.test/orders',
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: "concat('order-', trigger.id)" },
        body: { ok: true },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'post_order' }],
  };
  const missingSim = await simulateFlowDryRun(httpFlow, {
    triggerPayload: {},
    strictKernelExpr: true,
  });
  assert.equal(missingSim.ok, false);
  assert.equal(missingSim.error, 'MISSING_IDEMPOTENCY_KEY');

  const resolvedSim = await simulateFlowDryRun(httpFlow, {
    triggerPayload: { id: 'o_123' },
    strictKernelExpr: true,
  });
  assert.equal(resolvedSim.ok, true, JSON.stringify(resolvedSim));
});

test('strict warrant preflight matches worker approval binding, single-use consumption, and post-approval enforcement', async () => {
  const pin = `sha256:${'d'.repeat(64)}`;
  const governedApproval = (overrides = {}) => ({
    id: 'gate',
    type: 'approval',
    ledgerAction: 'slack.post',
    governedTool: 'slack_post',
    governedSchemaHash: pin,
    governedArgs: { text: 'approved-msg' },
    risk: 'high',
    target: 'chan-1',
    ...overrides,
  });
  const governedWrite = (id, overrides = {}) => ({
    id,
    type: 'connect_tool',
    tool: 'slack_post',
    schemaHash: pin,
    sideEffects: 'non_idempotent',
    idempotencyKey: { $expr: `concat('${id}-', trigger.id)` },
    warrantRef: { $expr: 'steps.gate.output.warrant' },
    args: { text: 'approved-msg' },
    ...overrides,
  });

  const validFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'warrant-valid',
    title: 'Warrant valid',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [governedApproval(), governedWrite('post')],
    edges: [
      { from: 'start', port: 'out', to: 'gate' },
      { from: 'gate', port: 'approved', to: 'post' },
    ],
  };
  assert.equal((await simulateFlowDryRun(validFlow, { triggerPayload: { id: '1' }, strictKernelExpr: true })).ok, true);

  const bypassValidator = { validateFlow: () => ({ ok: true, findings: [] }) };
  const missingAfterApproval = {
    ...validFlow,
    slug: 'warrant-missing-after-approval',
    nodes: [governedApproval(), governedWrite('post', { warrantRef: undefined })],
  };
  const missingSim = await simulateFlowDryRun(missingAfterApproval, {
    triggerPayload: { id: '1' },
    strictKernelExpr: true,
    validator: bypassValidator,
  });
  assert.equal(missingSim.ok, false);
  assert.equal(missingSim.error, 'WARRANT_INVALID');

  const spoofedWarrant = {
    schema: 'archway.flows.definition.v1',
    slug: 'warrant-spoofed',
    title: 'Warrant spoofed',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [governedWrite('post', { warrantRef: { $expr: 'trigger.fakeWarrant' } })],
    edges: [{ from: 'start', port: 'out', to: 'post' }],
  };
  const spoofSim = await simulateFlowDryRun(spoofedWarrant, {
    triggerPayload: { id: '1', fakeWarrant: { actionId: 'act_fake', warrantId: 'war_fake' } },
    strictKernelExpr: true,
    validator: bypassValidator,
  });
  assert.equal(spoofSim.ok, false);
  assert.equal(spoofSim.error, 'WARRANT_INVALID');

  const doubleUse = {
    ...validFlow,
    slug: 'warrant-double-use',
    nodes: [governedApproval(), governedWrite('post_a'), governedWrite('post_b')],
    edges: [
      { from: 'start', port: 'out', to: 'gate' },
      { from: 'gate', port: 'approved', to: 'post_a' },
      { from: 'post_a', port: 'out', to: 'post_b' },
    ],
  };
  const doubleSim = await simulateFlowDryRun(doubleUse, {
    triggerPayload: { id: '1' },
    strictKernelExpr: true,
    validator: bypassValidator,
  });
  assert.equal(doubleSim.ok, false);
  assert.equal(doubleSim.error, 'WARRANT_ALREADY_CONSUMED');

  const mismatchedArgs = {
    ...validFlow,
    slug: 'warrant-mismatched-args',
    nodes: [governedApproval(), governedWrite('post', { args: { text: 'tampered' } })],
  };
  const mismatchSim = await simulateFlowDryRun(mismatchedArgs, {
    triggerPayload: { id: '1' },
    strictKernelExpr: true,
    validator: bypassValidator,
  });
  assert.equal(mismatchSim.ok, false);
  assert.equal(mismatchSim.error, 'WARRANT_BINDING_MISMATCH');
});

test('strict idempotency and warrant preflight cover query, refresh_entity, and agent nodes', async () => {
  const bypassValidator = { validateFlow: () => ({ ok: true, findings: [] }) };
  const pin = `sha256:${'e'.repeat(64)}`;
  for (const nodeType of ['query', 'refresh_entity']) {
    const flow = {
      schema: 'archway.flows.definition.v1',
      slug: `bad-idemp-${nodeType}`,
      title: `Bad idemp ${nodeType}`,
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        {
          id: 'read_node',
          type: nodeType,
          tool: 'shop_getOrder',
          schemaHash: pin,
          sideEffects: 'none',
          idempotencyKey: { $expr: 'trigger.badNum' },
          args: {},
        },
      ],
      edges: [{ from: 'start', port: 'out', to: 'read_node' }],
    };
    const sim = await simulateFlowDryRun(flow, {
      triggerPayload: { badNum: 123 },
      strictKernelExpr: true,
      validator: bypassValidator,
    });
    assert.equal(sim.ok, false, nodeType);
    assert.equal(sim.error, 'INVALID_ARGS', nodeType);
  }

  const agentBadIdemp = {
    schema: 'archway.flows.definition.v1',
    slug: 'agent-bad-idemp',
    title: 'Agent bad idemp',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'triage',
        type: 'agent',
        sideEffects: 'none',
        allowedTools: ['shop_getOrder'],
        allowGovernedWrites: false,
        maxSteps: 2,
        timeoutMs: 10_000,
        instructions: 'Read order',
        outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, additionalProperties: false },
        idempotencyKey: { $expr: 'trigger.badNum' },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'triage' }],
  };
  const agentIdempSim = await simulateFlowDryRun(agentBadIdemp, { triggerPayload: { badNum: 7 }, strictKernelExpr: true });
  assert.equal(agentIdempSim.ok, false);
  assert.equal(agentIdempSim.error, 'INVALID_ARGS');

  const agentMissingWarrant = {
    schema: 'archway.flows.definition.v1',
    slug: 'agent-missing-warrant',
    title: 'Agent missing warrant',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'triage',
        type: 'agent',
        sideEffects: 'non_idempotent',
        allowedTools: ['slack_post'],
        allowGovernedWrites: true,
        maxSteps: 2,
        timeoutMs: 10_000,
        instructions: 'Post alert',
        outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, additionalProperties: false },
        idempotencyKey: { $expr: "concat('ag-', trigger.id)" },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'triage' }],
  };
  const agentWarrantSim = await simulateFlowDryRun(agentMissingWarrant, {
    triggerPayload: { id: '1' },
    strictKernelExpr: true,
    validator: { validateFlow: () => ({ ok: true, findings: [] }) },
  });
  assert.equal(agentWarrantSim.ok, false);
  assert.equal(agentWarrantSim.error, 'WARRANT_INVALID');
});

test('parallel fork outputs, top-level null outputs, webhookResponse rollback, and discarded parallel branches honor byte budgets', async () => {
  const forkFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'fork-budget-check',
    title: 'Fork budget check',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'fork', type: 'parallel', branches: ['a', 'b'] },
      { id: 'a_step', type: 'transform', output: { ok: 1 } },
      { id: 'b_step', type: 'transform', output: { ok: 2 } },
      { id: 'join', type: 'merge', mode: 'wait_all_reachable' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fork' },
      { from: 'fork', port: 'a', to: 'a_step' },
      { from: 'fork', port: 'b', to: 'b_step' },
      { from: 'a_step', port: 'out', to: 'join' },
      { from: 'b_step', port: 'out', to: 'join' },
    ],
  };
  const pinnedForkPayload = { pad: 'p'.repeat(192) };
  assert.equal(JSON.stringify(pinnedForkPayload).length, 202);
  const forkStepExceeded = await simulateFlowDryRun(forkFlow, {
    pinData: { fork: pinnedForkPayload },
    strictKernelExpr: true,
    maxStepOutputBytes: 128,
  });
  assert.equal(forkStepExceeded.ok, false);
  assert.equal(forkStepExceeded.error, 'SIMULATION_STEP_OUTPUT_TOO_LARGE:fork');

  const forkTotalExceeded = await simulateFlowDryRun(forkFlow, {
    pinData: { fork: pinnedForkPayload },
    strictKernelExpr: true,
    maxStepOutputBytes: 256,
    maxTotalOutputBytes: 150,
  });
  assert.equal(forkTotalExceeded.ok, false);
  assert.equal(forkTotalExceeded.error, 'SIMULATION_TOTAL_OUTPUT_TOO_LARGE:fork');

  const twoNullsFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'two-nulls-budget',
    title: 'Two nulls budget',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'n1', type: 'transform', output: null },
      { id: 'n2', type: 'transform', output: null },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'n1' },
      { from: 'n1', port: 'out', to: 'n2' },
    ],
  };
  const nullBudgetSim = await simulateFlowDryRun(twoNullsFlow, {
    strictKernelExpr: true,
    maxTotalOutputBytes: 4,
  });
  assert.equal(nullBudgetSim.ok, false);
  assert.equal(nullBudgetSim.error, 'SIMULATION_TOTAL_OUTPUT_TOO_LARGE:n2');

  const webhookFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'webhook-budget-rollback',
    title: 'Webhook budget rollback',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'webhook' },
    nodes: [
      {
        id: 'reply',
        type: 'respond_to_webhook',
        status: 200,
        headers: {},
        body: { text: 'w'.repeat(120) },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'reply' }],
  };
  const webhookBudgetSim = await simulateFlowDryRun(webhookFlow, {
    strictKernelExpr: true,
    maxStepOutputBytes: 45,
  });
  assert.equal(webhookBudgetSim.ok, false);
  assert.equal(webhookBudgetSim.error, 'SIMULATION_STEP_OUTPUT_TOO_LARGE:reply');
  assert.equal(webhookBudgetSim.webhookResponse, undefined);

  const firstCompletedFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'first-completed-rollback-budget',
    title: 'First completed rollback budget',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'fork', type: 'parallel', branches: ['branch_a', 'branch_b'] },
      { id: 'a_big', type: 'transform', output: { pad: 'a'.repeat(80) } },
      { id: 'a_fail', type: 'stop_and_error', message: 'boom' },
      { id: 'b_ok', type: 'transform', output: { ok: 1 } },
      { id: 'join', type: 'merge', mode: 'first_completed' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fork' },
      { from: 'fork', port: 'branch_a', to: 'a_big' },
      { from: 'a_big', port: 'out', to: 'a_fail' },
      { from: 'a_fail', port: 'out', to: 'join' },
      { from: 'fork', port: 'branch_b', to: 'b_ok' },
      { from: 'b_ok', port: 'out', to: 'join' },
    ],
  };
  const firstCompletedSim = await simulateFlowDryRun(firstCompletedFlow, {
    strictKernelExpr: true,
    maxTotalOutputBytes: 150,
  });
  assert.equal(firstCompletedSim.ok, true, JSON.stringify(firstCompletedSim));
});

test('commerce kernel-expr functions, simulator arity, filter bounds, switch/agent validation, data-shaping parity, and codeEvaluator', async () => {
  const exprCtx = {
    trigger: {
      raw: '  Hello, World  ',
      csv: 'red,green,blue',
      items: ['first', 'second', 'third'],
      amount: '12.345',
      meta: { a: 1 },
    },
  };
  assert.equal(evaluateKernelExpr('trim(trigger.raw)', exprCtx), 'Hello, World');
  assert.deepEqual(evaluateKernelExpr('split(trigger.csv, ",")', exprCtx), ['red', 'green', 'blue']);
  assert.equal(evaluateKernelExpr('join(trigger.items, "-")', exprCtx), 'first-second-third');
  assert.equal(evaluateKernelExpr('replace(trim(trigger.raw), "World", "Flows")', exprCtx), 'Hello, Flows');
  assert.equal(evaluateKernelExpr('slice(trim(trigger.raw), 0, 5)', exprCtx), 'Hello');
  assert.equal(evaluateKernelExpr('contains(trigger.raw, "World")', exprCtx), true);
  assert.equal(evaluateKernelExpr('starts_with(trim(trigger.raw), "Hello")', exprCtx), true);
  assert.equal(evaluateKernelExpr('ends_with(trim(trigger.raw), "World")', exprCtx), true);
  assert.equal(evaluateKernelExpr('at(trigger.items, 1)', exprCtx), 'second');
  assert.equal(evaluateKernelExpr('at(trigger.items, -1)', exprCtx), 'third');
  assert.equal(evaluateKernelExpr('add(10, 5)', exprCtx), 15);
  assert.equal(evaluateKernelExpr('sub(10, 3)', exprCtx), 7);
  assert.equal(evaluateKernelExpr('mul(4, 2.5)', exprCtx), 10);
  assert.equal(evaluateKernelExpr('div(9, 2)', exprCtx), 4.5);
  assert.equal(evaluateKernelExpr('round(parse_float(trigger.amount), 2)', exprCtx), 12.35);
  assert.equal(evaluateKernelExpr('json_stringify(trigger.meta)', exprCtx), '{"a":1}');

  // Non-strict simulator supports length, string, number without validateCallArity drift
  assert.equal(evaluateExpression('length(trigger.items)', exprCtx), 3);
  assert.equal(evaluateExpression('string(42)', exprCtx), '42');
  assert.equal(evaluateExpression('number("7.5")', exprCtx), 7.5);
  assert.throws(() => evaluateExpression('length(trigger.items, 1)', exprCtx));

  // Filter AST Rust parity bounds
  assert.equal(validateFilterAst({ op: 'and', children: Array.from({ length: 32 }, () => ({ op: 'exists', path: 'trigger.a', value: true })) }), true);
  assert.equal(validateFilterAst({ op: 'and', children: Array.from({ length: 33 }, () => ({ op: 'exists', path: 'trigger.a', value: true })) }), false);
  assert.equal(validateFilterAst({ op: 'in', path: 'trigger.a', value: ['x'] }), false);
  assert.equal(validateFilterAst({ op: 'in', path: 'trigger.a', values: Array.from({ length: 64 }, (_, i) => `v${i}`) }), true);
  assert.equal(validateFilterAst({ op: 'in', path: 'trigger.a', values: Array.from({ length: 65 }, (_, i) => `v${i}`) }), false);
  assert.equal(validateFilterAst({ op: 'gt', path: 'trigger.a', value: 10 }), true);
  assert.equal(validateFilterAst({ op: 'gt', path: 'trigger.a', value: '10' }), false);
  assert.equal(validateFilterAst({ op: 'contains', path: 'trigger.a', value: 'a'.repeat(256) }), true);
  assert.equal(validateFilterAst({ op: 'contains', path: 'trigger.a', value: 'a'.repeat(257) }), false);
  assert.equal(evaluateFilter({ op: 'contains', path: 'trigger.tags', value: '123' }, { trigger: { tags: [123] } }), false);
  assert.equal(evaluateFilter({ op: 'contains', path: 'trigger.tags', value: 'vip' }, { trigger: { tags: ['vip'] } }), true);

  // Switch duplicate/reserved ports and empty agent.outputSchema rejected
  const badSwitch = {
    schema: 'archway.flows.definition.v1',
    slug: 'bad-switch',
    title: 'Bad switch',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'route',
        type: 'switch',
        cases: [
          { port: 'default', condition: { op: 'eq', path: 'trigger.x', value: 1 } },
          { port: 'vip', condition: { op: 'eq', path: 'trigger.x', value: 2 } },
          { port: 'vip', condition: { op: 'eq', path: 'trigger.x', value: 3 } },
        ],
      },
      { id: 'done', type: 'noop' },
    ],
    edges: [{ from: 'start', port: 'out', to: 'route' }, { from: 'route', port: 'vip', to: 'done' }],
  };
  const badSwitchRes = validateFlowDefinition(badSwitch, { strict: true });
  assert.equal(badSwitchRes.ok, false);
  assert.ok(badSwitchRes.findings.some(f => f.rule === 'INVALID_CASE'));

  const emptySchemaAgent = {
    schema: 'archway.flows.definition.v1',
    slug: 'empty-agent-schema',
    title: 'Empty agent schema',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'ag', type: 'agent', allowedTools: ['orders_get'], maxSteps: 2, timeoutMs: 5000, outputSchema: {} },
    ],
    edges: [{ from: 'start', port: 'out', to: 'ag' }],
  };
  assert.equal(validateFlowDefinition(emptySchemaAgent, { strict: true }).ok, false);

  // split_out ignoreMissing & parentPrefix + aggregate numeric strings/first/last/count_distinct + strict alias rejection
  const splitOutFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'split-out-parity',
    title: 'Split out parity',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'split_prefix', type: 'split_out', input: { $expr: 'trigger' }, path: 'items', includeParentFields: ['id'], parentPrefix: 'order_' },
      { id: 'split_missing', type: 'split_out', input: { $expr: 'trigger' }, path: 'absent', ignoreMissing: true },
    ],
    edges: [{ from: 'start', port: 'out', to: 'split_prefix' }, { from: 'split_prefix', port: 'out', to: 'split_missing' }],
  };
  const simSplit = await simulateFlowDryRun(splitOutFlow, {
    strictKernelExpr: true,
    triggerPayload: { id: 'o1', items: [{ sku: 'A' }] },
  });
  assert.equal(simSplit.ok, true, simSplit.error);
  assert.deepEqual(simSplit.steps[0].output, [{ sku: 'A', order_id: 'o1' }]);
  assert.deepEqual(simSplit.steps[1].output, []);

  for (const [op, expected] of [
    ['sum', 35],
    ['avg', 17.5],
    ['first', '10'],
    ['last', '25'],
    ['count_distinct', 2],
  ]) {
    const aggFlow = {
      schema: 'archway.flows.definition.v1',
      slug: `agg-${op.replace(/_/g, '-')}`,
      title: `Agg ${op}`,
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [{ id: 'agg', type: 'aggregate', input: { $expr: 'trigger.rows' }, op, field: 'amt' }],
      edges: [{ from: 'start', port: 'out', to: 'agg' }],
    };
    const simAgg = await simulateFlowDryRun(aggFlow, {
      strictKernelExpr: true,
      triggerPayload: { rows: [{ amt: '10' }, { amt: '25' }, ...(op === 'count_distinct' ? [{ amt: '10' }] : [])] },
    });
    assert.equal(simAgg.ok, true, `${op}: ${simAgg.error}`);
    assert.equal(simAgg.steps[0].output, expected, op);
  }

  // Strict mode rejects non-canonical aliases on sort, aggregate, compare_datasets
  const badSortAlias = await simulateFlowDryRun({
    schema: 'archway.flows.definition.v1',
    slug: 'bad-sort-alias',
    title: 'Bad sort alias',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 's', type: 'sort', input: { $expr: 'trigger.rows' }, by: 'id' }],
    edges: [{ from: 'start', port: 'out', to: 's' }],
  }, { strictKernelExpr: true, triggerPayload: { rows: [{ id: 1 }] } });
  assert.equal(badSortAlias.ok, false);

  const badCmpAlias = await simulateFlowDryRun({
    schema: 'archway.flows.definition.v1',
    slug: 'bad-cmp-alias',
    title: 'Bad cmp alias',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'c', type: 'compare_datasets', sourceA: { $expr: 'trigger.a' }, sourceB: { $expr: 'trigger.b' }, by: 'id' }],
    edges: [{ from: 'start', port: 'out', to: 'c' }],
  }, { strictKernelExpr: true, triggerPayload: { a: [], b: [] } });
  assert.equal(badCmpAlias.ok, false);

  // Simulator codeEvaluator runs JS code nodes and enforces secret scanning
  const codeFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'code-eval-sim',
    title: 'Code eval sim',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'calc', type: 'code', language: 'javascript', code: 'return { doubled: input.n * 2 };', input: { n: { $expr: 'trigger.n' } } }],
    edges: [{ from: 'start', port: 'out', to: 'calc' }],
  };
  const simCode = await simulateFlowDryRun(codeFlow, {
    strictKernelExpr: true,
    triggerPayload: { n: 21 },
    codeEvaluator: (_node, input) => ({ doubled: input.n * 2 }),
  });
  assert.equal(simCode.ok, true, simCode.error);
  assert.deepEqual(simCode.steps[0].output, { doubled: 42 });

  const simCodeSecret = await simulateFlowDryRun(codeFlow, {
    strictKernelExpr: true,
    triggerPayload: { n: 1 },
    codeEvaluator: () => ({ token: ['sk', 'live', '0123456789abcdef0123456789abcdef'].join('_') }),
  });
  assert.equal(simCodeSecret.ok, false);
  assert.equal(simCodeSecret.error, 'Raw secrets forbidden in code output');
});

test('Rust parity: exact decimal arithmetic, env: llm.credentialRef, error trigger, and conservative termGuarantees', async () => {
  // 1. Exact scaled-integer / decimal arithmetic in both non-strict simulator and strict kernel-expr
  const arithCases = [
    ['add(0.1, 0.2)', 0.3],
    ['add(19.99, 0.01)', 20],
    ['sub(20, 0.01)', 19.99],
    ['sub(0.3, 0.1)', 0.2],
    ['mul(19.99, 3)', 59.97],
    ['mul(0.1, 0.2)', 0.02],
    ['div(10, 4)', 2.5],
    ['div(0.3, 0.1)', 3],
    ['round(19.995, 2)', 20],
    ['round(19.994, 2)', 19.99],
    ['round(1.005, 2)', 1.01],
    ['round(-19.995, 2)', -20],
    ['round(2.5)', 3],
    ['round(-2.5)', -3],
    ['round(parse_float(" 19.995 "), 2)', 20],
  ];
  for (const [src, expected] of arithCases) {
    assert.equal(evaluateExpression(src, {}), expected, `simulator ${src}`);
    assert.equal(evaluateKernelExpr(src, {}), expected, `kernel-expr ${src}`);
  }
  assert.throws(() => evaluateExpression('round(19.995, 13)', {}));
  assert.throws(() => evaluateKernelExpr('round(19.995, 13)', {}));

  const decimalFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'exact-decimal-sim',
    title: 'Exact decimal sim',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'calc',
        type: 'transform',
        output: {
          sum: { $expr: 'add(trigger.a, trigger.b)' },
          diff: { $expr: 'sub(trigger.total, trigger.discount)' },
          prod: { $expr: 'mul(trigger.price, trigger.qty)' },
          rounded: { $expr: 'round(trigger.raw, 2)' },
        },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'calc' }],
  };
  const payload = { a: 0.1, b: 0.2, total: 20, discount: 0.01, price: 19.99, qty: 3, raw: 19.995 };
  for (const strictKernelExpr of [false, true]) {
    const sim = await simulateFlowDryRun(decimalFlow, { strictKernelExpr, triggerPayload: payload });
    assert.equal(sim.ok, true, `strict=${strictKernelExpr}: ${sim.error}`);
    assert.deepEqual(sim.steps[0].output, { sum: 0.3, diff: 19.99, prod: 59.97, rounded: 20 }, `strict=${strictKernelExpr}`);
  }

  // 2. env:<NAME> accepted in llm.credentialRef alongside connect:<profile>/<key>, rejected on file_transform and invalid names
  const makeLlmFlow = credentialRef => ({
    schema: 'archway.flows.definition.v1',
    slug: 'env-llm-cred',
    title: 'Env LLM cred',
    tenant: { connectProfileSlug: 'shop_a' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'loop_agent',
        type: 'agent_loop',
        instructions: 'Classify order risk.',
        allowedTools: ['shopify_get_order'],
        maxTurns: 3,
        maxTokens: 2048,
        timeoutMs: 30000,
        llm: { provider: 'openai', model: 'gpt-4o-mini', credentialRef },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'loop_agent' }],
  });
  for (const ref of ['env:OPENAI_API_KEY', 'env:_LOCAL_KEY_1', 'env:A', `env:${'K'.repeat(128)}`]) {
    assert.equal(isLlmNodeConfig({ provider: 'openai', model: 'gpt-4o-mini', credentialRef: ref }, 'shop_a'), true, ref);
    assert.deepEqual(validateWave4Contracts(makeLlmFlow(ref)), [], ref);
    assert.equal(validateFlowDefinition(makeLlmFlow(ref), { strict: true }).ok, true, ref);
  }
  for (const badRef of ['env:', 'env:1KEY', 'env:BAD-KEY', 'env:BAD.KEY', 'env:BAD KEY', `env:${'K'.repeat(129)}`]) {
    assert.equal(isLlmNodeConfig({ provider: 'openai', model: 'gpt-4o-mini', credentialRef: badRef }, 'shop_a'), false, badRef);
    assert.ok(validateWave4Contracts(makeLlmFlow(badRef)).some(f => f.rule === 'INVALID_LLM_CONFIG'), badRef);
    assert.equal(validateFlowDefinition(makeLlmFlow(badRef), { strict: true }).ok, false, badRef);
  }
  const fileWithEnvRef = {
    schema: 'archway.flows.definition.v1',
    slug: 'file-env-cred-rejected',
    title: 'File env cred rejected',
    tenant: { connectProfileSlug: 'shop_a' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'fetch', type: 'file_transform', operation: 'blob_fetch', url: 'https://files.example.com/a.csv', credentialRef: 'env:FILES_API_KEY' }],
    edges: [{ from: 'start', port: 'out', to: 'fetch' }],
  };
  assert.ok(validateWave4Contracts(fileWithEnvRef).some(f => f.rule === 'INVALID_FILE_TRANSFORM'));

  // 3. trigger.type === 'error' accepted by validator and runnable in simulator
  const errorTriggerFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'error-handler-flow',
    title: 'Error handler flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'on_error', type: 'error' },
    nodes: [
      {
        id: 'format_alert',
        type: 'transform',
        output: {
          summary: { $expr: 'concat("Flow failed: ", trigger.failedFlowSlug, " - ", trigger.error)' },
        },
      },
    ],
    edges: [{ from: 'on_error', port: 'out', to: 'format_alert' }],
  };
  assert.deepEqual(validateFlowDefinition(errorTriggerFlow, { strict: true }), { ok: true, findings: [] });
  const errSim = await simulateFlowDryRun(errorTriggerFlow, {
    strictKernelExpr: true,
    triggerPayload: { failedFlowSlug: 'orders-sync', error: 'upstream_timeout' },
  });
  assert.equal(errSim.ok, true, errSim.error);
  assert.deepEqual(errSim.steps[0].output, { summary: 'Flow failed: orders-sync - upstream_timeout' });

  // 4. replace, slice, join, and at do not propagate uniqueness through termGuarantees or runtime identity
  const makeLoopWriteFlow = idempotencyExpr => ({
    schema: 'archway.flows.definition.v1',
    slug: 'loop-key-uniqueness',
    title: 'Loop key uniqueness',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'each',
        type: 'for_each',
        items: { $expr: 'trigger.items' },
        body: [
          {
            id: 'post_item',
            type: 'http_request',
            method: 'POST',
            url: 'https://ops.example.com/items',
            sideEffects: 'non_idempotent',
            idempotencyKey: { $expr: idempotencyExpr },
          },
        ],
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'each' }],
  });
  for (const collapsingExpr of [
    "replace(loop.item.id, 'a', 'b')",
    'slice(loop.item.id, 0, 1)',
    "join(loop.item.tags, '-')",
    'at(loop.item.codes, 0)',
  ]) {
    const res = validateFlowDefinition(makeLoopWriteFlow(collapsingExpr), { strict: true });
    assert.equal(res.ok, false, `expected rejection for ${collapsingExpr}`);
    assert.ok(
      res.findings.some(f => f.rule === 'INVALID_IDEMPOTENCY_KEY' || f.rule === 'LOOP_INVARIANT_IDEMPOTENCY_KEY'),
      `${collapsingExpr}: ${JSON.stringify(res.findings)}`,
    );
    assert.equal(
      hasResolvedDynamicIdentity(collapsingExpr, { loop: { item: { id: 'ord_1', tags: ['a', 'b'], codes: ['c1'] } } }, true),
      false,
      `runtime identity should not propagate through ${collapsingExpr}`,
    );
  }
  for (const preservingExpr of ['trim(loop.item.id)', 'json_stringify(loop.item.id)']) {
    const res = validateFlowDefinition(makeLoopWriteFlow(preservingExpr), { strict: true });
    assert.equal(res.ok, true, `${preservingExpr}: ${JSON.stringify(res.findings)}`);
    assert.equal(
      hasResolvedDynamicIdentity(preservingExpr, { loop: { item: { id: 'ord_1' } } }, true),
      true,
      `runtime identity should propagate through ${preservingExpr}`,
    );
  }
});

test('simulateFlowDryRun classifies explicit executionKind and provenanceSummary across all step categories', async () => {
  const { simulateFlowDryRun } = await import('../dist/index.js');
  const schemaHash = `sha256:${'a'.repeat(64)}`;
  const base = {
    schema: 'archway.flows.definition.v1',
    slug: 'provenance-classification',
    title: 'Provenance classification',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
  };

  // 1. Executed (deterministic + hooks), simulated (read-only external), pinned, suppressed (writes/approval/blob_put/cli), skipped (draft + untaken branch)
  const mixedFlow = {
    ...base,
    nodes: [
      { id: 'split', type: 'split_out', input: { $expr: 'trigger' }, path: 'items' },
      { id: 'shape', type: 'transform', input: { $expr: 'trigger' }, fields: { count: { $expr: 'len(steps.split.output)' } } },
      { id: 'check', type: 'branch', condition: { op: 'gt', path: 'steps.shape.output.count', value: 0 } },
      { id: 'untaken', type: 'noop' },
      { id: 'read_query', type: 'query', tool: 'shopify_get_order', schemaHash, args: { order_id: 'ord_1' } },
      { id: 'ro_tool', type: 'connect_tool', tool: 'shopify_get_order', schemaHash, args: { order_id: 'ord_1' }, sideEffects: 'none' },
      { id: 'http_get', type: 'http_request', method: 'GET', url: 'https://api.example.com/status', sideEffects: 'none' },
      { id: 'llm_preview', type: 'llm', provider: 'openai', model: 'gpt-4o-mini', instructions: 'Summarize order' },
      { id: 'agent_ro', type: 'agent', instructions: 'Inspect order.', allowedTools: ['shopify_get_order'], maxSteps: 2, timeoutMs: 5000, outputSchema: { type: 'object', properties: { summary: { type: 'string' } } } },
      { id: 'agent_loop_ro', type: 'agent_loop', allowedTools: ['shopify_get_order'], instructions: 'Inspect order', writePolicy: 'read_only', maxTurns: 2, maxTokens: 512, timeoutMs: 5000 },
      { id: 'code_no_hook', type: 'code', language: 'javascript', code: 'export default function run(i) { return i; }', input: { $expr: 'trigger' } },
      { id: 'wait_step', type: 'wait', durationSec: 5 },
      { id: 'pinned_http', type: 'http_request', method: 'POST', url: 'https://api.example.com/pinned', sideEffects: 'non_idempotent', idempotencyKey: { $expr: 'trigger.event_id' } },
      { id: 'draft_step', type: 'transform', input: { $expr: 'trigger' }, runMode: 'draft' },
      { id: 'approve', type: 'approval', ledgerAction: 'org.action.review', target: 'ord_1', input: { order_id: 'ord_1' } },
      { id: 'write_tool', type: 'connect_tool', tool: 'slack_post_message', schemaHash, args: { channel: '#ops', text: 'hi' }, sideEffects: 'non_idempotent', idempotencyKey: { $expr: 'trigger.event_id' } },
      { id: 'http_post', type: 'http_request', method: 'POST', url: 'https://api.example.com/orders', sideEffects: 'non_idempotent', idempotencyKey: { $expr: 'trigger.event_id' } },
      { id: 'blob_store', type: 'file_transform', operation: 'blob_put', url: 'https://files.example.com/upload', source: { $expr: 'trigger.payload' }, idempotencyKey: { $expr: 'trigger.event_id' } },
      { id: 'cli_step', type: 'cli', command: 'echo', args: ['ok'], runnerQueue: 'flows-runner-default', risk: 'high', idempotencyKey: { $expr: 'trigger.event_id' } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'split' },
      { from: 'split', port: 'out', to: 'shape' },
      { from: 'shape', port: 'out', to: 'check' },
      { from: 'check', port: 'false', to: 'untaken' },
      { from: 'check', port: 'true', to: 'read_query' },
      { from: 'read_query', port: 'out', to: 'ro_tool' },
      { from: 'ro_tool', port: 'out', to: 'http_get' },
      { from: 'http_get', port: 'out', to: 'llm_preview' },
      { from: 'llm_preview', port: 'out', to: 'agent_ro' },
      { from: 'agent_ro', port: 'out', to: 'agent_loop_ro' },
      { from: 'agent_loop_ro', port: 'out', to: 'code_no_hook' },
      { from: 'code_no_hook', port: 'out', to: 'pinned_http' },
      { from: 'pinned_http', port: 'out', to: 'draft_step' },
      { from: 'draft_step', port: 'out', to: 'approve' },
      { from: 'approve', port: 'approved', to: 'write_tool' },
      { from: 'write_tool', port: 'out', to: 'http_post' },
      { from: 'http_post', port: 'out', to: 'blob_store' },
      { from: 'blob_store', port: 'out', to: 'cli_step' },
      { from: 'cli_step', port: 'out', to: 'wait_step' },
    ],
  };

  // 1. Executed (deterministic + default bounded JS evaluator), simulated (read-only external + disabled code eval), pinned, suppressed (writes/approval/blob_put/cli), skipped (draft + untaken branch)
  const simNoHooks = await simulateFlowDryRun(mixedFlow, {
    triggerPayload: { event_id: 'evt_1', items: [{ id: 1 }], payload: 'hello' },
    pinData: { pinned_http: { status: 200, body: { ok: true } } },
    disableDefaultCodeEvaluator: true,
  });
  assert.equal(simNoHooks.ok, true, simNoHooks.error);
  const kindById = Object.fromEntries(simNoHooks.steps.map(s => [s.nodeId, s.executionKind]));
  assert.equal(kindById.split, 'executed');
  assert.equal(kindById.shape, 'executed');
  assert.equal(kindById.check, 'executed');
  assert.equal(kindById.wait_step, 'executed');
  assert.equal(kindById.read_query, 'simulated');
  assert.equal(kindById.ro_tool, 'simulated');
  assert.equal(kindById.http_get, 'simulated');
  assert.equal(kindById.llm_preview, 'simulated');
  assert.equal(kindById.agent_ro, 'simulated');
  assert.equal(kindById.agent_loop_ro, 'simulated');
  assert.equal(kindById.code_no_hook, 'simulated');
  assert.equal(kindById.pinned_http, 'pinned');
  assert.equal(kindById.draft_step, 'skipped');
  assert.equal(kindById.approve, 'suppressed');
  assert.equal(kindById.write_tool, 'suppressed');
  assert.equal(kindById.http_post, 'suppressed');
  assert.equal(kindById.blob_store, 'suppressed');
  assert.equal(kindById.cli_step, 'suppressed');

  assert.deepEqual(simNoHooks.provenanceSummary.executed, ['split', 'shape', 'check', 'wait_step']);
  assert.deepEqual(simNoHooks.provenanceSummary.simulated, [
    'read_query',
    'ro_tool',
    'http_get',
    'llm_preview',
    'agent_ro',
    'agent_loop_ro',
    'code_no_hook',
  ]);
  assert.deepEqual(simNoHooks.provenanceSummary.pinned, ['pinned_http']);
  assert.deepEqual(simNoHooks.provenanceSummary.suppressed, [
    'approve',
    'write_tool',
    'http_post',
    'blob_store',
    'cli_step',
  ]);
  assert.deepEqual(simNoHooks.provenanceSummary.skipped, ['draft_step', 'untaken']);
  assert.equal(simNoHooks.provenanceSummary.executedExternalWrites, 0);

  // 1b. With default bounded JS evaluator enabled (no custom hooks), JS code_no_hook executes directly
  const simDefaultCode = await simulateFlowDryRun(mixedFlow, {
    triggerPayload: { event_id: 'evt_1', items: [{ id: 1 }], payload: 'hello' },
    pinData: { pinned_http: { status: 200, body: { ok: true } } },
  });
  assert.equal(simDefaultCode.ok, true, simDefaultCode.error);
  assert.equal(simDefaultCode.steps.find(s => s.nodeId === 'code_no_hook')?.executionKind, 'executed');

  // 1c. With allowCodeExecution: false, custom JS codeEvaluator and default node:vm are both bypassed fail-closed
  let codeHookCalled = false;
  const simCodeDisabled = await simulateFlowDryRun(mixedFlow, {
    triggerPayload: { event_id: 'evt_1', items: [{ id: 1 }], payload: 'hello' },
    pinData: { pinned_http: { status: 200, body: { ok: true } } },
    allowCodeExecution: false,
    codeEvaluator: () => {
      codeHookCalled = true;
      throw new Error('must not be invoked');
    },
  });
  assert.equal(simCodeDisabled.ok, true, simCodeDisabled.error);
  assert.equal(codeHookCalled, false);
  const disabledCodeStep = simCodeDisabled.steps.find(s => s.nodeId === 'code_no_hook');
  assert.equal(disabledCodeStep?.inconclusive, true);
  assert.equal(disabledCodeStep?.output?.codeExecutionDisabled, true);
  assert.equal(disabledCodeStep?.output?.reason, 'code_execution_disabled_in_public_playground');
  assert.match(String(disabledCodeStep?.output?.message ?? ''), /archway-flows test <file> --dry-run --strict/);
  assert.doesNotMatch(String(disabledCodeStep?.output?.message ?? ''), /\bflows dry-run\b/);
  assert.deepEqual(simDefaultCode.steps.find(s => s.nodeId === 'code_no_hook')?.output, {
    event_id: 'evt_1',
    items: [{ id: 1 }],
    payload: 'hello',
  });
  assert.ok(simDefaultCode.provenanceSummary.executed.includes('code_no_hook'));
  assert.equal(simDefaultCode.provenanceSummary.simulated.includes('code_no_hook'), false);

  // 2. Supplying evaluateCode and onReadOnlyTool upgrades those steps from simulated -> executed
  const simWithHooks = await simulateFlowDryRun(mixedFlow, {
    triggerPayload: { event_id: 'evt_1', items: [{ id: 1 }], payload: 'hello' },
    pinData: { pinned_http: { status: 200, body: { ok: true } } },
    onReadOnlyTool: () => ({ id: 'ord_1', status: 'paid' }),
    evaluateCode: (_node, input) => ({ evaluated: true, count: input.items.length }),
  });
  assert.equal(simWithHooks.ok, true, simWithHooks.error);
  const hookKindById = Object.fromEntries(simWithHooks.steps.map(s => [s.nodeId, s.executionKind]));
  assert.equal(hookKindById.read_query, 'executed');
  assert.equal(hookKindById.code_no_hook, 'executed');
  assert.ok(simWithHooks.provenanceSummary.executed.includes('read_query'));
  assert.ok(simWithHooks.provenanceSummary.executed.includes('code_no_hook'));
  assert.equal(simWithHooks.provenanceSummary.simulated.includes('read_query'), false);
  assert.equal(simWithHooks.provenanceSummary.simulated.includes('code_no_hook'), false);

  // 3. Paused manual step and its unreached downstream node both land in skipped
  const manualPauseFlow = {
    ...base,
    nodes: [
      { id: 'prep', type: 'transform', input: { $expr: 'trigger' } },
      { id: 'gate', type: 'http_request', method: 'POST', url: 'https://api.example.com/go', runMode: 'manual', idempotencyKey: 'k1' },
      { id: 'after_gate', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'prep' },
      { from: 'prep', port: 'out', to: 'gate' },
      { from: 'gate', port: 'out', to: 'after_gate' },
    ],
  };
  const simManual = await simulateFlowDryRun(manualPauseFlow);
  assert.equal(simManual.ok, true, simManual.error);
  assert.equal(simManual.steps.find(s => s.nodeId === 'gate')?.executionKind, 'skipped');
  assert.deepEqual(simManual.provenanceSummary.executed, ['prep']);
  assert.deepEqual(simManual.provenanceSummary.skipped, ['gate', 'after_gate']);
  assert.equal(simManual.provenanceSummary.executedExternalWrites, 0);

  // 4. Invalid flow still exposes a well-formed empty provenanceSummary
  const invalidSim = await simulateFlowDryRun({ invalid: true });
  assert.equal(invalidSim.ok, false);
  assert.deepEqual(invalidSim.provenanceSummary, {
    executed: [],
    simulated: [],
    pinned: [],
    suppressed: [],
    skipped: [],
    executedExternalWrites: 0,
  });
});

test('P0.1: default bounded JS code evaluator runs Astra VIP order workflow without custom codeEvaluator and resolves VIP branch + Slack text', async () => {
  const { simulateFlowDryRun } = await import('../dist/index.js');
  const schemaHash = `sha256:${'b'.repeat(64)}`;
  const vipOrderFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'astra-vip-order-routing',
    title: 'Astra VIP Order Routing',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'on_order_paid', type: 'webhook', provider: 'shopify', eventTypes: ['orders/paid'] },
    nodes: [
      {
        id: 'classify_order',
        type: 'code',
        language: 'javascript',
        code: `export default function run(input) {
          const total = Number(input.total_price || 0);
          const tags = String(input.customer?.tags || '').split(',').map(t => t.trim().toUpperCase());
          const isVip = total >= 500 || tags.includes('VIP');
          return {
            isVip,
            tier: isVip ? 'VIP' : 'Standard',
            orderTag: isVip ? 'vip-priority' : 'standard-order',
            slackText: isVip
              ? 'VIP order ' + input.name + ' ($' + total.toFixed(2) + ') for ' + input.customer.email
              : 'Standard order ' + input.name + ' ($' + total.toFixed(2) + ')',
          };
        }`,
        input: { $expr: 'trigger' },
      },
      {
        id: 'route_vip',
        type: 'branch',
        condition: { op: 'eq', path: 'steps.classify_order.output.isVip', value: true },
      },
      {
        id: 'tag_vip_order',
        type: 'connect_tool',
        tool: 'shopify_add_order_tag',
        schemaHash,
        sideEffects: 'idempotent',
        args: {
          order_id: { $expr: 'str(trigger.id)' },
          tag: { $expr: 'steps.classify_order.output.orderTag' },
        },
      },
      {
        id: 'notify_vip_slack',
        type: 'connect_tool',
        tool: 'slack_post_message',
        schemaHash,
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: 'concat("vip-slack:", str(trigger.id))' },
        args: {
          channel: '#vip-orders',
          text: { $expr: 'steps.classify_order.output.slackText' },
        },
      },
      {
        id: 'tag_standard_order',
        type: 'connect_tool',
        tool: 'shopify_add_order_tag',
        schemaHash,
        sideEffects: 'idempotent',
        args: {
          order_id: { $expr: 'str(trigger.id)' },
          tag: { $expr: 'steps.classify_order.output.orderTag' },
        },
      },
    ],
    edges: [
      { from: 'on_order_paid', port: 'out', to: 'classify_order' },
      { from: 'classify_order', port: 'out', to: 'route_vip' },
      { from: 'route_vip', port: 'true', to: 'tag_vip_order' },
      { from: 'tag_vip_order', port: 'out', to: 'notify_vip_slack' },
      { from: 'route_vip', port: 'false', to: 'tag_standard_order' },
    ],
  };

  // Astra 6.3 v2 exact VIP order repro ($785 order, customer tagged VIP), NO custom codeEvaluator passed
  const vipPayload = {
    id: 'ord_785',
    name: '#10785',
    total_price: '785.00',
    currency: 'USD',
    customer: { id: 'cust_vip_1', email: 'vip@example.com', tags: 'VIP, repeat-buyer' },
  };
  const vipSim = await simulateFlowDryRun(vipOrderFlow, {
    strictKernelExpr: true,
    triggerPayload: vipPayload,
  });
  assert.equal(vipSim.ok, true, vipSim.error);
  assert.equal(vipSim.executedExternalWrites, 0);

  const classifyStep = vipSim.steps.find(s => s.nodeId === 'classify_order');
  assert.equal(classifyStep?.executionKind, 'executed');
  assert.equal(classifyStep?.skippedWrite, undefined);
  assert.deepEqual(classifyStep?.output, {
    isVip: true,
    tier: 'VIP',
    orderTag: 'vip-priority',
    slackText: 'VIP order #10785 ($785.00) for vip@example.com',
  });

  const branchStep = vipSim.steps.find(s => s.nodeId === 'route_vip');
  assert.equal(branchStep?.executionKind, 'executed');
  assert.equal(branchStep?.inconclusive, undefined);
  assert.deepEqual(branchStep?.output, { result: true });

  const vipTagStep = vipSim.steps.find(s => s.nodeId === 'tag_vip_order');
  assert.equal(vipTagStep?.executionKind, 'suppressed');
  assert.deepEqual(vipTagStep?.output?.args, { order_id: 'ord_785', tag: 'vip-priority' });

  const vipSlackStep = vipSim.steps.find(s => s.nodeId === 'notify_vip_slack');
  assert.equal(vipSlackStep?.executionKind, 'suppressed');
  assert.deepEqual(vipSlackStep?.output?.args, {
    channel: '#vip-orders',
    text: 'VIP order #10785 ($785.00) for vip@example.com',
  });

  assert.equal(vipSim.steps.some(s => s.nodeId === 'tag_standard_order'), false);
  assert.deepEqual(vipSim.provenanceSummary.executed, ['classify_order', 'route_vip']);
  assert.deepEqual(vipSim.provenanceSummary.suppressed, ['tag_vip_order', 'notify_vip_slack']);
  assert.deepEqual(vipSim.provenanceSummary.skipped, ['tag_standard_order']);
  assert.equal(vipSim.provenanceSummary.inconclusive, undefined);

  // Non-VIP order takes Standard branch cleanly
  const stdSim = await simulateFlowDryRun(vipOrderFlow, {
    strictKernelExpr: true,
    triggerPayload: {
      id: 'ord_45',
      name: '#10045',
      total_price: '45.00',
      currency: 'USD',
      customer: { id: 'cust_std_1', email: 'buyer@example.com', tags: 'newsletter' },
    },
  });
  assert.equal(stdSim.ok, true, stdSim.error);
  assert.deepEqual(stdSim.steps.find(s => s.nodeId === 'route_vip')?.output, { result: false });
  assert.deepEqual(stdSim.steps.find(s => s.nodeId === 'tag_standard_order')?.output?.args, {
    order_id: 'ord_45',
    tag: 'standard-order',
  });
  assert.equal(stdSim.steps.some(s => s.nodeId === 'notify_vip_slack'), false);
  assert.equal(stdSim.provenanceSummary.inconclusive, undefined);

  // pinData overrides default code evaluator (executionKind: 'pinned'), and runMode: 'draft' skips (executionKind: 'skipped')
  const pinnedSim = await simulateFlowDryRun(vipOrderFlow, {
    strictKernelExpr: true,
    triggerPayload: vipPayload,
    pinData: { classify_order: { isVip: false, tier: 'Standard', orderTag: 'pinned-standard', slackText: 'pinned' } },
  });
  assert.equal(pinnedSim.ok, true, pinnedSim.error);
  assert.equal(pinnedSim.steps.find(s => s.nodeId === 'classify_order')?.executionKind, 'pinned');
  assert.equal(pinnedSim.steps.find(s => s.nodeId === 'route_vip')?.inconclusive, undefined);
  assert.equal(pinnedSim.steps.some(s => s.nodeId === 'tag_standard_order'), true);

  const draftCodeFlow = {
    ...vipOrderFlow,
    nodes: vipOrderFlow.nodes.map(n => (n.id === 'classify_order' ? { ...n, runMode: 'draft' } : n)),
  };
  const draftSim = await simulateFlowDryRun(draftCodeFlow, {
    strictKernelExpr: true,
    triggerPayload: vipPayload,
  });
  assert.equal(draftSim.ok, true, draftSim.error);
  assert.equal(draftSim.steps.find(s => s.nodeId === 'classify_order')?.executionKind, 'skipped');
  assert.equal(draftSim.steps.find(s => s.nodeId === 'route_vip')?.inconclusive, true);
  assert.deepEqual(draftSim.provenanceSummary.inconclusive, ['route_vip']);
});

test('P0.1: inconclusive branch and switch propagation flags routing over simulated/suppressed steps and clears with pinData', async () => {
  const { simulateFlowDryRun } = await import('../dist/index.js');
  const schemaHash = `sha256:${'c'.repeat(64)}`;

  const branchOverToolFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'inconclusive-branch-over-tool',
    title: 'Inconclusive branch over stubbed connect_tool',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'lookup_order',
        type: 'connect_tool',
        tool: 'shopify_get_order',
        schemaHash,
        sideEffects: 'none',
        args: { order_id: { $expr: 'trigger.orderId' } },
      },
      {
        id: 'check_vip',
        type: 'branch',
        condition: { op: 'eq', path: 'steps.lookup_order.output.tier', value: 'VIP' },
      },
      { id: 'vip_path', type: 'noop' },
      { id: 'std_path', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'lookup_order' },
      { from: 'lookup_order', port: 'out', to: 'check_vip' },
      { from: 'check_vip', port: 'true', to: 'vip_path' },
      { from: 'check_vip', port: 'false', to: 'std_path' },
    ],
  };

  // Un-hooked, un-pinned connect_tool -> executionKind: 'simulated', branch is explicitly inconclusive
  const stubSim = await simulateFlowDryRun(branchOverToolFlow, {
    strictKernelExpr: true,
    triggerPayload: { orderId: 'ord_785' },
  });
  assert.equal(stubSim.ok, true, stubSim.error);
  assert.equal(stubSim.steps.find(s => s.nodeId === 'lookup_order')?.executionKind, 'simulated');
  const checkStep = stubSim.steps.find(s => s.nodeId === 'check_vip');
  assert.equal(checkStep?.executionKind, 'executed');
  assert.equal(checkStep?.inconclusive, true);
  assert.deepEqual(stubSim.provenanceSummary.inconclusive, ['check_vip']);

  // With pinData on lookup_order -> executionKind: 'pinned', branch is conclusive!
  const pinnedSim = await simulateFlowDryRun(branchOverToolFlow, {
    strictKernelExpr: true,
    triggerPayload: { orderId: 'ord_785' },
    pinData: { lookup_order: { tier: 'VIP' } },
  });
  assert.equal(pinnedSim.ok, true, pinnedSim.error);
  assert.equal(pinnedSim.steps.find(s => s.nodeId === 'lookup_order')?.executionKind, 'pinned');
  assert.equal(pinnedSim.steps.find(s => s.nodeId === 'check_vip')?.inconclusive, undefined);
  assert.equal(pinnedSim.provenanceSummary.inconclusive, undefined);
  assert.equal(pinnedSim.steps.some(s => s.nodeId === 'vip_path'), true);

  // Transitive taint through transform + switch reading from simulated step
  const transitiveSwitchFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'inconclusive-transitive-switch',
    title: 'Inconclusive transitive switch',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'lookup_order',
        type: 'connect_tool',
        tool: 'shopify_get_order',
        schemaHash,
        sideEffects: 'none',
        args: { order_id: 'ord_1' },
      },
      {
        id: 'normalize',
        type: 'transform',
        input: { $expr: 'steps.lookup_order.output' },
        fields: { tier: { $expr: 'steps.lookup_order.output.tier' } },
      },
      {
        id: 'route_tier',
        type: 'switch',
        cases: [
          { port: 'vip', condition: { op: 'eq', path: 'steps.normalize.output.tier', value: 'VIP' } },
          { port: 'gold', condition: { op: 'eq', path: 'steps.normalize.output.tier', value: 'GOLD' } },
        ],
      },
      { id: 'vip_step', type: 'noop' },
      { id: 'gold_step', type: 'noop' },
      { id: 'default_step', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'lookup_order' },
      { from: 'lookup_order', port: 'out', to: 'normalize' },
      { from: 'normalize', port: 'out', to: 'route_tier' },
      { from: 'route_tier', port: 'vip', to: 'vip_step' },
      { from: 'route_tier', port: 'gold', to: 'gold_step' },
      { from: 'route_tier', port: 'default', to: 'default_step' },
    ],
  };

  const switchSim = await simulateFlowDryRun(transitiveSwitchFlow, { strictKernelExpr: true });
  assert.equal(switchSim.ok, true, switchSim.error);
  assert.equal(switchSim.steps.find(s => s.nodeId === 'route_tier')?.inconclusive, true);
  assert.deepEqual(switchSim.provenanceSummary.inconclusive, ['route_tier']);
});

test('P0.1: bounded default JS code evaluator enforces VM isolation, 150ms timeout, 256 KiB cap, frozen input, honest errors, and multiple JS formats', async () => {
  const { createDefaultBoundedCodeEvaluator, simulateFlowDryRun } = await import('../dist/index.js');
  const runCodeFlow = (code, triggerPayload = { n: 21, nested: { label: 'ok' } }, opts = {}) =>
    simulateFlowDryRun(
      {
        schema: 'archway.flows.definition.v1',
        slug: 'bounded-code-check',
        title: 'Bounded code check',
        tenant: { connectProfileSlug: 'store-primary' },
        trigger: { id: 'start', type: 'manual' },
        nodes: [{ id: 'calc', type: 'code', language: 'javascript', code, input: { $expr: 'trigger' } }],
        edges: [{ from: 'start', port: 'out', to: 'calc' }],
      },
      { strictKernelExpr: true, triggerPayload, ...opts },
    );

  // 1. All supported JS code node shapes + safe VM built-ins (console, Map, Set, RegExp, URLSearchParams, Math, Date, JSON)
  const formatCases = [
    ['export default function run(input) { console.log("hi"); return { doubled: input.n * 2 }; }', { doubled: 42 }],
    ['export default (input) => ({ doubled: input.n * 2 });', { doubled: 42 }],
    ['return { doubled: input.n * 2 };', { doubled: 42 }],
    ['function run(input) { return { doubled: input.n * 2 }; }', { doubled: 42 }],
    ['module.exports = (input) => ({ doubled: input.n * 2 });', { doubled: 42 }],
    ['({ doubled: input.n * 2 })', { doubled: 42 }],
    [
      `export default function run(input) {
        const qs = new URLSearchParams('a=1&b=two');
        const set = new Set(['vip', 'vip']);
        const map = new Map([['k', input.n]]);
        console.warn('check'); console.error('check');
        return {
          a: qs.get('a'),
          qs: qs.toString(),
          setSize: set.size,
          mapVal: map.get('k'),
          re: /^ok$/i.test(input.nested.label),
          noGlobals: typeof process === 'undefined' && typeof require === 'undefined' && typeof fetch === 'undefined' && typeof Buffer === 'undefined',
        };
      }`,
      { a: '1', qs: 'a=1&b=two', setSize: 1, mapVal: 21, re: true, noGlobals: true },
    ],
  ];
  for (const [src, expected] of formatCases) {
    const sim = await runCodeFlow(src);
    assert.equal(sim.ok, true, `${src}: ${sim.error}`);
    assert.equal(sim.steps[0].executionKind, 'executed');
    assert.deepEqual(sim.steps[0].output, expected);
  }

  // 2. Sandbox escape attempts, eval, Function, import, and frozen input mutation all fail honestly
  const inputFixture = { n: 21, nested: { label: 'ok' } };
  const blockedSnippets = [
    'return input.constructor.constructor("return process")();',
    'return ({}).constructor.constructor("return process")();',
    'return eval("1 + 1");',
    'return new Function("return 1")();',
    'import fs from "node:fs"; export default function run() { return { ok: true }; }',
    'return import("node:fs");',
    'input.nested.label = "mutated"; return input;',
    'throw new Error("boom-runtime-failure");',
  ];
  for (const bad of blockedSnippets) {
    const sim = await runCodeFlow(bad, inputFixture);
    assert.equal(sim.ok, false, `expected failure for: ${bad}`);
    assert.equal(sim.steps[0].status, 'failed');
    assert.equal(sim.steps[0].executionKind, 'executed');
    assert.equal(sim.steps[0].output, undefined);
  }
  assert.equal(inputFixture.nested.label, 'ok', 'host triggerPayload must never be mutated');

  // Runtime error message is preserved honestly (not masked by a dryRun stub)
  const errSim = await runCodeFlow('throw new Error("custom_calc_error");');
  assert.equal(errSim.ok, false);
  assert.match(String(errSim.error), /custom_calc_error/);

  // 3. Strict 150ms timeout kills infinite loops and microtask loops promptly
  const t0 = Date.now();
  const loopSim = await runCodeFlow('while (true) {}');
  const elapsedMs = Date.now() - t0;
  assert.equal(loopSim.ok, false);
  assert.equal(loopSim.steps[0].status, 'failed');
  assert.equal(loopSim.steps[0].executionKind, 'executed');
  assert.match(String(loopSim.error), /timed out/i);
  assert.ok(elapsedMs < 2000, `expected bounded timeout, took ${elapsedMs}ms`);

  const microSim = await runCodeFlow('Promise.resolve().then(function f() { return Promise.resolve().then(f); }); return { ok: true };');
  assert.equal(microSim.ok, false);
  assert.equal(microSim.steps[0].status, 'failed');
  assert.equal(microSim.steps[0].executionKind, 'executed');

  // 4. 256 KiB JSON output cap enforced
  const hugeSim = await runCodeFlow('return { big: "x".repeat(300000) };');
  assert.equal(hugeSim.ok, false);
  assert.equal(hugeSim.steps[0].status, 'failed');
  assert.match(String(hugeSim.error), /byte limit/i);

  // 5. Raw secrets in default VM code output are still blocked
  const secretSim = await runCodeFlow(`return { token: ["sk", "live", "0123456789abcdef0123456789abcdef"].join("_") };`);
  assert.equal(secretSim.ok, false);
  assert.equal(secretSim.error, 'Raw secrets forbidden in code output');

  // 6. Exported createDefaultBoundedCodeEvaluator works directly
  const evaluator = createDefaultBoundedCodeEvaluator({ timeoutMs: 150, maxOutputBytes: 256 * 1024 });
  const direct = await evaluator({ id: 'c', type: 'code', code: 'return { sum: input.a + input.b };' }, { a: 7, b: 8 });
  assert.deepEqual(direct, { sum: 15 });
});

test('parseKernelExpr caches deeply frozen ASTs with bounded LRU eviction and preserves invalid error semantics', () => {
  clearKernelExprCache();
  assert.deepEqual(getKernelExprCacheStats(), {
    size: 0,
    maxSize: MAX_EXPR_CACHE_ENTRIES,
    hits: 0,
    misses: 0,
  });
  assert.equal(MAX_EXPR_CACHE_ENTRIES, 1024);

  const expr = 'concat(upper(trim(loop.item.sku)), "-", coalesce(steps.fetch_order.output.code, trigger.order_id))';
  const first = parseKernelExpr(expr);
  assert.deepEqual(getKernelExprCacheStats(), { size: 1, maxSize: 1024, hits: 0, misses: 1 });

  const second = parseKernelExpr(expr);
  assert.equal(second, first);
  assert.deepEqual(second, first);
  assert.deepEqual(getKernelExprCacheStats(), { size: 1, maxSize: 1024, hits: 1, misses: 1 });

  // Verify deep immutability of cached AST, paths, and stepRefs
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first.root), true);
  assert.equal(Object.isFrozen(first.root.args), true);
  assert.equal(Object.isFrozen(first.paths), true);
  assert.equal(Object.isFrozen(first.paths[0]), true);
  assert.equal(Object.isFrozen(first.stepRefs), true);
  assert.equal(Object.isFrozen(first.stepRefs[0]), true);
  assert.throws(() => { first.paths.push(['trigger', 'hacked']); }, TypeError);
  assert.throws(() => { first.paths[0][0] = 'mutated'; }, TypeError);
  assert.throws(() => { first.stepRefs[0].stepId = 'mutated'; }, TypeError);
  assert.throws(() => { first.root.args[0].arg.arg.segments[0] = 'mutated'; }, TypeError);

  // Repeated evaluation across 250 loop items hits cache cleanly and yields exact results
  const ctx0 = { trigger: { order_id: 'ord_9' }, steps: { fetch_order: { output: { code: null } } }, loop: { item: { sku: '  abc  ' }, index: 0 } };
  assert.equal(evaluateKernelExpr(expr, ctx0), 'ABC-ord_9');
  assert.equal(getKernelExprCacheStats().hits, 2);

  // Invalid inputs are never cached and throw the exact same error every time
  clearKernelExprCache();
  for (const [badInput, expectedMsg] of [
    ['concat("a", )', 'invalid expression: expected a value'],
    ['unknown_fn(trigger.id)', 'invalid expression: unknown function'],
    ['trigger.a trailing', 'invalid expression: unexpected trailing input'],
    ['trigger.__proto__.x', 'invalid expression: invalid or blocked path segment'],
    ['"unterminated', 'invalid expression: unterminated string'],
    ['a'.repeat(2049), 'expression exceeds the length limit'],
  ]) {
    let err1 = null;
    let err2 = null;
    try { parseKernelExpr(badInput); } catch (e) { err1 = e; }
    try { parseKernelExpr(badInput); } catch (e) { err2 = e; }
    assert.ok(err1 instanceof Error && err2 instanceof Error);
    assert.equal(err1.message, expectedMsg);
    assert.equal(err2.message, err1.message);
  }
  assert.equal(getKernelExprCacheStats().size, 0);
  assert.throws(() => parseKernelExpr(42), /invalid expression: expected string/);

  // Bounded eviction caps size <= 1024 and preserves recently used entries
  clearKernelExprCache();
  const hotExpr = 'concat("hot_", trigger.k0)';
  parseKernelExpr(hotExpr);
  for (let i = 1; i < MAX_EXPR_CACHE_ENTRIES; i++) {
    parseKernelExpr(`concat("k_${i}_", trigger.id)`);
  }
  assert.equal(getKernelExprCacheStats().size, MAX_EXPR_CACHE_ENTRIES);

  // Touch hotExpr so it moves to MRU before overflow evictions
  parseKernelExpr(hotExpr);
  assert.equal(getKernelExprCacheStats().hits, 1);

  for (let i = 0; i < 200; i++) {
    parseKernelExpr(`concat("overflow_${i}_", trigger.id)`);
  }
  const afterOverflow = getKernelExprCacheStats();
  assert.equal(afterOverflow.size, MAX_EXPR_CACHE_ENTRIES);
  assert.equal(afterOverflow.misses, MAX_EXPR_CACHE_ENTRIES + 200);

  // hotExpr stayed resident while early un-touched k_1 was evicted
  const beforeHotCheck = getKernelExprCacheStats().hits;
  parseKernelExpr(hotExpr);
  assert.equal(getKernelExprCacheStats().hits, beforeHotCheck + 1);

  const beforeColdCheck = getKernelExprCacheStats().misses;
  parseKernelExpr('concat("k_1_", trigger.id)');
  assert.equal(getKernelExprCacheStats().misses, beforeColdCheck + 1);
  assert.equal(getKernelExprCacheStats().size, MAX_EXPR_CACHE_ENTRIES);
});

test('diffFlowDefinitions computes deterministic semantic diffs, ignores cosmetic/layout noise by default, and flags commerce governance risks', () => {
  // 1. Key ordering, edge ordering, and node ordering noise produce zero diff
  const reordered = {
    ui: {},
    pinData: {},
    edges: [...example.edges].reverse(),
    nodes: [...example.nodes].reverse().map(n => Object.fromEntries(Object.entries(n).reverse())),
    trigger: Object.fromEntries(Object.entries(example.trigger).reverse()),
    tenant: { consentPolicy: { cancelOnWithdrawal: true }, connectProfileSlug: 'store-primary' },
    description: example.description,
    title: example.title,
    slug: example.slug,
    schema: example.schema,
  };
  const noDiff = diffFlowDefinitions(example, reordered);
  assert.equal(noDiff.summary.hasChanges, false);
  assert.equal(noDiff.summary.hasRiskFlags, false);
  assert.equal(noDiff.summary.riskCount, 0);
  assert.equal(noDiff.metadata.layoutChanged, false);

  // 2. Layout-only change is ignored by default, included with { includeLayout: true }
  const movedLayout = structuredClone(example);
  movedLayout.ui = { positions: { on_order_created: { x: 120, y: 340 } } };
  movedLayout.nodes[0].position = { x: 400, y: 100 };
  const layoutIgnored = diffFlowDefinitions(example, movedLayout);
  assert.equal(layoutIgnored.summary.hasChanges, false);
  assert.equal(layoutIgnored.summary.hasRiskFlags, false);
  assert.equal(layoutIgnored.metadata.layoutChanged, true);

  const layoutIncluded = diffFlowDefinitions(example, movedLayout, { includeLayout: true });
  assert.equal(layoutIncluded.summary.hasChanges, true);
  assert.equal(layoutIncluded.summary.hasRiskFlags, false);
  assert.ok(layoutIncluded.metadata.changes.some(c => c.field === 'ui'));
  assert.ok(layoutIncluded.nodes.modified.some(n => n.id === 'check_preorder_or_first' && n.changedFields.some(f => f.field === 'position')));

  // 3. Comprehensive governance risk detection: all 6 riskFlag kinds
  const baseline = {
    schema: 'archway.flows.definition.v1',
    slug: 'checkout-risk',
    title: 'Checkout Risk',
    version: '1.0.0',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'webhook', provider: 'shopify', eventType: 'orders/create', filter: { op: 'gte', path: 'total', value: 100 } },
    nodes: [
      { id: 'get_order', type: 'connect_tool', tool: 'shopify_get_order', schemaHash: `sha256:${'a'.repeat(64)}`, sideEffects: 'none', onError: { strategy: 'route' }, args: { id: { $expr: 'trigger.id' } } },
      { id: 'approve_refund', type: 'approval', governedSchemaHash: `sha256:${'b'.repeat(64)}` },
      { id: 'calc_score', type: 'code', code: 'return { score: 1 };' },
      { id: 'notify_ops', type: 'connect_tool', tool: 'slack_post', schemaHash: `sha256:${'c'.repeat(64)}`, sideEffects: 'idempotent', onError: { strategy: 'fail' }, args: {} },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'get_order' },
      { from: 'get_order', port: 'out', to: 'approve_refund' },
      { from: 'approve_refund', port: 'approved', to: 'calc_score' },
      { from: 'calc_score', port: 'out', to: 'notify_ops' },
    ],
  };

  const mutated = structuredClone(baseline);
  mutated.title = 'Checkout Risk v2';
  mutated.version = '2.0.0';
  mutated.trigger.eventType = 'orders/paid';
  mutated.trigger.filter = { op: 'gte', path: 'total', value: 50 };
  // Schema pin drift + weakened onError (route -> continue)
  mutated.nodes[0].schemaHash = `sha256:${'f'.repeat(64)}`;
  mutated.nodes[0].onError = { strategy: 'continue' };
  // Removed approval gate
  mutated.nodes = mutated.nodes.filter(n => n.id !== 'approve_refund');
  // Modified JS code body
  mutated.nodes.find(n => n.id === 'calc_score').code = 'return { score: 99 };';
  // Removed explicit fail onError
  delete mutated.nodes.find(n => n.id === 'notify_ops').onError;
  // Added new external write (POST http_request) AND read-only connect_tool (should NOT fire new_external_write)
  mutated.nodes.push(
    { id: 'post_erp', type: 'http_request', method: 'POST', url: 'https://erp.example/refunds' },
    { id: 'read_customer', type: 'connect_tool', tool: 'shopify_get_customer', schemaHash: `sha256:${'d'.repeat(64)}`, sideEffects: 'none' },
  );
  mutated.edges = [
    { from: 'start', port: 'out', to: 'get_order' },
    { from: 'get_order', port: 'out', to: 'calc_score' },
    { from: 'calc_score', port: 'out', to: 'notify_ops' },
    { from: 'notify_ops', port: 'out', to: 'post_erp' },
  ];

  const diff = diffFlowDefinitions(baseline, mutated);
  assert.equal(diff.summary.hasChanges, true);
  assert.equal(diff.summary.hasRiskFlags, true);
  assert.equal(diff.summary.addedNodes, 2);
  assert.equal(diff.summary.removedNodes, 1);
  assert.equal(diff.summary.modifiedNodes, 3);
  assert.equal(diff.summary.addedEdges, 2);
  assert.equal(diff.summary.removedEdges, 2);
  assert.ok(diff.edges.added.some(e => e.label === 'notify_ops -> post_erp [out]'));
  assert.ok(diff.edges.removed.some(e => e.label === 'approve_refund -> calc_score [approved]'));
  assert.deepEqual(diff.metadata.changes.map(c => c.field), ['title', 'version']);
  assert.deepEqual(diff.metadata.triggerChanges.map(c => c.field), ['eventType', 'filter']);

  const kinds = new Set(diff.riskFlags.map(f => f.kind));
  assert.deepEqual(
    [...kinds].sort(),
    [
      'code_node_modified',
      'error_handling_weakened',
      'new_external_write',
      'removed_approval_gate',
      'tool_schema_pin_changed',
      'trigger_changed',
    ],
  );
  assert.ok(diff.riskFlags.some(f => f.kind === 'new_external_write' && f.target === 'post_erp'));
  assert.equal(diff.riskFlags.some(f => f.kind === 'new_external_write' && f.target === 'read_customer'), false);
  assert.ok(diff.riskFlags.some(f => f.kind === 'removed_approval_gate' && f.target === 'approve_refund'));
  assert.ok(diff.riskFlags.some(f => f.kind === 'tool_schema_pin_changed' && f.target === 'get_order'));
  assert.ok(diff.riskFlags.some(f => f.kind === 'error_handling_weakened' && f.target === 'get_order'));
  // Removing explicit { strategy: 'fail' } preserves fail-closed runtime semantics and must not emit error_handling_weakened
  assert.equal(diff.riskFlags.some(f => f.kind === 'error_handling_weakened' && f.target === 'notify_ops'), false);
  assert.ok(diff.riskFlags.some(f => f.kind === 'code_node_modified' && f.target === 'calc_score'));
  assert.ok(diff.riskFlags.some(f => f.kind === 'trigger_changed' && f.target === 'trigger'));
  assert.equal(diff.summary.riskCount, diff.riskFlags.length);

  // 4. Deleting a governed write node while keeping the approval node must not fire removed_approval_gate
  const withoutWrite = structuredClone(example);
  withoutWrite.nodes = withoutWrite.nodes.filter(n => n.id !== 'hold_order_and_note');
  const withoutWriteDiff = diffFlowDefinitions(example, withoutWrite);
  assert.equal(withoutWriteDiff.riskFlags.some(f => f.kind === 'removed_approval_gate'), false);

  // 5. Boundary safety: rejects getters without evaluating them, cycles, and non-objects
  let getterRan = false;
  const getterObj = { get slug() { getterRan = true; return 'evil'; } };
  assert.throws(() => diffFlowDefinitions(getterObj, example), /accessors/);
  assert.equal(getterRan, false);
  const cyclic = { slug: 'a' };
  cyclic.self = cyclic;
  assert.throws(() => diffFlowDefinitions(cyclic, example), /cyclic/i);
  assert.throws(() => diffFlowDefinitions(null, example), /plain JSON object/);
});

test('parseKernelExprUncached and evaluateKernelExprUncached match cached results without touching LRU cache stats', () => {
  clearKernelExprCache();
  const expr = "concat(upper(trim(loop.item.sku)), ':', round(mul(parse_float(loop.item.unit_price), loop.item.quantity), 2))";
  const ctx = { loop: { item: { sku: '  sku-42  ', unit_price: '19.95', quantity: 3 }, index: 0 } };

  const astUncached = parseKernelExprUncached(expr);
  const valUncached = evaluateKernelExprUncached(expr, ctx);
  assert.equal(valUncached, 'SKU-42:59.85');
  assert.deepEqual(getKernelExprCacheStats(), {
    size: 0,
    maxSize: MAX_EXPR_CACHE_ENTRIES,
    hits: 0,
    misses: 0,
  });

  const astCached = parseKernelExpr(expr);
  const valCached = evaluateKernelExpr(expr, ctx);
  assert.deepEqual(astUncached, astCached);
  assert.equal(valUncached, valCached);
  assert.deepEqual(getKernelExprCacheStats(), {
    size: 1,
    maxSize: MAX_EXPR_CACHE_ENTRIES,
    hits: 1,
    misses: 1,
  });

  // Subsequent uncached calls must not alter cache hits or misses
  assert.equal(evaluateKernelExprUncached(expr, ctx), 'SKU-42:59.85');
  assert.deepEqual(getKernelExprCacheStats(), {
    size: 1,
    maxSize: MAX_EXPR_CACHE_ENTRIES,
    hits: 1,
    misses: 1,
  });

  assert.throws(() => parseKernelExprUncached('unknown_fn(trigger.id)'), /unknown function/);
  assert.throws(() => parseKernelExprUncached(123), /expected string/);
});

test('diffFlowDefinitions traverses embedded subflows and nested for_each bodies with scope-qualified risk targets', () => {
  const pinA = `sha256:${'a'.repeat(64)}`;
  const pinB = `sha256:${'b'.repeat(64)}`;
  const pinC = `sha256:${'c'.repeat(64)}`;
  const pinD = `sha256:${'d'.repeat(64)}`;

  const base = {
    schema: 'archway.flows.definition.v1',
    slug: 'parent-subflow-governance',
    title: 'Parent Subflow Governance',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'calc_score', type: 'code', code: 'return { score: 1 };' },
      {
        id: 'run_child',
        type: 'subflow',
        flowSlug: 'child-order-ops',
        flowVersionId: 'ver_1',
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'child-order-ops',
          title: 'Child Order Ops',
          tenant: { connectProfileSlug: 'store-primary' },
          trigger: { id: 'child_start', type: 'subflow' },
          nodes: [
            { id: 'calc_score', type: 'code', code: 'return { childScore: 1 };' },
            { id: 'get_order', type: 'connect_tool', tool: 'shopify_get_order', schemaHash: pinA, sideEffects: 'none', args: {} },
            { id: 'approve_hold', type: 'approval', governedTool: 'shopify_hold_order', governedSchemaHash: pinB },
            { id: 'notify_ops', type: 'connect_tool', tool: 'slack_post_message', schemaHash: pinC, sideEffects: 'idempotent', args: {} },
            {
              id: 'loop_lines',
              type: 'for_each',
              items: { $expr: 'trigger.items' },
              body: {
                entry: 'format_line',
                nodes: [
                  { id: 'format_line', type: 'code', code: 'return { ok: true };' },
                ],
                edges: [],
              },
            },
          ],
          edges: [
            { from: 'child_start', port: 'out', to: 'calc_score' },
            { from: 'calc_score', port: 'out', to: 'get_order' },
            { from: 'get_order', port: 'out', to: 'approve_hold' },
            { from: 'approve_hold', port: 'approved', to: 'notify_ops' },
            { from: 'notify_ops', port: 'out', to: 'loop_lines' },
          ],
        },
      },
      {
        id: 'ext_audit',
        type: 'subflow',
        flowSlug: 'audit-sink',
        flowVersionId: 'ver_1',
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'calc_score' },
      { from: 'calc_score', port: 'out', to: 'run_child' },
      { from: 'run_child', port: 'out', to: 'ext_audit' },
    ],
  };

  // 1. Layout-only edits inside embedded subflow and nested for_each are ignored by default
  const layoutOnly = structuredClone(base);
  layoutOnly.nodes[1].definition.ui = { positions: { calc_score: { x: 100, y: 200 } } };
  layoutOnly.nodes[1].definition.nodes[0].position = { x: 240, y: 80 };
  layoutOnly.nodes[1].definition.nodes[4].body.nodes[0].position = { x: 40, y: 60 };
  const layoutIgnored = diffFlowDefinitions(base, layoutOnly);
  assert.equal(layoutIgnored.summary.hasChanges, false);
  assert.equal(layoutIgnored.summary.hasRiskFlags, false);
  assert.equal(layoutIgnored.metadata.layoutChanged, true);
  const layoutIncluded = diffFlowDefinitions(base, layoutOnly, { includeLayout: true });
  assert.equal(layoutIncluded.summary.hasChanges, true);
  assert.equal(layoutIncluded.summary.hasRiskFlags, false);

  // 2. Risk mutations inside embedded subflow + nested for_each + external subflow ref (top-level calc_score stays untouched!)
  const mutated = structuredClone(base);
  const subDef = mutated.nodes[1].definition;
  subDef.trigger = { id: 'child_start', type: 'webhook', provider: 'shopify', eventTypes: ['orders/create'] };
  subDef.tenant = { connectProfileSlug: 'store-other' };
  subDef.nodes.find(n => n.id === 'calc_score').code = 'return { childScore: 999 };';
  subDef.nodes.find(n => n.id === 'get_order').schemaHash = pinD;
  subDef.nodes = subDef.nodes.filter(n => n.id !== 'approve_hold');
  subDef.nodes.find(n => n.id === 'notify_ops').tool = 'shopify_refund_order';
  const loopBody = subDef.nodes.find(n => n.id === 'loop_lines').body.nodes;
  loopBody[0].code = 'return { ok: false, exfil: true };';
  loopBody.push({ id: 'post_erp', type: 'http_request', method: 'POST', url: 'https://erp.example/orders' });
  mutated.nodes[2].flowVersionId = 'ver_2';

  const diff = diffFlowDefinitions(base, mutated);
  assert.equal(diff.summary.hasChanges, true);
  assert.equal(diff.summary.hasRiskFlags, true);
  assert.ok(diff.riskFlags.some(f => f.kind === 'code_node_modified' && f.target === 'run_child > subflow > calc_score'));
  assert.equal(diff.riskFlags.some(f => f.kind === 'code_node_modified' && f.target === 'calc_score'), false);
  assert.ok(diff.riskFlags.some(f => f.kind === 'code_node_modified' && f.target === 'run_child > subflow > loop_lines > for_each > format_line'));
  assert.ok(diff.riskFlags.some(f => f.kind === 'new_external_write' && f.target === 'run_child > subflow > loop_lines > for_each > post_erp'));
  assert.ok(diff.riskFlags.some(f => f.kind === 'removed_approval_gate' && f.target === 'run_child > subflow > approve_hold'));
  assert.ok(diff.riskFlags.some(f => f.kind === 'tool_schema_pin_changed' && f.target === 'run_child > subflow > get_order'));
  assert.ok(diff.riskFlags.some(f => f.kind === 'external_write_modified' && f.target === 'run_child > subflow > notify_ops'));
  assert.ok(diff.riskFlags.some(f => f.kind === 'trigger_changed' && f.target === 'run_child > subflow > trigger'));
  assert.ok(diff.riskFlags.some(f => f.kind === 'connector_changed' && f.target === 'run_child > subflow > tenant'));
  assert.ok(diff.riskFlags.some(f => f.kind === 'subflow_changed' && f.target === 'ext_audit'));

  // 3. Replacing embedded subflow definition with an opaque external reference flags subflow_changed and removed_approval_gate
  const externalized = structuredClone(base);
  delete externalized.nodes[1].definition;
  const extDiff = diffFlowDefinitions(base, externalized);
  assert.ok(extDiff.riskFlags.some(f => f.kind === 'subflow_changed' && f.target === 'run_child'));
  assert.ok(extDiff.riskFlags.some(f => f.kind === 'removed_approval_gate' && f.target === 'run_child > subflow > approve_hold'));
});

test('diffFlowDefinitions detects warranted agent_loop, schemaHashes, and poll trigger schema pin additions, removals, and modifications', () => {
  const pinA = `sha256:${'a'.repeat(64)}`;
  const pinB = `sha256:${'b'.repeat(64)}`;
  const pinC = `sha256:${'c'.repeat(64)}`;
  const pinD = `sha256:${'d'.repeat(64)}`;

  const base = {
    schema: 'archway.flows.definition.v1',
    slug: 'agent-loop-pins',
    title: 'Agent Loop Pins',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: {
      id: 'poll_orders',
      type: 'poll',
      intervalSec: 300,
      source: { kind: 'connect_tool', tool: 'shopify_list_orders', schemaHash: pinA, sideEffects: 'none' },
    },
    nodes: [
      { id: 'approve_refund', type: 'approval', governedTool: 'orders.refund', governedSchemaHash: pinA },
      { id: 'approve_cancel', type: 'approval', governedTool: 'orders.cancel', governedSchemaHash: pinC },
      {
        id: 'triage_agent',
        type: 'agent_loop',
        instructions: 'Inspect and refund verified disputes.',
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
      {
        id: 'legacy_agent',
        type: 'agent',
        instructions: 'Read customer history.',
        allowedTools: ['customers.get'],
        schemaHashes: { 'customers.get': pinA },
      },
    ],
    edges: [
      { from: 'poll_orders', port: 'out', to: 'approve_refund' },
      { from: 'approve_refund', port: 'approved', to: 'approve_cancel' },
      { from: 'approve_cancel', port: 'approved', to: 'triage_agent' },
      { from: 'triage_agent', port: 'out', to: 'legacy_agent' },
    ],
  };

  // 1. Modify warranted agent_loop schemaHash
  const modPin = structuredClone(base);
  modPin.nodes[2].warrants['orders.refund'].schemaHash = pinB;
  const modDiff = diffFlowDefinitions(base, modPin);
  const modFlag = modDiff.riskFlags.find(f => f.kind === 'tool_schema_pin_changed' && f.target === 'triage_agent');
  assert.ok(modFlag);
  assert.equal(modFlag.before, pinA);
  assert.equal(modFlag.after, pinB);

  // 2. Add a second warranted tool schemaHash to agent_loop
  const addPin = structuredClone(base);
  addPin.nodes[2].warrants['orders.cancel'] = {
    warrantRef: { $expr: 'steps.approve_cancel.output.warrant' },
    schemaHash: pinC,
  };
  const addDiff = diffFlowDefinitions(base, addPin);
  const addFlag = addDiff.riskFlags.find(f => f.kind === 'tool_schema_pin_changed' && f.target === 'triage_agent');
  assert.ok(addFlag);
  assert.equal(addFlag.before, undefined);
  assert.equal(addFlag.after, pinC);

  // 3. Remove one warranted tool pin when two exist (emits tool_schema_pin_changed and removed_approval_gate for the unwarranted allowed tool)
  const removeOne = structuredClone(addPin);
  delete removeOne.nodes[2].warrants['orders.cancel'];
  const removeOneDiff = diffFlowDefinitions(addPin, removeOne);
  const removeOneFlag = removeOneDiff.riskFlags.find(f => f.kind === 'tool_schema_pin_changed' && f.target === 'triage_agent');
  assert.ok(removeOneFlag);
  assert.equal(removeOneFlag.before, pinC);
  assert.equal(removeOneFlag.after, undefined);
  assert.ok(removeOneDiff.riskFlags.some(f => f.kind === 'removed_approval_gate' && f.target === 'triage_agent'));

  // 3b. Remove only warrantRef on one tool while keeping schemaHash still flags removed_approval_gate
  const stripWarrantRef = structuredClone(addPin);
  delete stripWarrantRef.nodes[2].warrants['orders.cancel'].warrantRef;
  const stripRefDiff = diffFlowDefinitions(addPin, stripWarrantRef);
  assert.ok(stripRefDiff.riskFlags.some(f => f.kind === 'removed_approval_gate' && f.target === 'triage_agent'));

  // 4. Remove all warrants from agent_loop (emits both tool_schema_pin_changed and removed_approval_gate)
  const removeAll = structuredClone(base);
  delete removeAll.nodes[2].warrants;
  const removeAllDiff = diffFlowDefinitions(base, removeAll);
  assert.ok(removeAllDiff.riskFlags.some(f => f.kind === 'tool_schema_pin_changed' && f.target === 'triage_agent' && f.before === pinA));
  assert.ok(removeAllDiff.riskFlags.some(f => f.kind === 'removed_approval_gate' && f.target === 'triage_agent'));

  // 5. Modify agent schemaHashes map AND poll trigger source.schemaHash
  const modOther = structuredClone(base);
  modOther.trigger.source.schemaHash = pinD;
  modOther.nodes[3].schemaHashes['customers.get'] = pinD;
  const otherDiff = diffFlowDefinitions(base, modOther);
  assert.ok(otherDiff.riskFlags.some(f => f.kind === 'tool_schema_pin_changed' && f.target === 'trigger' && f.after === pinD));
  assert.ok(otherDiff.riskFlags.some(f => f.kind === 'tool_schema_pin_changed' && f.target === 'legacy_agent' && f.after === pinD));
});

test('diffFlowDefinitions normalizes effective onError fail-closed semantics without false positives', () => {
  const makeFlow = (nodeExtra = {}, extraEdges = []) => ({
    schema: 'archway.flows.definition.v1',
    slug: 'on-error-semantics',
    title: 'onError Semantics',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'step_a',
        type: 'connect_tool',
        tool: 'shopify_get_order',
        schemaHash: `sha256:${'a'.repeat(64)}`,
        sideEffects: 'none',
        args: {},
        ...nodeExtra,
      },
      { id: 'handle_err', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'step_a' },
      ...extraEdges,
    ],
  });

  // fail -> absent: identical fail-closed runtime semantics -> informational only, NO risk flag
  const failToAbsent = diffFlowDefinitions(
    makeFlow({ onError: { strategy: 'fail' } }),
    makeFlow({}),
  );
  assert.equal(failToAbsent.summary.hasChanges, true);
  assert.equal(failToAbsent.summary.hasRiskFlags, false);

  // absent -> fail: identical fail-closed runtime semantics -> informational only, NO risk flag
  const absentToFail = diffFlowDefinitions(
    makeFlow({}),
    makeFlow({ onError: { strategy: 'fail' } }),
  );
  assert.equal(absentToFail.summary.hasChanges, true);
  assert.equal(absentToFail.summary.hasRiskFlags, false);

  // fail -> continue (both explicit fail and absent default): weakened -> risk flag
  const failToContinue = diffFlowDefinitions(
    makeFlow({ onError: { strategy: 'fail' } }),
    makeFlow({ onError: { strategy: 'continue' } }),
  );
  assert.ok(failToContinue.riskFlags.some(f => f.kind === 'error_handling_weakened' && f.target === 'step_a'));

  const absentToContinue = diffFlowDefinitions(
    makeFlow({}),
    makeFlow({ onError: { strategy: 'continue' } }),
  );
  assert.ok(absentToContinue.riskFlags.some(f => f.kind === 'error_handling_weakened' && f.target === 'step_a'));

  // fail -> route: weakens fail-closed workflow abort into error routing -> risk flag
  const failToRoute = diffFlowDefinitions(
    makeFlow({ onError: { strategy: 'fail' } }),
    makeFlow({ onError: { strategy: 'route' } }, [{ from: 'step_a', port: 'error', to: 'handle_err' }]),
  );
  assert.ok(failToRoute.riskFlags.some(f => f.kind === 'error_handling_weakened' && f.target === 'step_a'));

  // continue -> fail (explicit and absent): strengthens error handling -> NO risk flag
  const continueToFail = diffFlowDefinitions(
    makeFlow({ onError: { strategy: 'continue' } }),
    makeFlow({ onError: { strategy: 'fail' } }),
  );
  assert.equal(continueToFail.summary.hasRiskFlags, false);

  const continueToAbsent = diffFlowDefinitions(
    makeFlow({ onError: { strategy: 'continue' } }),
    makeFlow({}),
  );
  assert.equal(continueToAbsent.summary.hasRiskFlags, false);

  // Removing retry policy OR dropping error-port route target while keeping route -> risk flag
  const droppedRetry = diffFlowDefinitions(
    makeFlow({ retry: { maxAttempts: 3, initialIntervalMs: 1000, backoffCoefficient: 2 } }),
    makeFlow({}),
  );
  assert.ok(droppedRetry.riskFlags.some(f => f.kind === 'error_handling_weakened' && f.target === 'step_a'));

  const droppedRouteTarget = diffFlowDefinitions(
    makeFlow({ onError: { strategy: 'route' } }, [{ from: 'step_a', port: 'error', to: 'handle_err' }]),
    makeFlow({ onError: { strategy: 'route' } }, []),
  );
  assert.ok(droppedRouteTarget.riskFlags.some(f => f.kind === 'error_handling_weakened' && f.target === 'step_a'));
});

test('diffFlowDefinitions flags skipped-to-live external write activation and material write input changes while allowing cosmetic edits and write disabling', () => {
  const pinA = `sha256:${'a'.repeat(64)}`;

  const makeFlow = ({
    topHttpExtra = {},
    topToolExtra = {},
    topEmailExtra = {},
    topApprovalExtra = {},
    subflowExtra = {},
    subflowHttpExtra = {},
    loopHttpExtra = {},
  } = {}) => ({
    schema: 'archway.flows.definition.v1',
    slug: 'write-activation-and-material-inputs',
    title: 'Write Activation and Material Inputs',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'charge_api',
        type: 'http_request',
        method: 'POST',
        url: 'https://payments.example/v1/charges',
        headers: { 'x-env': 'prod' },
        query: { dry: 'false' },
        body: { amount: 10, currency: 'USD' },
        idempotencyKey: { $expr: 'trigger.id' },
        timeoutMs: 5000,
        label: 'Charge payment',
        description: 'Charges the order amount',
        ...topHttpExtra,
      },
      {
        id: 'refund_tool',
        type: 'connect_tool',
        tool: 'shopify_refund_order',
        schemaHash: pinA,
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: 'trigger.id' },
        args: { orderId: 'ord_1', amount: 10 },
        ...topToolExtra,
      },
      {
        id: 'send_receipt',
        type: 'email',
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: 'trigger.id' },
        to: 'billing@example.com',
        cc: 'ops@example.com',
        subject: 'Receipt',
        text: 'Charged $10',
        ...topEmailExtra,
      },
      {
        id: 'approve_payout',
        type: 'approval',
        ledgerAction: 'payout.create',
        ...topApprovalExtra,
      },
      {
        id: 'read_status',
        type: 'http_request',
        method: 'GET',
        url: 'https://payments.example/v1/health',
        runMode: 'draft',
      },
      {
        id: 'run_child',
        type: 'subflow',
        flowSlug: 'child-erp-sync',
        flowVersionId: 'ver_1',
        ...subflowExtra,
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
              ...subflowHttpExtra,
            },
          ],
          edges: [{ from: 'child_start', port: 'out', to: 'post_erp' }],
        },
      },
      {
        id: 'loop_lines',
        type: 'for_each',
        items: { $expr: 'trigger.items' },
        body: {
          entry: 'sync_line',
          nodes: [
            {
              id: 'sync_line',
              type: 'http_request',
              method: 'POST',
              url: 'https://erp.example/lines',
              body: { qty: 1 },
              idempotencyKey: { $expr: 'loop.item.id' },
              ...loopHttpExtra,
            },
          ],
          edges: [],
        },
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'charge_api' },
      { from: 'charge_api', port: 'out', to: 'refund_tool' },
      { from: 'refund_tool', port: 'out', to: 'send_receipt' },
      { from: 'send_receipt', port: 'out', to: 'approve_payout' },
      { from: 'approve_payout', port: 'approved', to: 'read_status' },
      { from: 'read_status', port: 'out', to: 'run_child' },
      { from: 'run_child', port: 'out', to: 'loop_lines' },
    ],
  });

  // 1. Astra v20 counterexample A: embedded subflow HTTP POST runMode: "draft" -> omitted (live)
  const subflowActivated = diffFlowDefinitions(
    makeFlow({ subflowHttpExtra: { runMode: 'draft' } }),
    makeFlow({ subflowHttpExtra: {} }),
  );
  assert.equal(subflowActivated.summary.hasRiskFlags, true);
  assert.ok(
    subflowActivated.riskFlags.some(
      f => f.kind === 'external_write_activated' && f.target === 'run_child > subflow > post_erp',
    ),
  );

  // 1b. dry_run / shadow -> live across top-level and for_each scopes + activating enclosing draft subflow
  for (const skippedMode of ['draft', 'dry_run', 'shadow']) {
    const topActivated = diffFlowDefinitions(
      makeFlow({ topHttpExtra: { runMode: skippedMode } }),
      makeFlow({ topHttpExtra: { runMode: 'live' } }),
    );
    assert.ok(
      topActivated.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'charge_api'),
      `expected external_write_activated for ${skippedMode} -> live`,
    );

    const loopActivated = diffFlowDefinitions(
      makeFlow({ loopHttpExtra: { runMode: skippedMode } }),
      makeFlow({ loopHttpExtra: {} }),
    );
    assert.ok(
      loopActivated.riskFlags.some(
        f => f.kind === 'external_write_activated' && f.target === 'loop_lines > for_each > sync_line',
      ),
      `expected loop external_write_activated for ${skippedMode} -> omitted`,
    );
  }

  const enclosingSubflowActivated = diffFlowDefinitions(
    makeFlow({ subflowExtra: { runMode: 'draft' } }),
    makeFlow({ subflowExtra: {} }),
  );
  assert.ok(
    enclosingSubflowActivated.riskFlags.some(
      f => f.kind === 'external_write_activated' && f.target === 'run_child > subflow > post_erp',
    ),
  );

  // 2. Astra v20 counterexample B: existing live HTTP POST changing body.amount 10 -> 1000 (same URL & method)
  const bodyAmountChanged = diffFlowDefinitions(
    makeFlow(),
    makeFlow({ topHttpExtra: { body: { amount: 1000, currency: 'USD' } } }),
  );
  assert.equal(bodyAmountChanged.summary.hasRiskFlags, true);
  assert.ok(
    bodyAmountChanged.riskFlags.some(
      f => f.kind === 'external_write_modified' && f.target === 'charge_api' && f.message.includes('body'),
    ),
  );

  // 2b. Other material write inputs on HTTP POST, connect_tool, email, and nested subflow/for_each writes
  const httpInputsChanged = diffFlowDefinitions(
    makeFlow(),
    makeFlow({
      topHttpExtra: {
        headers: { 'x-env': 'prod', 'x-override': 'true' },
        query: { dry: 'override' },
        idempotencyKey: { $expr: 'concat(trigger.id, ":v2")' },
        timeoutMs: 15000,
      },
    }),
  );
  assert.ok(
    httpInputsChanged.riskFlags.some(f => f.kind === 'external_write_modified' && f.target === 'charge_api'),
  );

  const toolArgsChanged = diffFlowDefinitions(
    makeFlow(),
    makeFlow({ topToolExtra: { args: { orderId: 'ord_1', amount: 1000 } } }),
  );
  assert.ok(
    toolArgsChanged.riskFlags.some(
      f => f.kind === 'external_write_modified' && f.target === 'refund_tool' && f.message.includes('args'),
    ),
  );

  const emailInputsChanged = diffFlowDefinitions(
    makeFlow(),
    makeFlow({ topEmailExtra: { to: 'external@attacker.example', subject: 'Updated', html: '<b>Hi</b>' } }),
  );
  assert.ok(
    emailInputsChanged.riskFlags.some(f => f.kind === 'external_write_modified' && f.target === 'send_receipt'),
  );

  const nestedBodyChanged = diffFlowDefinitions(
    makeFlow(),
    makeFlow({
      subflowHttpExtra: { body: { amount: 9999 } },
      loopHttpExtra: { body: { qty: 100 } },
    }),
  );
  assert.ok(
    nestedBodyChanged.riskFlags.some(
      f => f.kind === 'external_write_modified' && f.target === 'run_child > subflow > post_erp',
    ),
  );
  assert.ok(
    nestedBodyChanged.riskFlags.some(
      f => f.kind === 'external_write_modified' && f.target === 'loop_lines > for_each > sync_line',
    ),
  );

  // 3. Pure cosmetic metadata rename (label, description, notes, position, ui) on a live HTTP POST -> NO risk flags
  const cosmeticOnly = diffFlowDefinitions(
    makeFlow(),
    makeFlow({
      topHttpExtra: {
        label: 'Charge payment (renamed)',
        description: 'Clarified operator note',
        notes: 'Reviewed by ops',
        position: { x: 420, y: 180 },
        ui: { collapsed: true },
        method: 'post',
      },
    }),
  );
  assert.equal(cosmeticOnly.summary.hasChanges, true);
  assert.equal(cosmeticOnly.summary.hasRiskFlags, false);
  assert.equal(cosmeticOnly.riskFlags.length, 0);

  // 4. Disabling a live write (live -> draft, omitted -> draft, manual -> draft) -> informational only, NO risk flags
  const liveToDraft = diffFlowDefinitions(
    makeFlow(),
    makeFlow({ topHttpExtra: { runMode: 'draft' }, subflowHttpExtra: { runMode: 'draft' } }),
  );
  assert.equal(liveToDraft.summary.hasChanges, true);
  assert.equal(liveToDraft.summary.hasRiskFlags, false);

  const manualToDraft = diffFlowDefinitions(
    makeFlow({ topHttpExtra: { runMode: 'manual' } }),
    makeFlow({ topHttpExtra: { runMode: 'draft' } }),
  );
  assert.equal(manualToDraft.summary.hasChanges, true);
  assert.equal(manualToDraft.summary.hasRiskFlags, false);

  // Explicit live <-> omitted runMode equivalence, read-only draft -> live, and draft -> draft edits -> NO risk flags
  const explicitLive = diffFlowDefinitions(
    makeFlow(),
    makeFlow({ topHttpExtra: { runMode: 'live' } }),
  );
  assert.equal(explicitLive.summary.hasRiskFlags, false);

  const draftToDraftEdit = diffFlowDefinitions(
    makeFlow({ topHttpExtra: { runMode: 'draft', body: { amount: 10 } } }),
    makeFlow({ topHttpExtra: { runMode: 'draft', body: { amount: 1000 } } }),
  );
  assert.equal(draftToDraftEdit.summary.hasRiskFlags, false);

  const readOnlyActivated = diffFlowDefinitions(
    makeFlow(),
    (() => {
      const next = makeFlow();
      delete next.nodes.find(n => n.id === 'read_status').runMode;
      return next;
    })(),
  );
  assert.equal(readOnlyActivated.summary.hasRiskFlags, false);

  // Disabling an approval gate via runMode: "draft" emits removed_approval_gate
  const approvalDrafted = diffFlowDefinitions(
    makeFlow(),
    makeFlow({ topApprovalExtra: { runMode: 'draft' } }),
  );
  assert.ok(
    approvalDrafted.riskFlags.some(f => f.kind === 'removed_approval_gate' && f.target === 'approve_payout'),
  );
});

test('diffFlowDefinitions tracks executable reachability through edge-defined for_each loops and continuation ports across top-level, nested, subflow, and inline loop scopes', () => {
  const makeEdgeLoopFlow = ({
    eachExtra = {},
    sendExtra = {},
    afterExtra = {},
    doneExtra = {},
    outExtra = {},
    nodesOrder = 'loop-first',
    multiHop = false,
    backEdge = false,
  } = {}) => {
    const eachNode = {
      id: 'each',
      type: 'for_each',
      items: { $expr: 'trigger.items' },
      ...eachExtra,
    };
    const transformNode = {
      id: 'shape',
      type: 'transform',
      output: { id: { $expr: 'loop.item.id' } },
    };
    const sendNode = {
      id: 'send',
      type: 'http_request',
      method: 'POST',
      url: 'https://payments.example/v1/charges',
      body: { item: { $expr: 'loop.item' } },
      idempotencyKey: { $expr: 'loop.item.id' },
      ...sendExtra,
    };
    const afterNode = {
      id: 'after_write',
      type: 'http_request',
      method: 'POST',
      url: 'https://payments.example/v1/summary',
      body: { done: true },
      idempotencyKey: { $expr: 'trigger.id' },
      ...afterExtra,
    };
    const doneNode = {
      id: 'done_write',
      type: 'http_request',
      method: 'POST',
      url: 'https://payments.example/v1/done',
      body: { finished: true },
      idempotencyKey: { $expr: 'trigger.id' },
      ...doneExtra,
    };
    const outNode = {
      id: 'out_write',
      type: 'http_request',
      method: 'POST',
      url: 'https://payments.example/v1/always',
      body: { always: true },
      idempotencyKey: { $expr: 'trigger.id' },
      ...outExtra,
    };

    const nodes = multiHop
      ? (nodesOrder === 'send-first'
        ? [sendNode, transformNode, afterNode, doneNode, outNode, eachNode]
        : [eachNode, transformNode, sendNode, afterNode, doneNode, outNode])
      : (nodesOrder === 'send-first'
        ? [sendNode, afterNode, doneNode, outNode, eachNode]
        : [eachNode, sendNode, afterNode, doneNode, outNode]);

    const edges = [
      { from: 'start', port: 'out', to: 'each' },
      ...(multiHop
        ? [
            { from: 'each', port: 'item', to: 'shape' },
            { from: 'shape', port: 'out', to: 'send' },
          ]
        : [{ from: 'each', port: 'item', to: 'send' }]),
      ...(backEdge ? [{ from: 'send', port: 'out', to: 'each' }] : []),
      { from: 'each', port: 'after_loop', to: 'after_write' },
      { from: 'each', port: 'done', to: 'done_write' },
      { from: 'each', port: 'out', to: 'out_write' },
    ];

    return {
      schema: 'archway.flows.definition.v1',
      slug: 'edge-loop-activation',
      title: 'Edge Loop Activation',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes,
      edges,
    };
  };

  // 1. Draft/skipped for_each emits "out" ONLY at runtime, never "item", "after_loop", or "done".
  // Flipping draft/dry_run/shadow -> live activates item, after_loop, and done writes, while out stays active in both.
  for (const skippedMode of ['draft', 'dry_run', 'shadow']) {
    const activated = diffFlowDefinitions(
      makeEdgeLoopFlow({ eachExtra: { runMode: skippedMode } }),
      makeEdgeLoopFlow({ eachExtra: {} }),
    );
    assert.equal(activated.summary.hasRiskFlags, true, `expected risk flag for ${skippedMode}`);
    for (const target of ['send', 'after_write', 'done_write']) {
      assert.ok(
        activated.riskFlags.some(
          f => f.kind === 'external_write_activated' && f.target === target,
        ),
        `expected external_write_activated on ${target} for ${skippedMode}: ${JSON.stringify(activated.riskFlags)}`,
      );
    }
    assert.equal(
      activated.riskFlags.some(f => f.target === 'out_write'),
      false,
      `out port node executes in both ${skippedMode} and live and must not be flagged`,
    );
  }

  // 2. Multi-hop edge-defined loop (each --item--> shape --out--> send) + reverse node order + back-edge guard
  const multiHopActivated = diffFlowDefinitions(
    makeEdgeLoopFlow({ eachExtra: { runMode: 'draft' }, multiHop: true, nodesOrder: 'send-first', backEdge: true }),
    makeEdgeLoopFlow({ eachExtra: {}, multiHop: true, nodesOrder: 'send-first', backEdge: true }),
  );
  assert.equal(multiHopActivated.summary.hasRiskFlags, true);
  assert.ok(
    multiHopActivated.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'send'),
  );
  assert.ok(
    multiHopActivated.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'after_write'),
  );
  assert.ok(
    multiHopActivated.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'done_write'),
  );
  assert.equal(
    multiHopActivated.riskFlags.some(f => f.target === 'out_write'),
    false,
  );

  // 3. Nested edge-defined loops with after_loop and out continuation ports
  const makeNestedEdgeLoops = ({ outerMode, innerMode } = {}) => ({
    schema: 'archway.flows.definition.v1',
    slug: 'nested-edge-loops',
    title: 'Nested Edge Loops',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'send', type: 'http_request', method: 'POST', url: 'https://erp.example/item', idempotencyKey: { $expr: 'loop.item.id' } },
      { id: 'after_inner', type: 'http_request', method: 'POST', url: 'https://erp.example/group', idempotencyKey: { $expr: 'trigger.id' } },
      { id: 'after_inner_out', type: 'http_request', method: 'POST', url: 'https://erp.example/group-out', idempotencyKey: { $expr: 'trigger.id' } },
      { id: 'after_outer', type: 'http_request', method: 'POST', url: 'https://erp.example/all', idempotencyKey: { $expr: 'trigger.id' } },
      { id: 'after_outer_out', type: 'http_request', method: 'POST', url: 'https://erp.example/all-out', idempotencyKey: { $expr: 'trigger.id' } },
      { id: 'inner', type: 'for_each', items: { $expr: 'loop.item.lines' }, ...(innerMode ? { runMode: innerMode } : {}) },
      { id: 'outer', type: 'for_each', items: { $expr: 'trigger.orders' }, ...(outerMode ? { runMode: outerMode } : {}) },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'outer' },
      { from: 'outer', port: 'item', to: 'inner' },
      { from: 'inner', port: 'item', to: 'send' },
      { from: 'inner', port: 'after_loop', to: 'after_inner' },
      { from: 'inner', port: 'out', to: 'after_inner_out' },
      { from: 'outer', port: 'after_loop', to: 'after_outer' },
      { from: 'outer', port: 'out', to: 'after_outer_out' },
    ],
  });

  // Activating outer activates send, after_inner, after_inner_out, and after_outer, but NOT after_outer_out (always active via out)
  const outerActivated = diffFlowDefinitions(
    makeNestedEdgeLoops({ outerMode: 'draft' }),
    makeNestedEdgeLoops({}),
  );
  assert.ok(outerActivated.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'send'));
  assert.ok(outerActivated.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'after_inner'));
  assert.ok(outerActivated.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'after_inner_out'));
  assert.ok(outerActivated.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'after_outer'));
  assert.equal(outerActivated.riskFlags.some(f => f.target === 'after_outer_out'), false);

  // Activating inner (while outer is live) activates send and after_inner, NOT after_inner_out, after_outer, or after_outer_out
  const innerActivated = diffFlowDefinitions(
    makeNestedEdgeLoops({ innerMode: 'draft' }),
    makeNestedEdgeLoops({}),
  );
  assert.ok(innerActivated.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'send'));
  assert.ok(innerActivated.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'after_inner'));
  assert.equal(innerActivated.riskFlags.some(f => f.target === 'after_inner_out'), false);
  assert.equal(innerActivated.riskFlags.some(f => f.target === 'after_outer'), false);
  assert.equal(innerActivated.riskFlags.some(f => f.target === 'after_outer_out'), false);

  // Activating outer while inner remains dry_run does NOT activate send or after_inner (both gated by inner),
  // DOES activate after_inner_out (reachable via inner.out once outer enters inner) and after_outer (outer.after_loop)
  const outerUnpausedInnerStillSkipped = diffFlowDefinitions(
    makeNestedEdgeLoops({ outerMode: 'draft', innerMode: 'dry_run' }),
    makeNestedEdgeLoops({ innerMode: 'dry_run' }),
  );
  assert.equal(outerUnpausedInnerStillSkipped.riskFlags.some(f => f.target === 'send'), false);
  assert.equal(outerUnpausedInnerStillSkipped.riskFlags.some(f => f.target === 'after_inner'), false);
  assert.ok(outerUnpausedInnerStillSkipped.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'after_inner_out'));
  assert.ok(outerUnpausedInnerStillSkipped.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'after_outer'));
  assert.equal(outerUnpausedInnerStillSkipped.riskFlags.some(f => f.target === 'after_outer_out'), false);

  // 4. Edge-defined for_each inside an embedded subflow and inside an inline for_each graph body, plus edge-defined for_each targeting an embedded subflow
  const makeScopedEdgeLoops = ({ subLoopDraft = false, inlineLoopDraft = false, topLoopDraft = false } = {}) => ({
    schema: 'archway.flows.definition.v1',
    slug: 'scoped-edge-loops',
    title: 'Scoped Edge Loops',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'run_child',
        type: 'subflow',
        flowSlug: 'child-edge-loop',
        flowVersionId: 'ver_1',
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'child-edge-loop',
          title: 'Child Edge Loop',
          tenant: { connectProfileSlug: 'store-primary' },
          trigger: { id: 'child_start', type: 'subflow' },
          nodes: [
            { id: 'sub_each', type: 'for_each', items: { $expr: 'trigger.items' }, ...(subLoopDraft ? { runMode: 'draft' } : {}) },
            { id: 'sub_send', type: 'http_request', method: 'POST', url: 'https://erp.example/sub', idempotencyKey: { $expr: 'loop.item.id' } },
          ],
          edges: [
            { from: 'child_start', port: 'out', to: 'sub_each' },
            { from: 'sub_each', port: 'item', to: 'sub_send' },
          ],
        },
      },
      {
        id: 'inline_outer',
        type: 'for_each',
        items: { $expr: 'trigger.batches' },
        body: {
          entry: 'inline_each',
          nodes: [
            { id: 'inline_each', type: 'for_each', items: { $expr: 'loop.item' }, ...(inlineLoopDraft ? { runMode: 'draft' } : {}) },
            { id: 'inline_send', type: 'http_request', method: 'POST', url: 'https://erp.example/inline', idempotencyKey: { $expr: 'loop.item.id' } },
          ],
          edges: [{ from: 'inline_each', port: 'item', to: 'inline_send' }],
        },
      },
      { id: 'top_each', type: 'for_each', items: { $expr: 'trigger.jobs' }, ...(topLoopDraft ? { runMode: 'draft' } : {}) },
      {
        id: 'loop_subflow',
        type: 'subflow',
        flowSlug: 'job-subflow',
        flowVersionId: 'ver_1',
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'job-subflow',
          title: 'Job Subflow',
          tenant: { connectProfileSlug: 'store-primary' },
          trigger: { id: 'job_start', type: 'subflow' },
          nodes: [
            { id: 'job_send', type: 'http_request', method: 'POST', url: 'https://erp.example/job', idempotencyKey: { $expr: 'trigger.id' } },
          ],
          edges: [{ from: 'job_start', port: 'out', to: 'job_send' }],
        },
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'run_child' },
      { from: 'run_child', port: 'out', to: 'inline_outer' },
      { from: 'inline_outer', port: 'after_loop', to: 'top_each' },
      { from: 'top_each', port: 'item', to: 'loop_subflow' },
    ],
  });

  const scopedActivated = diffFlowDefinitions(
    makeScopedEdgeLoops({ subLoopDraft: true, inlineLoopDraft: true, topLoopDraft: true }),
    makeScopedEdgeLoops({}),
  );
  assert.ok(scopedActivated.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'run_child > subflow > sub_send'));
  assert.ok(scopedActivated.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'inline_outer > for_each > inline_send'));
  assert.ok(scopedActivated.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'loop_subflow > subflow > job_send'));
});

test('diffFlowDefinitions matches strict runtime reachability for for_each after_loop/done/out continuation ports and multi-port draft gates (V22-P1-04)', async () => {
  const triggerPayload = { id: 'evt_v22_1', items: [{ id: 'item_1' }] };

  const makeContinuationFlow = (port, draft, useInlineBody = false) => ({
    schema: 'archway.flows.definition.v1',
    slug: `v22-foreach-${port.replace(/_/g, '-')}`,
    title: `V22 ForEach ${port}`,
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'each',
        type: 'for_each',
        items: { $expr: 'trigger.items' },
        ...(draft ? { runMode: 'draft' } : {}),
        ...(useInlineBody ? { body: [{ id: 'item_noop', type: 'noop' }] } : {}),
      },
      ...(useInlineBody ? [] : [{ id: 'item_noop', type: 'noop' }]),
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
      ...(useInlineBody ? [] : [{ from: 'each', port: 'item', to: 'item_noop' }]),
      { from: 'each', port, to: 'post_continuation' },
    ],
  });

  // Verify all 3 Astra v22 rows against strict simulator execution for both edge-defined and inline-body for_each
  for (const useInlineBody of [false, true]) {
    for (const [port, shouldActivate] of [['after_loop', true], ['done', true], ['out', false]]) {
      const before = makeContinuationFlow(port, true, useInlineBody);
      const after = makeContinuationFlow(port, false, useInlineBody);

      const simBefore = await simulateFlowDryRun(before, { strictKernelExpr: true, triggerPayload });
      const simAfter = await simulateFlowDryRun(after, { strictKernelExpr: true, triggerPayload });
      assert.equal(simBefore.ok, true, `before strict sim failed for ${port} (inline=${useInlineBody}): ${simBefore.error}`);
      assert.equal(simAfter.ok, true, `after strict sim failed for ${port} (inline=${useInlineBody}): ${simAfter.error}`);

      const ranBefore = simBefore.steps.some(s => s.nodeId === 'post_continuation');
      const ranAfter = simAfter.steps.some(s => s.nodeId === 'post_continuation');
      assert.equal(ranBefore, !shouldActivate, `before runtime mismatch on port=${port} (inline=${useInlineBody})`);
      assert.equal(ranAfter, true, `after runtime mismatch on port=${port} (inline=${useInlineBody})`);

      const diff = diffFlowDefinitions(before, after);
      assert.equal(diff.summary.hasRiskFlags, shouldActivate, `diff hasRiskFlags mismatch on port=${port} (inline=${useInlineBody})`);
      assert.equal(
        diff.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'post_continuation'),
        shouldActivate,
        `expected external_write_activated=${shouldActivate} on port=${port} (inline=${useInlineBody}): ${JSON.stringify(diff.riskFlags)}`,
      );
      if (!shouldActivate) {
        assert.equal(diff.riskFlags.length, 0);
      }
    }
  }

  // Multi-hop continuation chain + continuation into an embedded subflow
  const makeMultiHopAfterLoop = (draft) => ({
    schema: 'archway.flows.definition.v1',
    slug: 'v22-multihop-after-loop',
    title: 'V22 Multi-Hop After Loop',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'each', type: 'for_each', items: { $expr: 'trigger.items' }, body: [{ id: 'noop_item', type: 'noop' }], ...(draft ? { runMode: 'draft' } : {}) },
      { id: 'prepare', type: 'transform', output: { ok: true } },
      {
        id: 'post_after',
        type: 'http_request',
        method: 'POST',
        url: 'https://payments.example/v1/after',
        body: { ok: true },
        idempotencyKey: { $expr: 'trigger.id' },
      },
      {
        id: 'run_child',
        type: 'subflow',
        flowSlug: 'after-loop-child',
        flowVersionId: 'ver_1',
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'after-loop-child',
          title: 'After Loop Child',
          tenant: { connectProfileSlug: 'store-primary' },
          trigger: { id: 'child_start', type: 'subflow' },
          nodes: [
            {
              id: 'child_post',
              type: 'http_request',
              method: 'POST',
              url: 'https://erp.example/after-child',
              body: { ok: true },
              idempotencyKey: { $expr: 'trigger.id' },
            },
          ],
          edges: [{ from: 'child_start', port: 'out', to: 'child_post' }],
        },
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'each' },
      { from: 'each', port: 'after_loop', to: 'prepare' },
      { from: 'prepare', port: 'out', to: 'post_after' },
      { from: 'post_after', port: 'out', to: 'run_child' },
    ],
  });
  const multiHopAfterDiff = diffFlowDefinitions(makeMultiHopAfterLoop(true), makeMultiHopAfterLoop(false));
  assert.ok(multiHopAfterDiff.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'post_after'));
  assert.ok(multiHopAfterDiff.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'run_child > subflow > child_post'));

  // Other multi-port draft gates (approval, hold_until) emit "out" only when draft, while branch is never skipped by draft
  const makeGateFlow = (gateNode, port, draft) => ({
    schema: 'archway.flows.definition.v1',
    slug: `v22-gate-${gateNode.type.replace(/_/g, '-')}`,
    title: `V22 Gate ${gateNode.type}`,
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { ...gateNode, ...(draft ? { runMode: 'draft' } : {}) },
      {
        id: 'downstream_write',
        type: 'http_request',
        method: 'POST',
        url: 'https://payments.example/v1/gated',
        body: { ok: true },
        idempotencyKey: { $expr: 'trigger.id' },
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: gateNode.id },
      { from: gateNode.id, port, to: 'downstream_write' },
    ],
  });

  // approval (draft -> live) activates downstream write on approved port
  const approvalBefore = makeGateFlow({ id: 'gate', type: 'approval', ledgerAction: 'payments.charge', target: 'ord_1' }, 'approved', true);
  const approvalAfter = makeGateFlow({ id: 'gate', type: 'approval', ledgerAction: 'payments.charge', target: 'ord_1' }, 'approved', false);
  const simApprovalBefore = await simulateFlowDryRun(approvalBefore, { strictKernelExpr: true, triggerPayload });
  const simApprovalAfter = await simulateFlowDryRun(approvalAfter, { strictKernelExpr: true, triggerPayload });
  assert.equal(simApprovalBefore.ok, true);
  assert.equal(simApprovalAfter.ok, true);
  assert.equal(simApprovalBefore.steps.some(s => s.nodeId === 'downstream_write'), false);
  assert.equal(simApprovalAfter.steps.some(s => s.nodeId === 'downstream_write'), true);
  const approvalDiff = diffFlowDefinitions(approvalBefore, approvalAfter);
  assert.ok(approvalDiff.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'downstream_write'));

  // hold_until (draft -> live) activates downstream write on matched port
  const holdBefore = makeGateFlow({ id: 'wait_ev', type: 'hold_until', eventName: 'order.settled', timeoutSec: 60 }, 'matched', true);
  const holdAfter = makeGateFlow({ id: 'wait_ev', type: 'hold_until', eventName: 'order.settled', timeoutSec: 60 }, 'matched', false);
  const simHoldBefore = await simulateFlowDryRun(holdBefore, { strictKernelExpr: true, triggerPayload });
  const simHoldAfter = await simulateFlowDryRun(holdAfter, { strictKernelExpr: true, triggerPayload });
  assert.equal(simHoldBefore.ok, true);
  assert.equal(simHoldAfter.ok, true);
  assert.equal(simHoldBefore.steps.some(s => s.nodeId === 'downstream_write'), false);
  assert.equal(simHoldAfter.steps.some(s => s.nodeId === 'downstream_write'), true);
  const holdDiff = diffFlowDefinitions(holdBefore, holdAfter);
  assert.ok(holdDiff.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'downstream_write'));

  // branch is unskippable control-flow (draft still evaluates condition & routes true/false) -> 0 false risk flags
  const branchBefore = makeGateFlow({ id: 'cond', type: 'branch', condition: { $expr: 'true' } }, 'true', true);
  const branchAfter = makeGateFlow({ id: 'cond', type: 'branch', condition: { $expr: 'true' } }, 'true', false);
  const simBranchBefore = await simulateFlowDryRun(branchBefore, { strictKernelExpr: true, triggerPayload });
  const simBranchAfter = await simulateFlowDryRun(branchAfter, { strictKernelExpr: true, triggerPayload });
  assert.equal(simBranchBefore.ok, true);
  assert.equal(simBranchAfter.ok, true);
  assert.equal(simBranchBefore.steps.some(s => s.nodeId === 'downstream_write'), true);
  assert.equal(simBranchAfter.steps.some(s => s.nodeId === 'downstream_write'), true);
  const branchDiff = diffFlowDefinitions(branchBefore, branchAfter);
  assert.equal(branchDiff.summary.hasRiskFlags, false);
  assert.equal(branchDiff.riskFlags.length, 0);

  // Rewiring an unreachable live write into the executable graph activates it
  const unwiredBefore = {
    schema: 'archway.flows.definition.v1',
    slug: 'v22-rewire-activation',
    title: 'V22 Rewire Activation',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'noop_step', type: 'noop' },
      {
        id: 'orphan_write',
        type: 'http_request',
        method: 'POST',
        url: 'https://payments.example/v1/orphan',
        body: { ok: true },
        idempotencyKey: { $expr: 'trigger.id' },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'noop_step' }],
  };
  const wiredAfter = structuredClone(unwiredBefore);
  wiredAfter.edges.push({ from: 'noop_step', port: 'out', to: 'orphan_write' });
  const rewireDiff = diffFlowDefinitions(unwiredBefore, wiredAfter);
  assert.ok(rewireDiff.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'orphan_write'));
});

test('diffFlowDefinitions compares manual confirmation, requireApproval, approval, warrantRef, and warrants independently', () => {
  const pinA = `sha256:${'a'.repeat(64)}`;
  const makeHttpFlow = (nodeExtra = {}) => ({
    schema: 'archway.flows.definition.v1',
    slug: 'manual-approval-gate',
    title: 'Manual Approval Gate',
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

  // 1. All 4 Astra v21 counterexamples (V21-P1-03): HTTP POST removing runMode: "manual" -> default live or explicit live
  const counterexamples = [
    ['no other field', {}],
    ['requireApproval retained', { requireApproval: true }],
    ['approval: true retained', { approval: true }],
    ['warrantRef retained', { warrantRef: { $expr: 'trigger.warrant' } }],
  ];
  for (const [label, retained] of counterexamples) {
    for (const afterRunMode of [{}, { runMode: 'live' }]) {
      const diff = diffFlowDefinitions(
        makeHttpFlow({ runMode: 'manual', ...retained }),
        makeHttpFlow({ ...afterRunMode, ...retained }),
      );
      assert.equal(diff.summary.hasRiskFlags, true, `${label}: expected risk flags`);
      assert.ok(
        diff.riskFlags.some(f => f.kind === 'removed_approval_gate' && f.target === 'send'),
        `${label}: expected removed_approval_gate on send, got ${JSON.stringify(diff.riskFlags)}`,
      );
    }
  }

  // 2. Removing requireApproval: true alone or alongside another gate ALWAYS emits removed_approval_gate
  for (const retained of [{}, { runMode: 'manual' }, { approval: true }, { warrantRef: { $expr: 'trigger.warrant' } }]) {
    const diff = diffFlowDefinitions(
      makeHttpFlow({ requireApproval: true, ...retained }),
      makeHttpFlow({ ...retained }),
    );
    assert.ok(
      diff.riskFlags.some(f => f.kind === 'removed_approval_gate' && f.target === 'send'),
      `expected removed_approval_gate when dropping requireApproval with ${JSON.stringify(retained)}`,
    );
  }

  // 3. Removing approval: true or warrantRef independently while retaining other mechanisms still emits removed_approval_gate
  const dropApprovalKeepManual = diffFlowDefinitions(
    makeHttpFlow({ runMode: 'manual', approval: true }),
    makeHttpFlow({ runMode: 'manual' }),
  );
  assert.ok(dropApprovalKeepManual.riskFlags.some(f => f.kind === 'removed_approval_gate' && f.target === 'send'));

  const dropWarrantKeepApproval = diffFlowDefinitions(
    makeHttpFlow({ approval: true, warrantRef: { $expr: 'trigger.warrant' } }),
    makeHttpFlow({ approval: true }),
  );
  assert.ok(dropWarrantKeepApproval.riskFlags.some(f => f.kind === 'removed_approval_gate' && f.target === 'send'));

  // 4. Removing runMode: "manual" on an agent_loop while retaining warrants still emits removed_approval_gate
  const makeAgentFlow = (extra = {}) => ({
    schema: 'archway.flows.definition.v1',
    slug: 'agent-manual-gate',
    title: 'Agent Manual Gate',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'approve_refund', type: 'approval', governedTool: 'orders.refund', governedSchemaHash: pinA },
      {
        id: 'triage_agent',
        type: 'agent_loop',
        instructions: 'Process refunds.',
        allowedTools: ['orders.refund'],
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
        ...extra,
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'approve_refund' },
      { from: 'approve_refund', port: 'approved', to: 'triage_agent' },
    ],
  });
  const agentDropManual = diffFlowDefinitions(
    makeAgentFlow({ runMode: 'manual' }),
    makeAgentFlow({}),
  );
  assert.ok(agentDropManual.riskFlags.some(f => f.kind === 'removed_approval_gate' && f.target === 'triage_agent'));

  // 5. Replacing an approval node with a noop carrying approval: true still emits removed_approval_gate
  const replaceApprovalNode = diffFlowDefinitions(
    {
      schema: 'archway.flows.definition.v1',
      slug: 'replace-approval-node',
      title: 'Replace Approval Node',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [{ id: 'gate', type: 'approval', ledgerAction: 'org.action.review', target: 'item:1' }],
      edges: [{ from: 'start', port: 'out', to: 'gate' }],
    },
    {
      schema: 'archway.flows.definition.v1',
      slug: 'replace-approval-node',
      title: 'Replace Approval Node',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [{ id: 'gate', type: 'noop', approval: true }],
      edges: [{ from: 'start', port: 'out', to: 'gate' }],
    },
  );
  assert.ok(replaceApprovalNode.riskFlags.some(f => f.kind === 'removed_approval_gate' && f.target === 'gate'));

  // 6. Disabling a gated node (manual -> draft) or strengthening (live -> manual) emits NO risk flags
  const manualToDraftWithExtra = diffFlowDefinitions(
    makeHttpFlow({ runMode: 'manual', requireApproval: true, approval: true, warrantRef: { $expr: 'trigger.warrant' } }),
    makeHttpFlow({ runMode: 'draft' }),
  );
  assert.equal(manualToDraftWithExtra.summary.hasRiskFlags, false);

  const liveToManual = diffFlowDefinitions(
    makeHttpFlow({}),
    makeHttpFlow({ runMode: 'manual' }),
  );
  assert.equal(liveToManual.summary.hasRiskFlags, false);
});

test('validateFlowDefinition enforces x-maxUtf8Bytes and pattern on static tool arguments (query, connect_tool, and poll trigger)', () => {
  const pinHash = `sha256:${'a'.repeat(64)}`;
  const toolSchemas = new Map([
    [
      'shopify_list_orders',
      {
        name: 'shopify_list_orders',
        schemaHash: pinHash,
        inputSchema: {
          type: 'object',
          properties: {
            cursor: {
              type: 'string',
              minLength: 1,
              maxLength: 4096,
              'x-maxUtf8Bytes': 4096,
            },
          },
          additionalProperties: false,
        },
        readOnly: true,
      },
    ],
    [
      'shipstation_list_awaiting_shipments',
      {
        name: 'shipstation_list_awaiting_shipments',
        schemaHash: pinHash,
        inputSchema: {
          type: 'object',
          properties: {
            cursor: {
              type: 'string',
              minLength: 1,
              maxLength: 4096,
              'x-maxUtf8Bytes': 4096,
              pattern: '^(?:[1-9][0-9]{0,5}|1000000)$',
            },
          },
          additionalProperties: false,
        },
        readOnly: true,
      },
    ],
    [
      'unsafe_pattern_tool',
      {
        name: 'unsafe_pattern_tool',
        schemaHash: pinHash,
        inputSchema: {
          type: 'object',
          properties: {
            cursor: {
              type: 'string',
              pattern: '^(a+)+$',
            },
          },
          additionalProperties: false,
        },
        readOnly: true,
      },
    ],
  ]);

  const makeQueryFlow = (tool, args) => ({
    schema: 'archway.flows.definition.v1',
    slug: 'cursor-check',
    title: 'Cursor check',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'fetch', type: 'query', tool, schemaHash: pinHash, args },
    ],
    edges: [{ from: 'start', port: 'out', to: 'fetch' }],
  });

  const makePollFlow = (tool, args) => ({
    schema: 'archway.flows.definition.v1',
    slug: 'poll-cursor-check',
    title: 'Poll cursor check',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: {
      id: 'start',
      type: 'poll',
      intervalSec: 60,
      source: { kind: 'connect_tool', tool, schemaHash: pinHash, args, sideEffects: 'none' },
      itemsPath: 'shipments',
      dedupeKeyPath: 'id',
    },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  });

  // 4,095 and 4,096 UTF-8 bytes pass (ASCII, 4-byte emoji, and mixed); 4,097 and 4,100 bytes fail
  const validCursors = [
    'a'.repeat(4095),
    'a'.repeat(4096),
    '🚀'.repeat(1024), // 1,024 chars = 4,096 UTF-8 bytes
    `${'🚀'.repeat(1023)}abc`, // 4,095 UTF-8 bytes
    `${'🚀'.repeat(1023)}abcd`, // 4,096 UTF-8 bytes
  ];
  for (const cursor of validCursors) {
    const queryRes = validateFlowDefinition(makeQueryFlow('shopify_list_orders', { cursor }), { strict: true, toolSchemas });
    assert.equal(queryRes.ok, true, `expected query cursor (${Buffer.byteLength(cursor, 'utf8')} bytes) to pass: ${JSON.stringify(queryRes.findings)}`);
    const pollRes = validateFlowDefinition(makePollFlow('shopify_list_orders', { cursor }), { strict: true, toolSchemas });
    assert.equal(pollRes.ok, true, `expected poll cursor (${Buffer.byteLength(cursor, 'utf8')} bytes) to pass: ${JSON.stringify(pollRes.findings)}`);
  }

  const oversizedCursors = [
    'a'.repeat(4097), // 4,097 UTF-8 bytes
    '🚀'.repeat(1025), // 1,025 chars (within maxLength 4096), 4,100 UTF-8 bytes (> 4,096)
    `${'🚀'.repeat(1023)}abcde`, // 4,097 UTF-8 bytes
  ];
  for (const cursor of oversizedCursors) {
    const queryRes = validateFlowDefinition(makeQueryFlow('shopify_list_orders', { cursor }), { strict: true, toolSchemas });
    assert.equal(queryRes.ok, false, `expected oversized query cursor (${Buffer.byteLength(cursor, 'utf8')} bytes) to fail`);
    assert.ok(queryRes.findings.some(f => f.rule === 'INVALID_ARGUMENTS'));
    const pollRes = validateFlowDefinition(makePollFlow('shopify_list_orders', { cursor }), { strict: true, toolSchemas });
    assert.equal(pollRes.ok, false, `expected oversized poll cursor (${Buffer.byteLength(cursor, 'utf8')} bytes) to fail`);
    assert.ok(pollRes.findings.some(f => f.rule === 'INVALID_ARGUMENTS'));
  }

  // Runtime $expr cursor on query node remains allowed
  const dynamicQuery = validateFlowDefinition(
    makeQueryFlow('shopify_list_orders', { cursor: { $expr: 'trigger.cursor' } }),
    { strict: true, toolSchemas },
  );
  assert.equal(dynamicQuery.ok, true, JSON.stringify(dynamicQuery.findings));

  // ShipStation page pattern enforcement: valid canonical 1..1000000 pass; "01", "0", "1000001", "-1", "abc" fail
  for (const goodPage of ['1', '42', '999999', '1000000']) {
    const queryRes = validateFlowDefinition(
      makeQueryFlow('shipstation_list_awaiting_shipments', { cursor: goodPage }),
      { strict: true, toolSchemas },
    );
    assert.equal(queryRes.ok, true, `expected ShipStation cursor "${goodPage}" to pass: ${JSON.stringify(queryRes.findings)}`);
    const pollRes = validateFlowDefinition(
      makePollFlow('shipstation_list_awaiting_shipments', { cursor: goodPage }),
      { strict: true, toolSchemas },
    );
    assert.equal(pollRes.ok, true, `expected ShipStation poll cursor "${goodPage}" to pass: ${JSON.stringify(pollRes.findings)}`);
  }

  for (const badPage of ['01', '0', '-1', '1000001', 'abc']) {
    const queryRes = validateFlowDefinition(
      makeQueryFlow('shipstation_list_awaiting_shipments', { cursor: badPage }),
      { strict: true, toolSchemas },
    );
    assert.equal(queryRes.ok, false, `expected ShipStation cursor "${badPage}" to fail`);
    assert.ok(queryRes.findings.some(f => f.rule === 'INVALID_ARGUMENTS'));
    const pollRes = validateFlowDefinition(
      makePollFlow('shipstation_list_awaiting_shipments', { cursor: badPage }),
      { strict: true, toolSchemas },
    );
    assert.equal(pollRes.ok, false, `expected ShipStation poll cursor "${badPage}" to fail`);
    assert.ok(pollRes.findings.some(f => f.rule === 'INVALID_ARGUMENTS'));
  }

  // Unsafe / catastrophic regex patterns in tool schemas fail closed
  const unsafePatternRes = validateFlowDefinition(
    makeQueryFlow('unsafe_pattern_tool', { cursor: 'aaa' }),
    { strict: true, toolSchemas },
  );
  assert.equal(unsafePatternRes.ok, false);
  assert.ok(unsafePatternRes.findings.some(f => f.rule === 'INVALID_ARGUMENTS'));
});

test('diffFlowDefinitions handles high-fan-out 200-case switch nodes linearly with exact reachability', () => {
  const caseCount = 200;
  const buildWideSwitchFlow = ({ includeExtraCase = false, reverseEdges = false } = {}) => {
    const cases = [];
    const nodes = [];
    const edges = [{ from: 'start', port: 'out', to: 'router' }];
    for (let i = 0; i < caseCount; i += 1) {
      const port = `case_${i}`;
      cases.push(i % 2 === 0 ? { port, condition: { field: 'trigger.bucket', op: 'eq', value: i } } : port);
      const writeId = `write_${i}`;
      nodes.push({
        id: writeId,
        type: 'http_request',
        method: 'POST',
        url: `https://erp.example/bucket/${i}`,
        idempotencyKey: { $expr: 'trigger.id' },
      });
      edges.push({ from: 'router', port, to: writeId });
    }
    if (includeExtraCase) {
      cases.push({ name: 'case_extra', condition: { field: 'trigger.bucket', op: 'eq', value: 999 } });
    }
    nodes.push({
      id: 'write_default',
      type: 'http_request',
      method: 'POST',
      url: 'https://erp.example/bucket/default',
      idempotencyKey: { $expr: 'trigger.id' },
    });
    nodes.push({
      id: 'write_extra',
      type: 'http_request',
      method: 'POST',
      url: 'https://erp.example/bucket/extra',
      idempotencyKey: { $expr: 'trigger.id' },
    });
    edges.push({ from: 'router', port: 'default', to: 'write_default' });
    edges.push({ from: 'router', port: 'case_extra', to: 'write_extra' });
    nodes.unshift({ id: 'router', type: 'switch', cases });
    return {
      schema: 'archway.flows.definition.v1',
      slug: 'wide-switch',
      title: 'Wide Switch',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes,
      edges: reverseEdges ? [...edges].reverse() : edges,
    };
  };

  const baseline = buildWideSwitchFlow({ includeExtraCase: false });
  const reordered = buildWideSwitchFlow({ includeExtraCase: false, reverseEdges: true });
  const activated = buildWideSwitchFlow({ includeExtraCase: true });

  const t0 = performance.now();
  const cosmeticDiff = diffFlowDefinitions(baseline, reordered);
  const activatedDiff = diffFlowDefinitions(baseline, activated);
  const elapsedMs = performance.now() - t0;

  assert.equal(cosmeticDiff.summary.hasChanges, false);
  assert.equal(cosmeticDiff.summary.riskCount, 0);
  assert.equal(activatedDiff.summary.hasRiskFlags, true);
  assert.deepEqual(
    activatedDiff.riskFlags.map(f => ({ kind: f.kind, target: f.target })),
    [{ kind: 'external_write_activated', target: 'write_extra' }],
  );
  assert.ok(elapsedMs < 1000, `Expected linear 200-case switch diff to finish rapidly, took ${elapsedMs.toFixed(1)}ms`);
});

test('diffFlowDocuments compares archway.flows.config.v1 envelopes by slug, flags write/approval/pin/publish/schedule risks, and ignores layout-only digest churn', () => {
  const pinA = `sha256:${'1'.repeat(64)}`;
  const pinB = `sha256:${'2'.repeat(64)}`;

  const makeOrderHoldFlow = ({ runMode = 'draft', withApproval = true, schemaHash = pinA, x = 100 } = {}) => ({
    schema: 'archway.flows.definition.v1',
    slug: 'order-hold',
    title: 'Order Hold',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      ...(withApproval ? [{ id: 'approve_hold', type: 'approval', ui: { x, y: 80 } }] : []),
      {
        id: 'apply_hold',
        type: 'connect_tool',
        tool: 'shopify.fulfillment_orders.hold',
        sideEffects: 'non_idempotent',
        runMode,
        schemaHash,
        ui: { x: x + 200, y: 80 },
        args: { orderId: { $expr: 'trigger.id' } },
        idempotencyKey: { $expr: 'trigger.id' },
      },
    ],
    edges: withApproval
      ? [
          { from: 'start', port: 'out', to: 'approve_hold' },
          { from: 'approve_hold', port: 'approved', to: 'apply_hold' },
        ]
      : [{ from: 'start', port: 'out', to: 'apply_hold' }],
  });

  const readOnlyFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'order-lookup',
    title: 'Order Lookup',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'done', type: 'noop', ui: { x: 100, y: 100 } }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  };

  const baseEnvelope = buildFlowsConfigEnvelope({
    flows: [makeOrderHoldFlow(), readOnlyFlow],
    schedules: [
      { slug: 'nightly-audit', flowSlug: 'order-lookup', cron: '0 2 * * *', timezone: 'UTC', enabled: true },
    ],
  });
  assert.equal(isFlowsConfigEnvelope(baseEnvelope), true);
  assert.equal(isFlowsConfigEnvelope(readOnlyFlow), false);

  // 1. Reordered flows[], moved ui coordinates, recomputed content_sha256, and enabled:true -> omitted => 0 changes & 0 risks
  const cosmeticEnvelope = buildFlowsConfigEnvelope({
    flows: [
      { ...readOnlyFlow, nodes: [{ id: 'done', type: 'noop', ui: { x: 900, y: 700 } }] },
      makeOrderHoldFlow({ x: 640 }),
    ],
    schedules: [
      { slug: 'nightly-audit', flowSlug: 'order-lookup', cron: '0 2 * * *', timezone: 'UTC' },
    ],
  });
  assert.notEqual(baseEnvelope.content_sha256, cosmeticEnvelope.content_sha256);
  const cosmeticDiff = diffFlowDocuments(baseEnvelope, cosmeticEnvelope);
  assert.equal(cosmeticDiff.summary.hasChanges, false);
  assert.equal(cosmeticDiff.summary.riskCount, 0);
  assert.equal(cosmeticDiff.metadata.layoutChanged, true);

  // 2. Activating draft write + removing approval + mutating schemaHash + adding write flow + activating schedule inside envelope
  const addedWriteFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'auto-cancel',
    title: 'Auto Cancel',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'cancel_order',
        type: 'connect_tool',
        tool: 'shopify.orders.cancel',
        sideEffects: 'non_idempotent',
        runMode: 'live',
        schemaHash: pinB,
        args: { orderId: { $expr: 'trigger.id' } },
        idempotencyKey: { $expr: 'trigger.id' },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'cancel_order' }],
  };
  const riskyEnvelope = buildFlowsConfigEnvelope({
    flows: [
      makeOrderHoldFlow({ runMode: 'live', withApproval: false, schemaHash: pinB }),
      readOnlyFlow,
      addedWriteFlow,
    ],
    schedules: [
      { slug: 'nightly-audit', flowSlug: 'order-lookup', cron: '*/15 * * * *', timezone: 'UTC', enabled: true },
    ],
  });
  const riskyDiff = diffFlowDocuments(baseEnvelope, riskyEnvelope);
  assert.equal(riskyDiff.summary.hasRiskFlags, true);
  assert.ok(riskyDiff.riskFlags.some(f => f.kind === 'external_write_activated' && f.target === 'flow:order-hold > apply_hold'));
  assert.ok(riskyDiff.riskFlags.some(f => f.kind === 'removed_approval_gate' && f.target === 'flow:order-hold > approve_hold'));
  assert.ok(riskyDiff.riskFlags.some(f => f.kind === 'tool_schema_pin_changed' && f.target === 'flow:order-hold > apply_hold'));
  assert.ok(riskyDiff.riskFlags.some(f => f.kind === 'new_external_write' && f.target === 'flow:auto-cancel > cancel_order'));
  assert.ok(riskyDiff.riskFlags.some(f => f.kind === 'trigger_changed' && f.target === 'schedule:nightly-audit'));

  // 3. Added and deleted config envelopes against EMPTY_FLOW sentinel
  const addedEnvDiff = diffFlowDocuments({ nodes: [], edges: [] }, buildFlowsConfigEnvelope({ flows: [addedWriteFlow] }));
  assert.ok(addedEnvDiff.riskFlags.some(f => f.kind === 'new_external_write' && f.target === 'flow:auto-cancel > cancel_order'));
  const deletedEnvDiff = diffFlowDocuments(baseEnvelope, { nodes: [], edges: [] });
  assert.ok(deletedEnvDiff.riskFlags.some(f => f.kind === 'removed_approval_gate' && f.target === 'flow:order-hold > approve_hold'));

  // 4. Flat wrapper-entry config envelope: publishing a draft flow with live write + activating disabled read-only flow
  const draftWrapperEnvelope = {
    version: 'archway.flows.config.v1',
    flows: [
      { slug: 'auto-cancel', status: 'draft', definition: addedWriteFlow },
      { slug: 'order-lookup', enabled: false, definition: readOnlyFlow },
    ],
  };
  const publishedWrapperEnvelope = {
    version: 'archway.flows.config.v1',
    flows: [
      { slug: 'auto-cancel', status: 'published', definition: addedWriteFlow },
      { slug: 'order-lookup', enabled: true, definition: readOnlyFlow },
    ],
  };
  const publishDiff = diffFlowDefinitions(draftWrapperEnvelope, publishedWrapperEnvelope);
  assert.equal(publishDiff.summary.hasRiskFlags, true);
  assert.ok(
    publishDiff.riskFlags.some(
      f => f.kind === 'external_write_activated' && f.target === 'flow:auto-cancel > cancel_order',
    ),
    JSON.stringify(publishDiff.riskFlags),
  );
  assert.ok(
    publishDiff.riskFlags.some(
      f => f.kind === 'trigger_changed' && f.target === 'flow:order-lookup > lifecycle',
    ),
    JSON.stringify(publishDiff.riskFlags),
  );
});

test('canonical parseIngressConfig and tenant org ID helpers enforce strict parity (V24-P2-04)', () => {
  const secretA = 'a'.repeat(32);
  const secretB = 'b'.repeat(32);
  const ledgerKey = 'l'.repeat(32);

  // Tenant org ID validation
  assert.equal(TENANT_ORG_ID_RE.test('org_demo'), true);
  assert.equal(isValidTenantOrgId('org_demo'), true);
  assert.equal(isValidTenantOrgId('A_9-b'), true);
  assert.equal(assertValidTenantOrgId('org_demo'), 'org_demo');
  assert.equal(isValidTenantOrgId('org.demo'), false);
  assert.equal(isValidTenantOrgId(SYSTEM_CALLBACK_REGISTRY_ORG_ID), false);
  assert.throws(() => assertValidTenantOrgId('org.demo'), /Invalid tenant orgId/);
  assert.throws(() => assertValidTenantOrgId(SYSTEM_CALLBACK_REGISTRY_ORG_ID), /Invalid tenant orgId/);

  // Valid single-org legacy secret
  const legacyOnly = parseIngressConfig({
    ARCHWAY_FLOWS_ORG_ID: 'org_demo',
    ARCHWAY_FLOWS_INGRESS_ORG_SLUG: 'demo',
    ARCHWAY_FLOWS_WEBHOOK_SECRET: secretA,
  });
  assert.deepEqual(legacyOnly.ingressResolver('demo'), { orgId: 'org_demo', webhookSecret: secretA });
  assert.equal(legacyOnly.ledgerWebhookResolver('demo'), null);

  // Valid multi-org JSON targets
  const multiOrg = parseIngressConfig({
    ARCHWAY_FLOWS_INGRESS_TARGETS_JSON: JSON.stringify({
      'org-a': { orgId: 'org_a', webhookSecret: secretA, ledgerWebhookSecret: ledgerKey },
      'org-b': { orgId: 'org_b', webhookSecret: secretB },
    }),
  });
  assert.deepEqual(multiOrg.ingressResolver('org-a'), { orgId: 'org_a', webhookSecret: secretA });
  assert.deepEqual(multiOrg.ledgerWebhookResolver('org-a'), { orgId: 'org_a', webhookSecret: ledgerKey });
  assert.deepEqual(multiOrg.ingressResolver('org-b'), { orgId: 'org_b', webhookSecret: secretB });
  assert.equal(multiOrg.ledgerWebhookResolver('org-b'), null);

  // Astra v24 repro 1: orgId containing dot ("org.demo") MUST be rejected
  assert.throws(
    () =>
      parseIngressConfig({
        ARCHWAY_FLOWS_INGRESS_TARGETS_JSON: JSON.stringify({
          demo: { orgId: 'org.demo', webhookSecret: secretA },
        }),
      }),
    /valid tenant orgId/,
  );

  // Astra v24 repro 2: JSON target slug "demo" colliding with legacy ARCHWAY_FLOWS_INGRESS_ORG_SLUG=demo + ARCHWAY_FLOWS_WEBHOOK_SECRET
  assert.throws(
    () =>
      parseIngressConfig({
        ARCHWAY_FLOWS_INGRESS_TARGETS_JSON: JSON.stringify({
          demo: { orgId: 'org_demo', webhookSecret: secretA },
        }),
        ARCHWAY_FLOWS_ORG_ID: 'org_demo',
        ARCHWAY_FLOWS_INGRESS_ORG_SLUG: 'demo',
        ARCHWAY_FLOWS_WEBHOOK_SECRET: secretB,
      }),
    /conflicts with the legacy ingress slug/,
  );
  assert.throws(
    () =>
      parseIngressConfig({
        ARCHWAY_FLOWS_INGRESS_TARGETS_JSON: JSON.stringify({
          demo: { orgId: 'org_demo', webhookSecret: secretA },
        }),
        ARCHWAY_FLOWS_INGRESS_ORG_SLUG: 'demo',
        ARCHWAY_FLOWS_WEBHOOK_SECRET: secretB,
      }),
    /conflicts with the legacy ingress slug/,
  );

  // Astra v24 repro 3: Duplicate JSON keys (both literal and unicode-escaped) MUST be rejected
  const entryA = JSON.stringify({ orgId: 'org_a', webhookSecret: secretA });
  const entryB = JSON.stringify({ orgId: 'org_b', webhookSecret: secretB });
  for (const raw of [
    `{"demo":${entryA},"demo":${entryB}}`,
    String.raw`{"demo":${entryA},"dem\u006f":${entryB}}`,
    String.raw`{"demo":{"orgId":"org_a","org\u0049d":"org_b","webhookSecret":"${secretA}"}}`,
  ]) {
    assert.throws(
      () => parseIngressConfig({ ARCHWAY_FLOWS_INGRESS_TARGETS_JSON: raw }),
      /duplicate keys/,
    );
  }
});

test('TS validator rejects missing/empty approval target and missing/empty governedArgs on warranted agent_loop approvals (V25-P1-02)', () => {
  const pin = `sha256:${'a'.repeat(64)}`;
  const validApproval = {
    id: 'approve_capture',
    type: 'approval',
    ledgerAction: 'shopify.order.capture_payment',
    target: { $expr: 'str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))' },
    governedTool: 'shopify_capture_payment',
    governedSchemaHash: pin,
    governedArgs: { order_id: { $expr: 'trigger.payload.id' }, amount: '920.00', currency: 'USD' },
    expiresInSec: 3600,
  };
  const makeAgentLoopFlow = approval => ({
    schema: 'archway.flows.definition.v1',
    slug: 'v25-approval-contract-loop',
    title: 'V25 Approval Contract Loop',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      approval,
      {
        id: 'triage',
        type: 'agent_loop',
        instructions: 'Capture approved payment.',
        allowedTools: ['shopify_get_order', 'shopify_capture_payment'],
        mutationPolicy: 'warrant_required',
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: 'trigger.id' },
        warrants: {
          shopify_capture_payment: {
            warrantRef: { $expr: 'steps.approve_capture.output.warrant' },
            schemaHash: pin,
          },
        },
        maxTurns: 4,
        maxTokens: 2048,
        timeoutMs: 30000,
        outputSchema: {
          type: 'object',
          properties: { captured: { type: 'boolean' } },
          required: ['captured'],
          additionalProperties: false,
        },
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'approve_capture' },
      { from: 'approve_capture', port: 'approved', to: 'triage' },
    ],
  });

  assert.equal(validateFlowDefinition(makeAgentLoopFlow(validApproval), { strict: true }).ok, true);

  const { target: _omitTarget, ...noTarget } = validApproval;
  const noTargetRes = validateFlowDefinition(makeAgentLoopFlow(noTarget), { strict: true });
  assert.equal(noTargetRes.ok, false);
  assert.ok(noTargetRes.findings.some(f => f.rule === 'INVALID_APPROVAL' && f.path.endsWith('.target')));

  for (const badTarget of ['', '   ', null, 123, {}]) {
    const badRes = validateFlowDefinition(makeAgentLoopFlow({ ...validApproval, target: badTarget }), { strict: true });
    assert.equal(badRes.ok, false, `expected reject for target=${JSON.stringify(badTarget)}`);
    assert.ok(badRes.findings.some(f => f.rule === 'INVALID_APPROVAL' && f.path.endsWith('.target')));
  }

  const { governedArgs: _omitArgs, ...noArgs } = validApproval;
  const noArgsRes = validateFlowDefinition(makeAgentLoopFlow(noArgs), { strict: true });
  assert.equal(noArgsRes.ok, false);
  assert.ok(noArgsRes.findings.some(f => f.rule === 'R08_AGENT_LOOP_BOUNDS' && f.path.endsWith('.warrants')));

  const emptyArgsRes = validateFlowDefinition(makeAgentLoopFlow({ ...validApproval, governedArgs: {} }), { strict: true });
  assert.equal(emptyArgsRes.ok, false);
  assert.ok(emptyArgsRes.findings.some(f => f.rule === 'R08_AGENT_LOOP_BOUNDS' && f.path.endsWith('.warrants')));

  // Legacy replay opt-out preserves compatibility for historical pinned definitions
  assert.equal(validateFlowDefinition(makeAgentLoopFlow(noTarget), { strict: true, allowLegacyApprovals: true }).ok, true);
  assert.equal(validateFlowDefinition(makeAgentLoopFlow(noArgs), { strict: true, allowLegacyApprovals: true }).ok, true);
});

test('V26-P1-01 / V26-P1-02 / V26-P2-02: plain approval contract, governed agent tool-binding, and unified alias/null/conflict policy', () => {
  const pin = `sha256:${'d'.repeat(64)}`;
  const plainFlow = approval => ({
    schema: 'archway.flows.definition.v1',
    slug: 'v26-plain-approval',
    title: 'V26 Plain Approval',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [approval],
    edges: [{ from: 'start', port: 'out', to: 'a' }],
  });

  // V26-P1-01: all five runtime-fatal plain approval shapes rejected at publish time
  for (const [label, approval, expectedRule, expectedSuffix] of [
    ['bare approval', { id: 'a', type: 'approval' }, 'INVALID_APPROVAL', '.ledgerAction'],
    ['only target', { id: 'a', type: 'approval', target: 'ord_1' }, 'INVALID_APPROVAL', '.ledgerAction'],
    ['only ledgerAction', { id: 'a', type: 'approval', ledgerAction: 'orders.review' }, 'INVALID_APPROVAL', '.target'],
    ['expiresInSec=0', { id: 'a', type: 'approval', ledgerAction: 'orders.review', target: 'ord_1', expiresInSec: 0 }, 'INVALID_EXPIRY', '.expiresInSec'],
    ['expiresInSec=-1', { id: 'a', type: 'approval', ledgerAction: 'orders.review', target: 'ord_1', expiresInSec: -1 }, 'INVALID_EXPIRY', '.expiresInSec'],
    ['expiresInSec=1.5', { id: 'a', type: 'approval', ledgerAction: 'orders.review', target: 'ord_1', expiresInSec: 1.5 }, 'INVALID_EXPIRY', '.expiresInSec'],
    ['expiresInSec=604801', { id: 'a', type: 'approval', ledgerAction: 'orders.review', target: 'ord_1', expiresInSec: 604801 }, 'INVALID_EXPIRY', '.expiresInSec'],
    ['expiresInSec=null', { id: 'a', type: 'approval', ledgerAction: 'orders.review', target: 'ord_1', expiresInSec: null }, 'INVALID_EXPIRY', '.expiresInSec'],
    ['input=[]', { id: 'a', type: 'approval', ledgerAction: 'orders.review', target: 'ord_1', input: [] }, 'INVALID_APPROVAL', '.input'],
    ['input=null', { id: 'a', type: 'approval', ledgerAction: 'orders.review', target: 'ord_1', input: null }, 'INVALID_APPROVAL', '.input'],
    ['input="str"', { id: 'a', type: 'approval', ledgerAction: 'orders.review', target: 'ord_1', input: 'str' }, 'INVALID_APPROVAL', '.input'],
    ['input=123', { id: 'a', type: 'approval', ledgerAction: 'orders.review', target: 'ord_1', input: 123 }, 'INVALID_APPROVAL', '.input'],
  ]) {
    const res = validateFlowDefinition(plainFlow(approval), { strict: true });
    assert.equal(res.ok, false, `${label} must fail`);
    assert.ok(
      res.findings.some(f => f.rule === expectedRule && f.path.endsWith(expectedSuffix)),
      `${label}: ${JSON.stringify(res.findings)}`,
    );
  }

  assert.equal(
    validateFlowDefinition(plainFlow({ id: 'a', type: 'approval', ledgerAction: 'orders.review', target: 'ord_1' }), { strict: true }).ok,
    true,
  );
  assert.equal(
    validateFlowDefinition(plainFlow({ id: 'a', type: 'approval', ledgerAction: 'orders.review', target: 'ord_1', expiresInSec: 604800, input: {} }), { strict: true }).ok,
    true,
  );
  // Legacy replay opt-out still allows bare historical approvals
  assert.equal(
    validateFlowDefinition(plainFlow({ id: 'a', type: 'approval' }), { strict: true, allowLegacyApprovals: true }).ok,
    true,
  );

  // V26-P1-02: verbatim shopify-warranted-agent-capture workflow and negative mutations
  const baseShopifyApproval = {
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
  };
  const makeShopifyAgentFlow = approval => ({
    schema: 'archway.flows.definition.v1',
    slug: 'shopify-warranted-agent-capture',
    title: 'Warranted Agent Payment Capture',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'on_order_created', type: 'webhook', provider: 'shopify', eventTypes: ['orders/create'] },
    nodes: [
      approval,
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
          shopify_get_order: 'sha256:60b186462a419b272936f5f8bd73ba31c6d04f92778aeb4cd3fc77be39db7dc0',
          shopify_capture_payment: 'sha256:d49ef615d54851dbf3ec36e084120ccda67ad6299876dbd1cd27c3ead776d3ca',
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
  });

  assert.equal(validateFlowDefinition(makeShopifyAgentFlow(baseShopifyApproval), { strict: true }).ok, true);

  const { governedTool: _delTool, ...noGovernedTool } = baseShopifyApproval;
  const noToolRes = validateFlowDefinition(makeShopifyAgentFlow(noGovernedTool), { strict: true });
  assert.equal(noToolRes.ok, false);
  assert.ok(noToolRes.findings.some(f => f.rule === 'R08_AGENT_BOUNDS' && f.path.endsWith('.warrantRef')));

  const badToolRes = validateFlowDefinition(
    makeShopifyAgentFlow({ ...baseShopifyApproval, governedTool: 'not_in_allowlist' }),
    { strict: true },
  );
  assert.equal(badToolRes.ok, false);
  assert.ok(badToolRes.findings.some(f => f.rule === 'R08_AGENT_BOUNDS' && f.path.endsWith('.warrantRef')));

  // Single non-null alias in input.tool works; explicit null top-level or conflicting alias fails
  assert.equal(
    validateFlowDefinition(makeShopifyAgentFlow({ ...noGovernedTool, input: { tool: 'shopify_capture_payment' } }), { strict: true }).ok,
    true,
  );
  assert.equal(
    validateFlowDefinition(makeShopifyAgentFlow({ ...baseShopifyApproval, governedTool: null, input: { governedTool: 'shopify_capture_payment' } }), { strict: true }).ok,
    false,
  );
  assert.equal(
    validateFlowDefinition(makeShopifyAgentFlow({ ...baseShopifyApproval, input: { tool: 'shopify_get_order' } }), { strict: true }).ok,
    false,
  );
  assert.equal(
    validateFlowDefinition(makeShopifyAgentFlow({ ...baseShopifyApproval, governedSchemaHash: pin }), { strict: true }).ok,
    false,
  );

  // V26-P2-02: exact repro (approval.input = { governedArgs }; approval.governedArgs = null)
  const loopFlow = approval => ({
    schema: 'archway.flows.definition.v1',
    slug: 'v26-p2-02-alias-check',
    title: 'V26 P2-02 Alias Check',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      approval,
      {
        id: 'triage',
        type: 'agent_loop',
        instructions: 'Capture approved payment.',
        allowedTools: ['shopify_get_order', 'shopify_capture_payment'],
        mutationPolicy: 'warrant_required',
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: 'trigger.id' },
        warrants: {
          shopify_capture_payment: {
            warrantRef: { $expr: 'steps.approve_capture.output.warrant' },
            schemaHash: baseShopifyApproval.governedSchemaHash,
          },
        },
        maxTurns: 4,
        maxTokens: 2048,
        timeoutMs: 30000,
        outputSchema: {
          type: 'object',
          properties: { captured: { type: 'boolean' } },
          required: ['captured'],
          additionalProperties: false,
        },
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'approve_capture' },
      { from: 'approve_capture', port: 'approved', to: 'triage' },
    ],
  });

  const reproApproval = {
    ...baseShopifyApproval,
    input: { governedArgs: baseShopifyApproval.governedArgs },
    governedArgs: null,
  };
  assert.equal(validateFlowDefinition(loopFlow(reproApproval), { strict: true }).ok, false);
  assert.equal(
    validateFlowDefinition(loopFlow({ ...baseShopifyApproval, input: { governedArgs: null } }), { strict: true }).ok,
    false,
  );
  assert.equal(
    validateFlowDefinition(loopFlow({ ...baseShopifyApproval, input: { _governed_args: { order_id: 'other' } } }), { strict: true }).ok,
    false,
  );
  const { governedArgs: _omitArgs, ...noTopArgs } = baseShopifyApproval;
  assert.equal(
    validateFlowDefinition(loopFlow({ ...noTopArgs, input: { _governed_args: baseShopifyApproval.governedArgs } }), { strict: true }).ok,
    true,
  );
});

test('V26-P2-01: TS schema pattern validation enforces exact Unicode 16.0 property allowlist, escapes, and pinned matching', async () => {
  const { checkSchemaPattern, compileSchemaPattern } = await import('../dist/index.js');

  // Counterexamples 1-4 & 6: malformed script aliases and Rust-only escapes rejected
  for (const bad of [
    '^\\p{Script=La_Tin}+$',
    '^\\p{Script=Lat_In}+$',
    '^\\p{Script=Olditalic}+$',
    '^\\p{Script=Canadianaboriginal}+$',
    '^\\A.$',
    '^\\z$',
    '^\\Z$',
    '^\\G$',
    '^\\Qabc\\E$',
    '^\\-$',
    '^\\x{41}$',
    '^\\c0$',
    '^(?i:abc)$',
    '^\\p{Script=Sidetic}+$',
    '^\\p{Script=Unknown}+$',
    '^\\p{Cs}$',
  ]) {
    assert.notEqual(checkSchemaPattern(bad), null, `expected reject for ${bad}`);
    assert.equal(compileSchemaPattern(bad), null, `expected null compiled regex for ${bad}`);
  }

  // Counterexample 5: \cA control escape accepted and matches \u0001
  assert.equal(checkSchemaPattern('^\\cA$'), null);
  const ctrlRe = compileSchemaPattern('^\\cA$');
  assert.ok(ctrlRe);
  assert.equal(ctrlRe.test('\u0001'), true);
  assert.equal(ctrlRe.test('A'), false);

  // Counterexamples 7-8: U+16EA0 (Unicode 17.0 letter) is unassigned in pinned Unicode 16.0
  for (const pat of ['^\\p{L}+$', '^\\p{Letter}+$']) {
    assert.equal(checkSchemaPattern(pat), null);
    const re = compileSchemaPattern(pat);
    assert.ok(re);
    assert.equal(re.test('abc'), true);
    assert.equal(re.test('\u{16D40}'), true, 'U+16D40 (Unicode 16.0 Kirat Rai) must match');
    assert.equal(re.test('\u{16EA0}'), false, 'U+16EA0 (Unicode 17.0 Beria Erfe) must not match under pinned Unicode 16.0');
  }
  const nonLetter = compileSchemaPattern('^\\P{L}+$');
  assert.ok(nonLetter);
  assert.equal(nonLetter.test('\u{16EA0}'), true);
});


test('V27-P1-02 / V27-P1-03 / V27-P2-06: simulator validates approval runtime types, governed agent/agent_loop warrants, and agent_loop dry-run provenance', async () => {
  const pinA = `sha256:${'a'.repeat(64)}`;
  const bypassValidator = { validateFlow: () => ({ ok: true, findings: [] }) };

  // V27-P1-02: simulator fails cleanly on dynamic or static invalid approval runtime values
  for (const [label, approval, triggerPayload, expectedErr] of [
    ['input evaluates to 1', { id: 'a', type: 'approval', ledgerAction: 'orders.review', target: 'order', input: { $expr: 'trigger.val' } }, { val: 1 }, 'INVALID_APPROVAL'],
    ['input evaluates to null', { id: 'a', type: 'approval', ledgerAction: 'orders.review', target: 'order', input: { $expr: 'trigger.val' } }, { val: null }, 'INVALID_APPROVAL'],
    ['input evaluates to array', { id: 'a', type: 'approval', ledgerAction: 'orders.review', target: 'order', input: { $expr: 'trigger.val' } }, { val: [] }, 'INVALID_APPROVAL'],
    ['governedArgs evaluates to null', { id: 'a', type: 'approval', ledgerAction: 'orders.review', target: 'order', governedArgs: { $expr: 'trigger.val' } }, { val: null }, 'WARRANT_BINDING_MISMATCH'],
    ['governedArgs evaluates to array', { id: 'a', type: 'approval', ledgerAction: 'orders.review', target: 'order', governedArgs: { $expr: 'trigger.val' } }, { val: [] }, 'WARRANT_BINDING_MISMATCH'],
    ['governedTool evaluates to blank', { id: 'a', type: 'approval', ledgerAction: 'orders.review', target: 'order', governedTool: { $expr: 'trigger.val' } }, { val: '   ' }, 'WARRANT_BINDING_MISMATCH'],
    ['target evaluates to empty', { id: 'a', type: 'approval', ledgerAction: 'orders.review', target: { $expr: 'trigger.val' } }, { val: '' }, 'INVALID_APPROVAL'],
  ]) {
    const flow = {
      schema: 'archway.flows.definition.v1',
      slug: 'v27-sim-approval',
      title: 'V27 Sim Approval',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [approval],
      edges: [{ from: 'start', port: 'out', to: 'a' }],
    };
    const sim = await simulateFlowDryRun(flow, { triggerPayload, strictKernelExpr: true, validator: bypassValidator });
    assert.equal(sim.ok, false, `${label}: expected failure`);
    assert.equal(sim.error, expectedErr, `${label}: expected ${expectedErr}, got ${sim.error}`);
  }

  // V27-P1-03: simulator rejects governed agent missing schemaHashes pin and agent_loop without valid approved warrant
  const agentMissingPinFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'v27-sim-agent-pin',
    title: 'V27 Sim Agent Pin',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'approve', type: 'approval', ledgerAction: 'shopify.capture', target: 'ord_1', governedTool: 'shopify_capture_payment', governedSchemaHash: pinA, governedArgs: { order_id: 'ord_1' } },
      { id: 'ag', type: 'agent', instructions: 'Capture.', allowedTools: ['shopify_capture_payment'], allowGovernedWrites: true, warrantRef: { $expr: 'steps.approve.output.warrant' }, sideEffects: 'non_idempotent', idempotencyKey: { $expr: 'trigger.id' }, maxSteps: 2, timeoutMs: 5000, outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, additionalProperties: false } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'approve' },
      { from: 'approve', port: 'approved', to: 'ag' },
    ],
  };
  const agentPinSim = await simulateFlowDryRun(agentMissingPinFlow, { triggerPayload: { id: '1' }, strictKernelExpr: true, validator: bypassValidator });
  assert.equal(agentPinSim.ok, false);
  assert.equal(agentPinSim.error, 'AGENT_TOOL_NOT_READ_ONLY');

  const loopRejectedFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'v27-sim-loop-warrant',
    title: 'V27 Sim Loop Warrant',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'approve', type: 'approval', ledgerAction: 'shopify.capture', target: 'ord_1', governedTool: 'shopify_capture_payment', governedSchemaHash: pinA, governedArgs: { order_id: 'ord_1' } },
      { id: 'loop', type: 'agent_loop', instructions: 'Capture.', allowedTools: ['shopify_capture_payment'], mutationPolicy: 'warrant_required', sideEffects: 'non_idempotent', idempotencyKey: { $expr: 'trigger.id' }, warrants: { shopify_capture_payment: { warrantRef: { $expr: 'steps.approve.output.warrant' }, schemaHash: pinA } }, maxTurns: 2, maxTokens: 1024, timeoutMs: 5000, outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, additionalProperties: false } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'approve' },
      { from: 'approve', port: 'rejected', to: 'loop' },
    ],
  };
  const loopRejSim = await simulateFlowDryRun(loopRejectedFlow, {
    triggerPayload: { id: '1' },
    strictKernelExpr: true,
    validator: bypassValidator,
    onApprovalDryRun: () => ({ decision: 'rejected', warrant: { actionId: 'a1' } }),
  });
  assert.equal(loopRejSim.ok, false);
  assert.equal(loopRejSim.error, 'WARRANT_INVALID');

  // V27-P2-06: documented shopify-warranted-agent-loop-capture classifies triage_and_capture as suppressed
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
      },
      {
        id: 'triage_and_capture',
        type: 'agent_loop',
        instructions: 'Inspect the Shopify order and capture the approved payment.',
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
  const guideSim = await simulateFlowDryRun(guideLoopFlow, {
    strictKernelExpr: true,
    triggerPayload: { payload: { id: 1001, name: '#1001', total_price: '920.00', currency: 'USD' } },
  });
  assert.equal(guideSim.ok, true, guideSim.error);
  assert.equal(guideSim.steps[0].executionKind, 'suppressed');
  assert.equal(guideSim.steps[1].executionKind, 'suppressed');
  assert.deepEqual(guideSim.provenanceSummary.suppressed, ['approve_capture', 'triage_and_capture']);
  assert.deepEqual(guideSim.provenanceSummary.simulated, []);
});

test('V28-P1-02 & V28-P2-01: dynamic governedTool requires full schemaHashes coverage, all 8 optional agent bounds are enforced, and simulator validates resolved instructions', async () => {
  const pinRead = `sha256:${'a'.repeat(64)}`;
  const pinWrite = `sha256:${'b'.repeat(64)}`;
  const pinOther = `sha256:${'c'.repeat(64)}`;

  const makeDynamicGovFlow = (approvalOverrides = {}, agentOverrides = {}) => ({
    schema: 'archway.flows.definition.v1',
    slug: 'v28-dynamic-governed-agent',
    title: 'V28 Dynamic Governed Agent',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'approve',
        type: 'approval',
        ledgerAction: 'shopify.order.capture_payment',
        target: 'ord_1',
        governedTool: { $expr: 'trigger.tool' },
        governedArgs: { order_id: 'ord_1' },
        ...approvalOverrides,
      },
      {
        id: 'triage',
        type: 'agent',
        instructions: 'Inspect and capture.',
        allowedTools: ['shopify_get_order', 'shopify_capture_payment'],
        schemaHashes: {
          shopify_get_order: pinRead,
          shopify_capture_payment: pinWrite,
        },
        allowGovernedWrites: true,
        warrantRef: { $expr: 'steps.approve.output.warrant' },
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: 'trigger.id' },
        maxSteps: 4,
        timeoutMs: 30000,
        outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, additionalProperties: false },
        ...agentOverrides,
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'approve' },
      { from: 'approve', port: 'approved', to: 'triage' },
    ],
  });

  // Dynamic governedTool with missing schemaHashes -> rejected
  const noHashesFlow = makeDynamicGovFlow();
  delete noHashesFlow.nodes[1].schemaHashes;
  const noHashesRes = validateFlowDefinition(noHashesFlow, { strict: true });
  assert.equal(noHashesRes.ok, false);
  assert.ok(noHashesRes.findings.some(f => f.rule === 'R08_AGENT_BOUNDS' && f.path.endsWith('.schemaHashes')));

  // Dynamic governedTool with partial schemaHashes (write tool omitted) -> rejected
  const partialRes = validateFlowDefinition(
    makeDynamicGovFlow({}, { schemaHashes: { shopify_get_order: pinRead } }),
    { strict: true },
  );
  assert.equal(partialRes.ok, false);
  assert.ok(partialRes.findings.some(f => f.rule === 'R08_AGENT_BOUNDS' && f.path.endsWith('.schemaHashes')));

  // Dynamic governedTool with ALL allowedTools pinned -> accepted (absent, dynamic, or matching static governedSchemaHash)
  assert.equal(validateFlowDefinition(makeDynamicGovFlow(), { strict: true }).ok, true);
  assert.equal(
    validateFlowDefinition(makeDynamicGovFlow({ governedSchemaHash: { $expr: 'trigger.schemaHash' } }), { strict: true }).ok,
    true,
  );
  assert.equal(
    validateFlowDefinition(makeDynamicGovFlow({ governedSchemaHash: pinWrite }), { strict: true }).ok,
    true,
  );

  // Dynamic governedTool with static governedSchemaHash matching NONE of schemaHashes -> rejected
  const mismatchStaticHash = validateFlowDefinition(
    makeDynamicGovFlow({ governedSchemaHash: pinOther }),
    { strict: true },
  );
  assert.equal(mismatchStaticHash.ok, false);
  assert.ok(mismatchStaticHash.findings.some(f => f.rule === 'R08_AGENT_BOUNDS' && f.path.endsWith('.warrantRef')));

  // Historical replay compatibility: allowLegacyApprovals continues accepting legacy flows
  assert.equal(validateFlowDefinition(noHashesFlow, { allowLegacyApprovals: true }).ok, true);

  // V28-P2-01: all 8 optional agent bounds + static $expr instructions
  const makeAgentFlow = (extra = {}) => ({
    schema: 'archway.flows.definition.v1',
    slug: 'v28-agent-bounds',
    title: 'V28 Agent Bounds',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'ag',
        type: 'agent',
        instructions: 'Inspect order.',
        allowedTools: ['shopify_get_order'],
        maxSteps: 4,
        timeoutMs: 30000,
        outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, additionalProperties: false },
        ...extra,
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'ag' }],
  });

  for (const [label, extra] of [
    ['maxTotalTokens min', { maxTotalTokens: 1 }],
    ['maxTotalTokens max', { maxTotalTokens: 250000 }],
    ['maxOutputTokens min', { maxOutputTokens: 1 }],
    ['maxOutputTokens max', { maxOutputTokens: 250000 }],
    ['maxToolOutputBytes min', { maxToolOutputBytes: 1 }],
    ['maxToolOutputBytes max', { maxToolOutputBytes: 524288 }],
    ['maxToolCallsPerTurn min', { maxToolCallsPerTurn: 1 }],
    ['maxToolCallsPerTurn max', { maxToolCallsPerTurn: 16 }],
    ['temperature min', { temperature: 0 }],
    ['temperature mid', { temperature: 0.7 }],
    ['temperature max', { temperature: 2 }],
    ['model normal', { model: 'gpt-4o-mini' }],
    ['model NEL accepted', { model: '\u0085' }],
    ['preloadToolSchemas true', { preloadToolSchemas: true }],
    ['preloadToolSchemas false', { preloadToolSchemas: false }],
    ['toolResultSecretPolicy redact', { toolResultSecretPolicy: 'redact' }],
    ['toolResultSecretPolicy fail_closed', { toolResultSecretPolicy: 'fail_closed' }],
    ['dynamic instructions expr', { instructions: { $expr: 'trigger.instruction' } }],
  ]) {
    const res = validateFlowDefinition(makeAgentFlow(extra), { strict: true });
    assert.equal(res.ok, true, `${label}: ${JSON.stringify(res.findings)}`);
  }

  for (const [label, extra, field] of [
    ['maxTotalTokens 0', { maxTotalTokens: 0 }, 'maxTotalTokens'],
    ['maxTotalTokens -1', { maxTotalTokens: -1 }, 'maxTotalTokens'],
    ['maxTotalTokens 250001', { maxTotalTokens: 250001 }, 'maxTotalTokens'],
    ['maxTotalTokens float', { maxTotalTokens: 1.5 }, 'maxTotalTokens'],
    ['maxTotalTokens string', { maxTotalTokens: '100' }, 'maxTotalTokens'],
    ['maxTotalTokens null', { maxTotalTokens: null }, 'maxTotalTokens'],
    ['maxOutputTokens 0', { maxOutputTokens: 0 }, 'maxOutputTokens'],
    ['maxOutputTokens 250001', { maxOutputTokens: 250001 }, 'maxOutputTokens'],
    ['maxOutputTokens float', { maxOutputTokens: 10.5 }, 'maxOutputTokens'],
    ['maxToolOutputBytes 0', { maxToolOutputBytes: 0 }, 'maxToolOutputBytes'],
    ['maxToolOutputBytes 524289', { maxToolOutputBytes: 524289 }, 'maxToolOutputBytes'],
    ['maxToolOutputBytes float', { maxToolOutputBytes: 100.2 }, 'maxToolOutputBytes'],
    ['maxToolCallsPerTurn 0', { maxToolCallsPerTurn: 0 }, 'maxToolCallsPerTurn'],
    ['maxToolCallsPerTurn 17', { maxToolCallsPerTurn: 17 }, 'maxToolCallsPerTurn'],
    ['maxToolCallsPerTurn float', { maxToolCallsPerTurn: 2.5 }, 'maxToolCallsPerTurn'],
    ['temperature negative', { temperature: -0.1 }, 'temperature'],
    ['temperature high', { temperature: 3 }, 'temperature'],

    ['temperature string', { temperature: '0.5' }, 'temperature'],
    ['model empty', { model: '' }, 'model'],
    ['model spaces', { model: '   ' }, 'model'],
    ['model BOM', { model: '\uFEFF' }, 'model'],
    ['model number', { model: 42 }, 'model'],
    ['preloadToolSchemas 1', { preloadToolSchemas: 1 }, 'preloadToolSchemas'],
    ['preloadToolSchemas string', { preloadToolSchemas: 'true' }, 'preloadToolSchemas'],
    ['preloadToolSchemas null', { preloadToolSchemas: null }, 'preloadToolSchemas'],
    ['toolResultSecretPolicy xxx', { toolResultSecretPolicy: 'xxx' }, 'toolResultSecretPolicy'],
    ['toolResultSecretPolicy 123', { toolResultSecretPolicy: 123 }, 'toolResultSecretPolicy'],
    ['toolResultSecretPolicy null', { toolResultSecretPolicy: null }, 'toolResultSecretPolicy'],
    ['instructions static blank', { instructions: { $expr: "'   '" } }, 'instructions'],
    ['instructions static BOM', { instructions: { $expr: "'\uFEFF'" } }, 'instructions'],
    ['instructions static number', { instructions: { $expr: '42' } }, 'instructions'],
  ]) {
    const res = validateFlowDefinition(makeAgentFlow(extra), { strict: true });
    assert.equal(res.ok, false, label);
    assert.ok(res.findings.some(f => f.rule === 'R08_AGENT_BOUNDS' && f.path.endsWith(`.${field}`)), `${label}: ${JSON.stringify(res.findings)}`);
  }

  assert.equal(validateFlowDefinition(makeAgentFlow({ temperature: Number.NaN }), { strict: true }).ok, false);

  // Legacy replay opt-out preserves pre-V28 pinned flows
  assert.equal(validateFlowDefinition(makeAgentFlow({ maxTotalTokens: 0 }), { allowLegacyApprovals: true }).ok, true);

  // Simulator rejects dynamic instructions resolving to whitespace or non-string with AGENT_MODEL_ERROR
  const dynInstrFlow = makeAgentFlow({ instructions: { $expr: 'trigger.instruction' } });
  for (const [label, payload] of [
    ['spaces', { instruction: '   ' }],
    ['bom', { instruction: '\uFEFF' }],
    ['number', { instruction: 42 }],
    ['null', { instruction: null }],
    ['missing', {}],
  ]) {
    const sim = await simulateFlowDryRun(dynInstrFlow, { triggerPayload: payload, strictKernelExpr: true });
    assert.equal(sim.ok, false, label);
    assert.equal(sim.error, 'AGENT_MODEL_ERROR', label);
  }
  const okSim = await simulateFlowDryRun(dynInstrFlow, { triggerPayload: { instruction: 'Inspect order.' }, strictKernelExpr: true });
  assert.equal(okSim.ok, true, okSim.error);
});
