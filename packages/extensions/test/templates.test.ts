import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import {
  evaluateFilter, simulateFlowDryRun, validateFlowDefinition, type FlowDefinition,
} from '@archwayai/flows-config';
import { toolDigest, validateFlow, validateFlowWithSchemas } from '@archwayai/flows-kernel-wasm';
import {
  createEstateExtensionRegistry, ESTATE_EXTENSION_MANIFESTS, ExtensionRegistry, FLOW_TEMPLATES,
  getFlowTemplate, isObject, listFlowTemplates, matchesJsonSchema, validateFlowExtensionManifest,
  validateJsonSchema, type JsonSchema,
} from '../dist/index.js';

const registry = createEstateExtensionRegistry();
const tools = registry.exportConnectToolDescriptors();
const schemas = registry.exportKernelToolSchemas();
const slackHash = 'sha256:ee623f4098f7c59f50bd8b3a6d2a790606016d99b2b676cc76df62fd2acb9fbb';

test('all seven estate manifests validate and register together without collisions', () => {
  const extensions = new ExtensionRegistry();
  for (const manifest of ESTATE_EXTENSION_MANIFESTS) {
    const result = validateFlowExtensionManifest(manifest);
    assert.deepEqual(result.findings, []);
    assert.ok(result.ok);
    const registration = extensions.register(manifest);
    assert.deepEqual(registration.findings, []);
    assert.ok(registration.ok);
  }
  assert.deepEqual(extensions.listManifests().map(m => m.appSlug),
    ['commerce', 'subscriptions', 'reviews', 'campaigns', 'convert', 'helpdesk', 'crm']);
  assert.deepEqual(extensions.listManifests(), registry.listManifests());
});

test('first-party registry pins match Rust tool digests, including agent and approval tools', async () => {
  for (const [name, descriptor] of Object.entries(tools)) {
    assert.equal(descriptor.schemaHash, await toolDigest(schemas[name]), name);
  }
});

const routes: Record<string, string[]> = {
  'commerce-high-value-order-hold': [
    'order_created', 'commerce_get_order', 'approval', 'commerce_hold_fulfillment', 'slack_postMessage',
  ],
  'commerce-inventory-low-restock': ['inventory_low', 'commerce_get_locations', 'branch', 'POST'],
  'commerce-vip-tier-tag': ['order_paid', 'switch', 'commerce_add_order_tag'],
  'commerce-unfulfilled-sla-escalation': [
    'order_paid', 'wait', 'commerce_get_order', 'branch', 'helpdesk_add_internal_note',
  ],
  'subscriptions-dunning-recovery': [
    'billing_attempt_failed', 'wait', 'subscriptions_get_contract', 'branch', 'approval', 'subscriptions_retry_billing',
  ],
  'subscriptions-churn-save': [
    'subscription_cancelled', 'subscriptions_get_contract', 'branch', 'approval',
    'subscriptions_apply_retention_offer', 'helpdesk_tag_ticket',
  ],
  'reviews-negative-sla-alert': [
    'review_published', 'reviews_get_product_summary', 'helpdesk_add_internal_note', 'slack_postMessage',
  ],
  'reviews-moderation-approval': [
    'moderation_flagged_day_3', 'reviews_get_review', 'branch', 'approval', 'reviews_hide_review',
  ],
  'campaigns-deliverability-circuit-breaker': [
    'deliverability_alert', 'campaigns_get_campaign', 'branch', 'approval', 'campaigns_pause_campaign', 'slack_postMessage',
  ],
  'convert-guardrail-auto-pause': [
    'guardrail_breached', 'convert_get_experiment', 'branch', 'approval', 'convert_pause_experiment', 'slack_postMessage',
  ],
  'helpdesk-vip-ai-triage': [
    'ticket_created', 'helpdesk_get_customer_history', 'agent', 'helpdesk_add_internal_note',
    'helpdesk_tag_ticket', 'helpdesk_assign_queue',
  ],
  'ops-webhook-sync-enrichment': ['webhook', 'transform', 'branch', 'GET', 'respond_to_webhook'],
  'crm-inbound-lead-routing': ['webhook', 'crm_route_inbound_lead', 'slack_postMessage', 'respond_to_webhook'],
  'crm-b2b-deal-to-quote': ['crm_deal_stage_changed', 'crm_get_deal', 'branch', 'approval', 'crm_issue_quote'],
  'crm-renewal-risk-escalation': ['billing_attempt_failed', 'crm_create_task', 'slack_postMessage'],
};

