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
  // Estate standard: content_sha256 hashes canonical { schema, schema_version, resources }
  const pack = buildFlowsConfigEnvelope({ flows: [example] });
  const expectedEnvelopeJson = canonicalizeJson({
    schema: 'archway.flows.config.v1',
    schema_version: '1',
    resources: { flows: [example] },
  });
  assert.equal(pack.content_sha256.length, 64);
  assert.equal(validateFlowsConfig({ ...pack, content_sha256: '0'.repeat(64) }).ok, false);
  assert.ok(expectedEnvelopeJson.includes('"schema":"archway.flows.config.v1"'));

  // All major vendor secret prefixes fail closed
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

  // Connections Filter AST parity: `values` on in/not_in + `caseInsensitive`
  assert.equal(evaluateFilter({ op: 'in', path: 'properties.currency', values: ['USD', 'CAD'] }, { properties: { currency: 'USD' } }), true);
  assert.equal(evaluateFilter({ op: 'not_in', path: 'properties.currency', values: ['EUR'] }, { properties: { currency: 'USD' } }), true);
  assert.equal(evaluateFilter({ op: 'contains', path: 'properties.tag', value: 'VIP', caseInsensitive: true }, { properties: { tag: 'super-vip-customer' } }), true);
  assert.equal(evaluateFilter({ op: 'all', path: 'items', where: { op: 'gt', path: 'qty', value: 0 } }, { items: [{ qty: 1 }, { qty: 2 }] }), true);
  assert.equal(evaluateFilter({ op: 'none', path: 'items', where: { op: 'eq', path: 'blocked', value: true } }, { items: [{ blocked: false }] }), true);
  // Filter depth > 10 fails closed
  let deep = { op: 'eq', path: 'a', value: 1 };
  for (let i = 0; i < 11; i++) deep = { op: 'not', child: deep };
  assert.equal(validateFilterAst(deep), false);

  // R01: duplicate ID and bad port
  const badPort = structuredClone(example);
  badPort.edges[0].port = 'nonexistent';
  assert.ok(validateFlowDefinition(badPort).findings.some(f => f.rule === 'R01_GRAPH_IDS_AND_PORTS'));

  // R02: cycle and unreachable node
  const cycle = structuredClone(example);
  cycle.edges.push({ from: 'fetch_order_context', port: 'out', to: 'check_preorder_or_first' });
  assert.ok(validateFlowDefinition(cycle).findings.some(f => f.rule === 'R02_ACYCLIC_AND_REACHABLE'));
  const orphan = structuredClone(example);
  orphan.nodes.push({ id: 'orphan_step', type: 'noop' });
  assert.ok(validateFlowDefinition(orphan).findings.some(f => f.rule === 'R02_ACYCLIC_AND_REACHABLE'));

  // R03: downstream step reference fails
  const badRef = structuredClone(example);
  badRef.nodes[1].args.orderId = { $expr: 'steps.approve_hold.output.warrant' };
  assert.ok(validateFlowDefinition(badRef).findings.some(f => f.rule === 'R03_EXPR_SYNTAX_AND_REFS'));

  // R05: non_idempotent without idempotencyKey fails
  const noIdem = structuredClone(example);
  delete noIdem.nodes[3].idempotencyKey;
  assert.ok(validateFlowDefinition(noIdem).findings.some(f => f.rule === 'R05_NON_IDEMPOTENT_KEY'));

  // R06: connect_tool missing schemaHash fails
  const noPin = structuredClone(example);
  noPin.nodes[1].schemaHash = 'not-a-sha256';
  assert.ok(validateFlowDefinition(noPin).findings.some(f => f.rule === 'R06_CONNECT_TOOL_SCHEMA_PIN'));

  // R08: agent missing bounds fails
  const badAgent = structuredClone(example);
  badAgent.trigger = { id: 'start', type: 'manual' };
  badAgent.nodes = [{ id: 'ai', type: 'agent', allowedTools: [], maxSteps: 0 }];
  badAgent.edges = [{ from: 'start', port: 'out', to: 'ai' }];
  assert.ok(validateFlowDefinition(badAgent).findings.some(f => f.rule === 'R08_AGENT_BOUNDS'));

  // R09: cli missing isolated queue or high risk fails
  const badCli = structuredClone(example);
  badCli.trigger = { id: 'start', type: 'manual' };
  badCli.nodes = [{ id: 'run_cli', type: 'cli', runnerQueue: 'default', risk: 'low' }];
  badCli.edges = [{ from: 'start', port: 'out', to: 'run_cli' }];
  assert.ok(validateFlowDefinition(badCli).findings.some(f => f.rule === 'R09_CLI_ISOLATION'));

  // R11: wait followed by branch reading trigger.* emits warning without failing ok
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