test('the catalog, packaged JSON and example JSON agree byte for byte and lookups are isolated', () => {
  const examples = new URL('../../../examples/templates/', import.meta.url);
  const packaged = new URL('../src/templates/', import.meta.url);
  const filenames = Object.keys(routes).map(slug => slug + '.flow.json').sort();
  assert.equal(FLOW_TEMPLATES.length, 15);
  assert.equal(new Set(FLOW_TEMPLATES.map(t => t.id)).size, 15);
  assert.deepEqual(FLOW_TEMPLATES.map(t => t.slug).sort(), Object.keys(routes).sort());
  for (const dir of [examples, packaged]) {
    assert.deepEqual(readdirSync(dir).filter(s => s.endsWith('.flow.json')).sort(), filenames);
  }
  for (const template of FLOW_TEMPLATES) {
    const { slug, definition } = template;
    const file = slug + '.flow.json';
    const source = readFileSync(new URL(file, packaged));
    assert.deepEqual(readFileSync(new URL(file, examples)), source, file);
    assert.deepEqual(definition, JSON.parse(source.toString('utf8')), file);
    assert.equal(definition.slug, slug);
    assert.equal(template.title, definition.title);
    assert.equal(template.description, definition.description);
    assert.ok(template.category && template.apps.length && template.tags.length);
    const copy = getFlowTemplate(slug);
    assert.ok(copy);
    assert.deepEqual(copy, template);
    assert.notEqual(copy.apps, template.apps);
    assert.notEqual(copy.tags, template.tags);
    copy.definition.nodes[0]!.id = 'edited';
    assert.notEqual(template.definition.nodes[0]!.id, 'edited');
    assert.deepEqual(getFlowTemplate(slug), template);
  }
  assert.equal(getFlowTemplate('unknown'), undefined);
});

test('the shared catalog is deeply frozen and each listing can be edited independently', () => {
  function checkFrozen(value: unknown): void {
    if (value === null || typeof value !== 'object') return;
    assert.ok(Object.isFrozen(value));
    Object.values(value).forEach(checkFrozen);
  }
  checkFrozen(FLOW_TEMPLATES);
  assert.throws(() => { FLOW_TEMPLATES[0]!.definition.nodes[0]!.id = 'edited'; }, TypeError);
  const first = listFlowTemplates();
  const second = listFlowTemplates();
  assert.deepEqual(first, FLOW_TEMPLATES);
  for (const entry of first) entry.definition.nodes[0]!.id = 'edited';
  first.pop();
  assert.deepEqual(second, FLOW_TEMPLATES);
  assert.deepEqual(listFlowTemplates(), FLOW_TEMPLATES);
});

function checkLayoutAndFixtures(flow: FlowDefinition) {
  const positions = flow.ui?.positions;
  assert.ok(isObject(positions));
  for (const { id } of [flow.trigger, ...flow.nodes]) {
    const point = positions[id];
    assert.ok(isObject(point) && Number.isSafeInteger(point.x) && Number.isSafeInteger(point.y), id);
  }
  const event = flow.pinData?.[flow.trigger.id];
  assert.ok(isObject(event));
  if (flow.trigger.filter) assert.ok(evaluateFilter(flow.trigger.filter, event));
  if (flow.trigger.type === 'connections_event') {
    assert.ok(event.event_id);
    assert.ok(flow.trigger.eventName, flow.slug);
    const trigger = registry.getTriggerByEventName(flow.trigger.eventName);
    assert.ok(trigger, flow.trigger.eventName);
    assert.ok(matchesJsonSchema(event.properties, trigger.propertiesSchema), trigger.id);
  }
}

function checkTools(flow: FlowDefinition) {
  for (const node of flow.nodes) {
    if (node.sideEffects === 'non_idempotent' ||
        (node.type === 'http_request' && !['GET', 'HEAD', 'OPTIONS'].includes(String(node.method)))) {
      const key = node.idempotencyKey;
      assert.ok(isObject(key) && typeof key.$expr === 'string', node.id);
      assert.match(key.$expr, /\b(trigger|steps)\./, node.id);
    }
    if (node.type === 'http_request') {
      assert.ok(isObject(node.headers) && isObject(node.headers.Authorization));
      assert.ok(node.headers.Authorization.$secretRef);
      if (node.method === 'GET') assert.equal(node.sideEffects, 'none');
    }
    if (!['connect_tool', 'query', 'refresh_entity'].includes(node.type)) continue;
    assert.ok(typeof node.tool === 'string');
    if (node.tool === 'slack_postMessage') {
      assert.equal(node.schemaHash, slackHash);
      continue;
    }
    const descriptor = tools[node.tool];
    assert.ok(descriptor, node.tool);
    assert.equal(node.schemaHash, descriptor.schemaHash, node.tool);
    assert.equal(node.sideEffects, descriptor.sideEffects, node.tool);
    if (node.type !== 'connect_tool') assert.equal(descriptor.kind, 'query');
    const output = flow.pinData?.[node.id];
    if (descriptor.kind === 'query' || output !== undefined) {
      assert.ok(matchesJsonSchema(output, descriptor.outputSchema), node.id);
    }
  }
}

async function checkApproval(flow: FlowDefinition, approval: FlowDefinition['nodes'][number]) {
  const target = (port: string) => {
    const edges = flow.edges.filter(e => e.from === approval.id && e.port === port);
    assert.equal(edges.length, 1, port);
    const node = flow.nodes.find(n => n.id === edges[0]!.to);
    assert.ok(node);
    return node;
  };
  const write = target('approved');
  assert.equal(write.type, 'connect_tool');
  assert.equal(write.tool, approval.governedTool);
  const descriptor = tools[String(approval.governedTool)];
  assert.ok(descriptor && descriptor.kind === 'action');
  assert.equal(approval.risk, descriptor.defaultRisk);
  assert.equal(approval.governedSchemaHash, descriptor.schemaHash);
  assert.equal(write.schemaHash, approval.governedSchemaHash);
  assert.deepEqual(write.args, approval.governedArgs);
  const warrant = `steps.${approval.id}.output.warrant`;
  const approvedDownstream = new Set<string>();
  const queue = flow.edges.filter(e => e.from === approval.id && e.port === 'approved').map(e => e.to);
  while (queue.length) {
    const id = queue.shift()!;
    if (approvedDownstream.has(id)) continue;
    approvedDownstream.add(id);
    for (const edge of flow.edges.filter(e => e.from === id)) queue.push(edge.to);
  }
  const warrantConsumers = flow.nodes.filter(n => isObject(n.warrantRef) && n.warrantRef.$expr === warrant);
  assert.deepEqual(warrantConsumers.map(n => n.id), [write.id]);
  for (const id of approvedDownstream) {
    const downstream = flow.nodes.find(n => n.id === id);
    if (downstream?.type === 'connect_tool' && downstream.sideEffects === 'non_idempotent') {
      assert.ok(isObject(downstream.warrantRef) && typeof downstream.warrantRef.$expr === 'string', `${flow.slug}: ${id} follows approval without warrantRef`);
    }
  }
  assert.deepEqual(write.warrantRef, { $expr: warrant });
  assert.deepEqual(write.idempotencyKey, { $expr: warrant + '.actionId' });
  if (write.tool === 'subscriptions_retry_billing') {
    assert.ok(isObject(write.args));
    assert.deepEqual(write.args.amount_cents, { $expr: 'steps.refresh_contract.output.amount_cents' });
    assert.deepEqual(approval.amountCents, write.args.amount_cents);
  }
  if (write.tool === 'subscriptions_apply_retention_offer') {
    assert.equal(approval.risk, 'high');
    assert.ok(isObject(write.args) && isObject(approval.input));
    assert.deepEqual(approval.target, write.args.contract_id);
    assert.deepEqual(approval.amountCents, write.args.discount_cents);
    assert.deepEqual(approval.input.discount_cents, write.args.discount_cents);
    assert.deepEqual(approval.input.offer_code, write.args.offer_code);
  }
  for (const decision of ['rejected', 'expired']) {
    const fallback = target(decision);
    const run = await simulateFlowDryRun(flow, { pinData: { [approval.id]: { decision } } });
    assert.ok(run.ok, run.error);
    assert.equal(run.executedExternalWrites, 0);
    const writes = run.steps.filter(s => s.skippedWrite);
    assert.deepEqual(writes.map(s => s.nodeId), [fallback.id], decision);
    assert.notEqual(fallback.id, write.id);
    assert.notEqual(fallback.tool, write.tool);
  }
}

for (const { slug, definition: flow } of FLOW_TEMPLATES) {
  test(`${slug} validates, pins its tools and simulates without external writes`, async () => {
    assert.deepEqual(validateFlowDefinition(flow), { ok: true, findings: [] });
    const clean = { valid: true, errors: [], warnings: [] };
    assert.deepEqual(await validateFlow(flow), clean);
    assert.deepEqual(await validateFlowWithSchemas(flow, schemas), clean);
    checkLayoutAndFixtures(flow);
    checkTools(flow);
    const run = await simulateFlowDryRun(flow);
    assert.equal(run.ok, true, run.error);
    assert.equal(run.dryRun, true);
    assert.equal(run.executedExternalWrites, 0);
    assert.equal(run.finalStatus, 'succeeded');
    const steps = run.steps.map(step => flow.nodes.find(node => node.id === step.nodeId)!);
    assert.deepEqual([
      flow.trigger.eventName ?? flow.trigger.type, ...steps.map(n => n.tool ?? n.method ?? n.type),
    ], routes[slug]);
    for (const approval of flow.nodes.filter(n => n.type === 'approval')) {
      await checkApproval(flow, approval);
    }
    if (slug === 'ops-webhook-sync-enrichment') {
      assert.deepEqual(flow.trigger.webhookSecretRef, { $secretRef: 'vault:webhooks/ops-sync-signing' });
      assert.deepEqual(run.webhookResponse, {
        status: 200, headers: { 'Content-Type': 'application/json' },
        body: { request_id: 'req_8402', warehouse_code: 'PDX', region: 'US-West' },
      });
    }
  });
}

function checkRequiredFields(schema: JsonSchema, fields: string[]) {
  assert.equal(schema.additionalProperties, false);
  assert.ok(isObject(schema.properties) && Array.isArray(schema.required));
  assert.deepEqual(new Set(Object.keys(schema.properties)), new Set(fields));
  assert.deepEqual(new Set(schema.required), new Set(fields));
}

test('restock requires the complete inventory event and forwards both stock quantities', () => {
  const trigger = registry.getTriggerByEventName('inventory_low')!;
  assert.equal(trigger.id, 'commerce.inventory_low');
  const properties = {
    sku: 'MUG', variant_id: 'v1', location_id: 'loc1', available_quantity: 0, reorder_threshold: 1,
  };
  assert.ok(matchesJsonSchema(properties, trigger.propertiesSchema));
  for (const invalid of [{ available_quantity: -1 }, { reorder_threshold: 0 }, { available: 1 }]) {
    assert.equal(matchesJsonSchema({ ...properties, ...invalid }, trigger.propertiesSchema), false);
  }
  checkRequiredFields(trigger.propertiesSchema, Object.keys(properties));
  const flow = getFlowTemplate('commerce-inventory-low-restock')!.definition;
  const post = flow.nodes.find(n => n.type === 'http_request');
  assert.ok(post && isObject(post.body));
  assert.deepEqual(post.body.available, { $expr: 'trigger.properties.available_quantity' });
  assert.deepEqual(post.body.reorder_point, { $expr: 'trigger.properties.reorder_threshold' });
});

test('only an allowed warehouse code can reach the lookup header', async () => {
  const flow = getFlowTemplate('ops-webhook-sync-enrichment')!.definition;
  const lookup = flow.nodes.find(n => n.type === 'http_request');
  assert.ok(lookup && isObject(lookup.headers));
  assert.deepEqual(lookup.headers['X-Warehouse-Code'], { $expr: 'steps.normalize.output.warehouse_code' });
  for (const warehouse_code of ['', 'UNKNOWN', 'PDX\r\nX-Other: injected', 'A'.repeat(1024)]) {
    const run = await simulateFlowDryRun(flow, { triggerPayload: { request_id: 'req_1', warehouse_code } });
    assert.ok(run.ok, run.error);
    assert.equal(run.steps.some(s => s.type === 'http_request'), false);
    assert.equal(run.webhookResponse?.status, 400);
  }
});

test('the approved retention offer uses the refreshed contract and the exact discount', async () => {
  const flow = getFlowTemplate('subscriptions-churn-save')!.definition;
  const contract = flow.pinData?.get_contract;
  assert.ok(isObject(contract));
  const action = registry.getAction('subscriptions.apply_retention_offer')!;
  assert.equal(action.sideEffects, 'non_idempotent');
  assert.equal(action.defaultRisk, 'high');
  const args = { contract_id: 'contract_456', offer_code: 'save_15_pct', discount_cents: 1500 };
  checkRequiredFields(action.inputSchema, Object.keys(args));
  for (const offer_code of ['save_15_pct', 'pause_30_days', 'free_shipping_next']) {
    assert.ok(matchesJsonSchema({ ...args, offer_code, discount_cents: 1 }, action.inputSchema));
  }
  for (const invalid of [{ discount_cents: 0 }, { discount_cents: 1.5 }, { offer_code: 'other' }, { extra: 1 }]) {
    assert.equal(matchesJsonSchema({ ...args, ...invalid }, action.inputSchema), false);
  }
  const simulate = (amount_cents: number) => simulateFlowDryRun(flow, {
    pinData: { get_contract: { ...contract, contract_id: args.contract_id, amount_cents } },
  });
  const approved = await simulate(10000);
  assert.ok(approved.ok, approved.error);
  const write = approved.steps.find(s => s.skippedWrite)?.output;
  assert.ok(isObject(write));
  assert.deepEqual(write.args, args);
  const belowThreshold = await simulate(9999);
  assert.ok(belowThreshold.ok, belowThreshold.error);
  assert.deepEqual(belowThreshold.steps.map(s => s.type), ['query', 'branch']);
});

test('moderation checks the flagged review and skips resolved, dismissed or hidden reviews', async () => {
  const flow = getFlowTemplate('reviews-moderation-approval')!.definition;
  const refresh = flow.nodes.find(n => n.tool === 'reviews_get_review');
  assert.ok(refresh);
  assert.deepEqual(refresh.args, { review_id: { $expr: 'trigger.properties.review_id' } });
  const review = flow.pinData?.[refresh.id];
  assert.ok(isObject(review));
  const query = registry.getQuery('reviews.get_review')!;
  assert.equal(query.sideEffects, 'none');
  checkRequiredFields(query.inputSchema, ['review_id']);
  checkRequiredFields(query.outputSchema, ['review_id', 'product_id', 'rating', 'status', 'alert_status', 'created_at']);
  assert.ok(matchesJsonSchema({ review_id: review.review_id }, query.inputSchema));
  for (const invalid of [{ rating: 0 }, { rating: 6 }, { status: 'other' }, { alert_status: 'other' }, { body: 'text' }]) {
    assert.equal(matchesJsonSchema({ ...review, ...invalid }, query.outputSchema), false);
  }
  for (const [status, alert_status, shouldApprove] of [
    ['published', 'pending', true], ['pending', 'resolved', false],
    ['pending', 'dismissed', false], ['hidden', 'pending', false],
  ] as const) {
    const current = { ...review, status, alert_status };
    assert.ok(matchesJsonSchema(current, query.outputSchema));
    const run = await simulateFlowDryRun(flow, { pinData: { [refresh.id]: current } });
    assert.ok(run.ok, run.error);
    assert.equal(run.steps.some(s => s.type === 'approval'), shouldApprove);
    assert.equal(run.steps.some(s => s.skippedWrite), shouldApprove);
  }
});

test('review flows exclude personal fields and restrict hiding to an approved moderation reason', () => {
  const pii = /email|name|phone|(^|_)ip($|_)|address|body/i;
  function inspect(value: unknown): void {
    if (typeof value === 'string') {
      assert.doesNotMatch(value, /[\w.+-]+@[\w.-]+|\b(?:\d{1,3}\.){3}\d{1,3}\b|\b\d{3}[-. ]\d{3}[-. ]\d{4}\b/);
      for (const path of value.match(/(?:trigger|steps)(?:\.\w+)+/g) ?? []) {
        for (const field of path.split('.')) assert.doesNotMatch(field, pii);
      }
    } else if (Array.isArray(value)) {
      value.forEach(inspect);
    } else if (isObject(value)) {
      for (const [key, child] of Object.entries(value)) {
        assert.doesNotMatch(key, pii);
        inspect(child);
      }
    }
  }
  const alert = getFlowTemplate('reviews-negative-sla-alert')!.definition;
  const moderation = getFlowTemplate('reviews-moderation-approval')!.definition;
  for (const flow of [alert, moderation]) {
    const { eventName, ...trigger } = flow.trigger;
    assert.ok(eventName);
    inspect({ ...flow, trigger });
  }
  assert.deepEqual(alert.trigger.filter, { op: 'lte', path: 'properties.rating', value: 2 });
  const hide = moderation.nodes.find(n => n.tool === 'reviews_hide_review');
  assert.ok(hide && isObject(hide.args));
  assert.deepEqual(hide.args.review_id, { $expr: 'trigger.properties.review_id' });
  assert.equal(hide.args.moderation_reason_code, 'fake_or_incentivized');
  assert.ok(matchesJsonSchema({ ...hide.args, review_id: 'review_123' }, tools.reviews_hide_review!.inputSchema));
});

test('VIP triage can only read Helpdesk data and returns a closed, bounded assessment', () => {
  const flow = getFlowTemplate('helpdesk-vip-ai-triage')!.definition;
  const agent = flow.nodes.find(n => n.type === 'agent');
  assert.ok(agent);
  assert.ok(isObject(agent.input));
  assert.deepEqual(agent.input.customer_id, { $expr: 'trigger.properties.customer_id' });
  assert.equal(agent.maxSteps, 4);
  assert.equal(agent.timeoutMs, 30000);
  assert.equal(agent.allowGovernedWrites, false);
  assert.equal(agent.sideEffects, 'none');
  const allowed = ['helpdesk_get_ticket', 'helpdesk_get_customer_history'];
  assert.deepEqual(agent.allowedTools, allowed);
  assert.ok(isObject(agent.schemaHashes));
  for (const name of allowed) {
    assert.equal(tools[name]?.sideEffects, 'none');
    assert.equal(agent.schemaHashes[name], tools[name]?.schemaHash);
  }
  assert.ok(validateJsonSchema(agent.outputSchema));
  assert.equal(agent.outputSchema.additionalProperties, false);
  assert.ok(matchesJsonSchema(flow.pinData?.[agent.id], agent.outputSchema));
});

test('waits use current entity state and suppress writes when the situation changes', async () => {
  for (const [slug, changed] of [
    ['commerce-unfulfilled-sla-escalation', { fulfillment_status: 'fulfilled' }],
    ['subscriptions-dunning-recovery', { status: 'cancelled' }],
  ] as const) {
    const flow = getFlowTemplate(slug)!.definition;
    const refresh = flow.nodes.find(n => n.type === 'refresh_entity');
    const branch = flow.nodes.find(n => n.type === 'branch');
    assert.ok(refresh && branch);
    assert.doesNotMatch(JSON.stringify(branch), /trigger\./);
    const original = flow.pinData?.[refresh.id];
    assert.ok(isObject(original));
    const run = await simulateFlowDryRun(flow, { pinData: { [refresh.id]: { ...original, ...changed } } });
    assert.ok(run.ok);
    assert.deepEqual(run.steps.map(s => s.type), ['wait', 'refresh_entity', 'branch']);
  }
});

test('spend thresholds select exactly one tier tag', async () => {
  const flow = getFlowTemplate('commerce-vip-tier-tag')!.definition;
  for (const [total_cents, tag] of [[50000, 'spend-platinum'], [20000, 'spend-gold'], [19999, 'spend-standard']] as const) {
    const run = await simulateFlowDryRun(flow, { triggerPayload: { properties: { order_id: 'ord_1', total_cents } } });
    assert.ok(run.ok);
    const writes = run.steps.filter(s => s.skippedWrite);
    assert.equal(writes.length, 1);
    const output = writes[0]!.output;
    assert.ok(isObject(output));
    assert.deepEqual(output.args, { order_id: 'ord_1', tag });
  }
});
