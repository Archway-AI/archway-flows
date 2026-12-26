import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import {
  evaluateFilter, scanRawSecrets, simulateFlowDryRun, validateFlowDefinition, type FlowDefinition,
} from '@archwayai/flows-config';
import { toolDigest, validateFlow, validateFlowWithSchemas } from '@archwayai/flows-kernel-wasm';
import {
  createEstateExtensionRegistry, CROSS_ESTATE_FLOW_TEMPLATES, ESTATE_EXTENSION_MANIFESTS, ExtensionRegistry,
  FLOW_TEMPLATES, getFlowTemplate, isObject, listFlowTemplates, matchesJsonSchema, validateFlowExtensionManifest,
  validateJsonSchema, type JsonSchema,
} from '../dist/index.js';

const registry = createEstateExtensionRegistry();
const tools = registry.exportConnectToolDescriptors();
const schemas = registry.exportKernelToolSchemas();
const ALL_TEMPLATES = [...FLOW_TEMPLATES, ...CROSS_ESTATE_FLOW_TEMPLATES];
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
    'billing_attempt_failed', 'wait', 'archway-subscriptions-flows__subscriptions_get_contract', 'branch', 'archway-subscriptions-flows__subscriptions_check_recovery_attempt',
    'code', 'branch', 'approval', 'archway-subscriptions-flows__subscriptions_get_contract', 'archway-subscriptions-flows__subscriptions_check_recovery_attempt',
    'code', 'branch', 'subscriptions_retry_billing',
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
  'estate-vip-churn-rescue': [
    'cancellation_requested', 'subscriptions_get_contract_health', 'crm_get_account_health', 'compare_datasets', 'compare_datasets', 'code', 'branch',
    'code', 'helpdesk_create_ticket', 'code', 'branch', 'crm_create_task', 'campaigns_pause_profile_promotions', 'code', 'branch',
    'approval', 'subscriptions_apply_retention_offer_if_unchanged', 'code', 'switch', 'helpdesk_tag_ticket',
  ],
  'estate-negative-review-escalation': [
    'review_published', 'reviews_get_review_state', 'code', 'switch', 'commerce_get_order', 'compare_datasets', 'crm_get_account_health',
    'code', 'branch', 'switch', 'helpdesk_create_ticket_if_no_open', 'code', 'branch', 'crm_log_activity', 'campaigns_add_suppression_tag',
  ],
  'estate-convert-high-intent-crm-handoff': [
    'high_intent_abandoned', 'code', 'branch', 'wait', 'convert_get_visitor_funnel', 'convert_get_experiment_state',
    'compare_datasets', 'crm_get_account_health', 'compare_datasets', 'code', 'branch', 'crm_upsert_deal', 'code', 'branch', 'crm_log_activity',
    'campaigns_get_profile_state', 'compare_datasets', 'code', 'branch', 'campaigns_enroll_journey',
  ],
};
const crossEstateSlugs = [
  'estate-vip-churn-rescue', 'estate-negative-review-escalation', 'estate-convert-high-intent-crm-handoff',
];

test('the catalog, packaged JSON and example JSON agree byte for byte and lookups are isolated', () => {
  const examples = new URL('../../../examples/templates/', import.meta.url);
  const packaged = new URL('../src/templates/', import.meta.url);
  const filenames = Object.keys(routes).map(slug => slug + '.flow.json').sort();
  assert.equal(FLOW_TEMPLATES.length, 15);
  assert.deepEqual(CROSS_ESTATE_FLOW_TEMPLATES.map(t => t.slug), crossEstateSlugs);
  assert.equal(new Set(ALL_TEMPLATES.map(t => t.id)).size, 18);
  assert.deepEqual(ALL_TEMPLATES.map(t => t.slug).sort(), Object.keys(routes).sort());
  assert.deepEqual(listFlowTemplates().map(t => t.slug), ALL_TEMPLATES.map(t => t.slug));
  for (const dir of [examples, packaged]) {
    assert.deepEqual(readdirSync(dir).filter(s => s.endsWith('.flow.json')).sort(), filenames);
  }
  for (const template of ALL_TEMPLATES) {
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
  checkFrozen(CROSS_ESTATE_FLOW_TEMPLATES);
  assert.throws(() => { FLOW_TEMPLATES[0]!.definition.nodes[0]!.id = 'edited'; }, TypeError);
  assert.throws(() => { CROSS_ESTATE_FLOW_TEMPLATES[0]!.definition.nodes[0]!.id = 'edited'; }, TypeError);
  const first = listFlowTemplates();
  const second = listFlowTemplates();
  assert.deepEqual(first, ALL_TEMPLATES);
  for (const entry of first) entry.definition.nodes[0]!.id = 'edited';
  first.pop();
  assert.deepEqual(second, ALL_TEMPLATES);
  assert.deepEqual(listFlowTemplates(), ALL_TEMPLATES);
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
  let write = target('approved');
  while (write.type !== 'connect_tool') {
    const onward = flow.edges.filter(e => e.from === write.id && ['out', 'true'].includes(e.port));
    assert.equal(onward.length, 1, write.id);
    const next = flow.nodes.find(n => n.id === onward[0]!.to);
    assert.ok(next, write.id);
    write = next;
  }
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
  if (write.tool === 'subscriptions_apply_retention_offer_if_unchanged') {
    assert.equal(approval.risk, 'high');
    assert.ok(isObject(write.args) && isObject(approval.input));
    assert.deepEqual(approval.target, write.args.contract_id);
    assert.deepEqual(approval.amountCents, { $expr: 'steps.compute_discount.output.discount_cents' });
    for (const key of [
      'offer_code', 'discount_percent', 'expected_cancellation_request_id', 'expected_contract_revision',
      'expected_customer_id', 'expected_amount_cents', 'expected_currency', 'expected_next_billing_at',
    ]) {
      assert.deepEqual(approval.input[key], write.args[key], key);
    }
  }
  for (const decision of ['rejected', 'expired']) {
    const fallback = target(decision);
    const run = await simulateFlowDryRun(flow, { pinData: { [approval.id]: { decision } } });
    assert.ok(run.ok, run.error);
    assert.equal(run.executedExternalWrites, 0);
    const decided = run.steps.findIndex(s => s.nodeId === approval.id);
    assert.ok(decided >= 0, decision);
    const toolFallbackWrites = run.steps
      .slice(decided + 1)
      .filter(s => s.skippedWrite && flow.nodes.find(n => n.id === s.nodeId)?.type === 'connect_tool');
    if (fallback.type === 'connect_tool') {
      assert.deepEqual(toolFallbackWrites.map(s => s.nodeId), [fallback.id], decision);
    } else {
      assert.equal(toolFallbackWrites.length, 1, decision);
    }
    const resolvedFallback = flow.nodes.find(n => n.id === toolFallbackWrites[0]!.nodeId)!;
    const approved = await simulateFlowDryRun(flow);
    assert.ok(approved.ok, approved.error);
    assert.deepEqual(
      run.steps.slice(0, decided).map(s => s.nodeId),
      approved.steps.slice(0, approved.steps.findIndex(s => s.nodeId === approval.id)).map(s => s.nodeId),
      decision,
    );
    assert.notEqual(resolvedFallback.id, write.id);
    assert.notEqual(resolvedFallback.tool, write.tool);
  }
}

for (const { slug, definition: flow } of ALL_TEMPLATES) {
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

test('retry eligibility is checked before approval and again before the governed write', async () => {
  const flow = getFlowTemplate('subscriptions-dunning-recovery')!.definition;
  const event = flow.pinData?.on_event;
  const contract = flow.pinData?.refresh_contract;
  const balance = flow.pinData?.refresh_balance;
  assert.ok(isObject(event) && isObject(event.properties) && isObject(contract) && isObject(balance));
  for (const id of ['refresh_balance', 'confirm_balance']) {
    const lookup = flow.nodes.find(n => n.id === id)!;
    assert.equal(lookup.type, 'refresh_entity');
    assert.equal(lookup.tool, 'archway-subscriptions-flows__subscriptions_check_recovery_attempt');
    assert.deepEqual(lookup.args, {
      contract_id: { $expr: 'trigger.properties.contract_id' },
      billing_attempt_id: { $expr: 'trigger.properties.billing_attempt_id' },
    });
  }
  const input = { event: event.properties, contract, balance, approved: balance };
  for (const id of ['check_due', 'check_approved_retry']) {
    const node = flow.nodes.find(n => n.id === id)!;
    assert.deepEqual(runCodeNode(node, input), { valid: true });
    for (const change of [
      { dunning_status: 'recovered' }, { dunning_status: 'retrying' }, { next_retry_at: '2026-01-03T00:00:00Z' },
      { contract_id: 'another' }, { amount_due_cents: 0 }, { amount_due_cents: 2400 }, { currency: 'CAD' },
      { last_failure_reason_code: 'stolen_card' }, { failed_attempt_count: 2 },
      { attempt_matches: false }, { charge_id: '' }, { cycle_index: -1 }, { contract_version: null },
      { attempt_seq: 0 }, { charge_version: 0 }, { selling_plan_id: 'other' }, { contract_status: 'paused' },
      ...(id === 'check_approved_retry' ? [{ updated_at: '2026-01-02T00:00:00Z' },
        { charge_id: 'replacement' }, { cycle_index: 2 }, { attempt_seq: 2 }, { contract_version: 3 }, { charge_version: 4 }] : []),
    ]) {
      assert.deepEqual(runCodeNode(node, { ...input, balance: { ...balance, ...change } }), { valid: false });
    }
    assert.deepEqual(runCodeNode(node, { ...input, contract: { ...contract, status: 'cancelled' } }), { valid: false });
    const run = await simulateFlowDryRun(flow, { pinData: { [id]: { valid: false } } });
    assert.ok(run.ok, run.error);
    assert.equal(run.steps.some(s => s.nodeId === 'approve_retry'), id === 'check_approved_retry');
    assert.equal(run.steps.some(s => s.nodeId === 'retry_billing'), false);
  }
});

test('exhaustion on a paused contract routes to review without approval or a charge', async () => {
  const flow = getFlowTemplate('subscriptions-dunning-recovery')!.definition;
  const event = flow.pinData?.on_event;
  const current = flow.pinData?.refresh_contract;
  const balance = flow.pinData?.refresh_balance;
  assert.ok(isObject(event) && isObject(event.properties) && isObject(current) && isObject(balance));
  const contract = { ...current, status: 'paused' };
  const check = flow.nodes.find(n => n.id === 'check_due')!;
  for (const recovered of [false, true]) {
    const state = recovered ? { ...balance, dunning_status: 'recovered' } : { ...balance, contract_status: 'paused' };
    const decision = runCodeNode(check, { event: event.properties, contract, balance: state });
    assert.deepEqual(decision, recovered ? { valid: false } : { valid: false, pausedReview: true });
    const run = await simulateFlowDryRun(flow, { pinData: {
      refresh_contract: contract, refresh_balance: state, check_due: recovered ? { valid: false } : { valid: false, pausedReview: true },
    } });
    assert.ok(run.ok, run.error);
    assert.equal(run.steps.some(s => s.nodeId === 'notify_paused'), !recovered);
    assert.equal(run.steps.some(s => s.nodeId === 'approve_retry' || s.nodeId === 'retry_billing'), false);
  }
});

test('a USD win-back stops on reactivation or another currency', async () => {
  const flow = getFlowTemplate('subscriptions-churn-save')!.definition;
  const contract = flow.pinData?.get_contract;
  assert.ok(isObject(contract));
  for (const change of [{ status: 'active' }, { status: 'paused' }, { currency: 'JPY' }, { currency: 'EUR' }]) {
    const run = await simulateFlowDryRun(flow, { pinData: { get_contract: { ...contract, ...change } } });
    assert.ok(run.ok, run.error);
    assert.deepEqual(run.steps.map(s => s.type), ['query', 'branch']);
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

function crossEstateFlow(slug: string): FlowDefinition {
  const template = CROSS_ESTATE_FLOW_TEMPLATES.find(entry => entry.slug === slug);
  assert.ok(template, slug);
  return structuredClone(template.definition);
}

function reachableFrom(flow: FlowDefinition, start: string): Set<string> {
  const seen = new Set<string>();
  const queue = flow.edges.filter(e => e.from === start).map(e => e.to);
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const edge of flow.edges.filter(e => e.from === id)) queue.push(edge.to);
  }
  return seen;
}

function collectExpressions(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach(child => collectExpressions(child, out));
  else if (isObject(value)) {
    if (typeof value.$expr === 'string') out.push(value.$expr);
    for (const child of Object.values(value)) collectExpressions(child, out);
  }
  return out;
}

for (const slug of crossEstateSlugs) {
  test(`${slug} is clean in TypeScript and Rust and simulates with zero external writes`, async () => {
    const flow = crossEstateFlow(slug);
    assert.deepEqual(validateFlowDefinition(flow), { ok: true, findings: [] });
    const clean = { valid: true, errors: [], warnings: [] };
    assert.deepEqual(await validateFlow(flow), clean);
    assert.deepEqual(await validateFlowWithSchemas(flow, schemas), clean);
    const run = await simulateFlowDryRun(flow);
    assert.equal(run.ok, true, run.error);
    assert.equal(run.dryRun, true);
    assert.equal(run.finalStatus, 'succeeded');
    assert.equal(run.executedExternalWrites, 0);
    for (const step of run.steps.filter(s => s.skippedWrite)) {
      const node = flow.nodes.find(n => n.id === step.nodeId);
      assert.ok(node && ['connect_tool', 'code'].includes(node.type), step.nodeId);
    }
    assert.ok(toolWrites(flow, run).length >= 3, slug);
    assert.deepEqual(scanRawSecrets(flow), []);
    assert.doesNotMatch(JSON.stringify(flow), /\$secretRef|Authorization/);
  });

  test(`${slug} refreshes live estate state before every write and decides only on refreshed data`, () => {
    const flow = crossEstateFlow(slug);
    const refreshes = flow.nodes.filter(n => n.type === 'refresh_entity');
    const writes = flow.nodes.filter(n => n.type === 'connect_tool');
    assert.ok(refreshes.length >= 2, slug);
    assert.ok(writes.length >= 3, slug);
    const apps = new Set([...refreshes, ...writes].map(n => tools[String(n.tool)]!.appSlug));
    assert.ok(apps.size >= 3, [...apps].join(','));
    assert.ok(new Set(refreshes.map(n => tools[String(n.tool)]!.appSlug)).size >= 2, slug);
    const template = CROSS_ESTATE_FLOW_TEMPLATES.find(entry => entry.slug === slug)!;
    assert.equal(template.category, 'Estate');
    assert.deepEqual([...apps].sort(), [...template.apps].sort());
    assert.ok(flow.trigger.eventName);
    const trigger = registry.getTriggerByEventName(flow.trigger.eventName)!;
    assert.ok(trigger.refreshQueryId);
    const firstRefresh = refreshes[0]!;
    const declared = registry.getQuery(trigger.refreshQueryId)!;
    const entity = tools[String(firstRefresh.tool)]!;
    assert.equal(entity.appSlug, tools[declared.toolOrOperation]!.appSlug, slug);
    assert.deepEqual(entity.inputSchema, declared.inputSchema, slug);
    for (const refresh of refreshes) {
      const descriptor = tools[String(refresh.tool)]!;
      assert.equal(descriptor.kind, 'query');
      assert.equal(descriptor.sideEffects, 'none');
      assert.equal(refresh.schemaHash, descriptor.schemaHash);
      assert.equal(descriptor.outputSchema.additionalProperties, false);
      const pinned = flow.pinData?.[refresh.id];
      assert.ok(isObject(pinned), refresh.id);
      assert.ok(matchesJsonSchema(pinned, descriptor.outputSchema), refresh.id);
      assert.match(String(pinned.updated_at), /^\d{4}-\d{2}-\d{2}T/, refresh.id);
    }
    const gates = flow.nodes.filter(n => n.type === 'branch');
    assert.ok(gates.length >= 1, slug);
    const gate = gates.find(branch => refreshes.some(n => reachableFrom(flow, n.id).has(branch.id)));
    assert.ok(gate, slug);
    for (const branch of gates) assert.doesNotMatch(JSON.stringify(branch), /trigger\./, branch.id);
    const beforeGate = refreshes.filter(n => reachableFrom(flow, n.id).has(gate.id));
    assert.ok(beforeGate.length >= 2, slug);
    assert.ok(new Set(beforeGate.map(n => tools[String(n.tool)]!.appSlug)).size >= 2, slug);
    for (const refresh of beforeGate) {
      for (const write of writes) assert.ok(reachableFrom(flow, refresh.id).has(write.id), `${refresh.id} -> ${write.id}`);
    }
    assert.ok(beforeGate.includes(firstRefresh), slug);
    assert.match(JSON.stringify(gate), new RegExp(`steps\\.${firstRefresh.id}\\.output\\.`));
    assert.deepEqual(flow.edges.filter(e => e.from === gate.id).map(e => e.port), ['true']);
    for (const write of writes) {
      assert.ok(reachableFrom(flow, gate.id).has(write.id), write.id);
      const descriptor = tools[String(write.tool)]!;
      assert.equal(descriptor.kind, 'action');
      assert.ok(isObject(write.args));
      const expressions = collectExpressions(write.args);
      for (const expression of expressions) assert.doesNotMatch(expression, /trigger\.properties\./, write.id);
      const key = write.idempotencyKey;
      assert.ok(isObject(key) && typeof key.$expr === 'string', write.id);
      if (slug === 'estate-negative-review-escalation') {
        assert.match(key.$expr, /^steps\.prepare_escalation\.output\.(idempotencyKey|activityKey|suppressionKey)$/, write.id);
      } else if (slug === 'estate-vip-churn-rescue') {
        assert.match(key.$expr, /^steps\.derive_rescue_keys\.output\.[a-z]+_key$|\.warrant\.actionId$/, write.id);
      } else if (slug === 'estate-convert-high-intent-crm-handoff') {
        assert.match(key.$expr, /^steps\.validate_identity\.output\.(deal_key|activity_key|enroll_key)$/, write.id);
      } else {
        assert.match(key.$expr, /trigger\.event_id|\.warrant\.actionId/, write.id);
      }
    }
    assert.equal(new Set(writes.map(n => (n.idempotencyKey as { $expr: string }).$expr)).size, writes.length);
  });
}

type DryRun = Awaited<ReturnType<typeof simulateFlowDryRun>>;

function toolWrites(flow: FlowDefinition, run: DryRun) {
  return run.steps.filter(s => s.skippedWrite && flow.nodes.find(n => n.id === s.nodeId)?.type === 'connect_tool');
}

function runCodeNode(node: FlowDefinition['nodes'][number], input: unknown): unknown {
  assert.equal(node.type, 'code');
  assert.ok(typeof node.code === 'string');
  return new Function('input', `${node.code}\n; if (typeof run === "function") { return run(input); }`)(input);
}

const HEADER_SAFE_KEY = /^[A-Za-z0-9:._-]{1,128}$/;

function pairDigest(first: string, second: string): string {
  return createHash('sha256').update(JSON.stringify([first, second]), 'utf8').digest('hex');
}

function identityInput(event: unknown): Record<string, unknown> {
  const src = isObject(event) ? event : {};
  const properties = isObject(src.properties) ? src.properties : {};
  const identity = isObject(src.identity) ? src.identity : {};
  const payload = isObject(src.payload) ? src.payload : {};
  return {
    customer_id: properties.customer_id ?? null,
    session_id: properties.session_id ?? null,
    visitor_id: properties.visitor_id ?? null,
    funnel_step: properties.funnel_step ?? null,
    person_key: src.person_key ?? null,
    personKey: src.personKey ?? null,
    userId: src.userId ?? null,
    user_id: src.user_id ?? null,
    anonymousId: src.anonymousId ?? null,
    anonymous_id: src.anonymous_id ?? null,
    identity_person_key: identity.person_key ?? null,
    identity_personKey: identity.personKey ?? null,
    identity_userId: identity.userId ?? null,
    identity_user_id: identity.user_id ?? null,
    identity_anonymousId: identity.anonymousId ?? null,
    identity_anonymous_id: identity.anonymous_id ?? null,
    payload_person_key: payload.person_key ?? null,
    payload_personKey: payload.personKey ?? null,
    payload_userId: payload.userId ?? null,
    payload_user_id: payload.user_id ?? null,
    payload_anonymousId: payload.anonymousId ?? null,
    payload_anonymous_id: payload.anonymous_id ?? null,
  };
}

function resolvedIdentity(flow: FlowDefinition, event: unknown): unknown {
  return runCodeNode(flow.nodes.find(n => n.id === 'validate_identity')!, identityInput(event));
}

async function checkCallArguments(flow: FlowDefinition, writeOutputs: Record<string, unknown>): Promise<Array<{ nodeId: string; args: unknown }>> {
  const state = flow.pinData ?? {};
  const toolNode = (id: string) => flow.nodes.find(n => n.id === id && ['connect_tool', 'query', 'refresh_entity'].includes(n.type));
  const pinData = Object.fromEntries(Object.entries(state).filter(([id]) => !toolNode(id)));
  const calls = new Map<string, unknown>();
  const record = (nodeId: string, args: unknown) => {
    const node = toolNode(nodeId);
    assert.ok(node, nodeId);
    assert.ok(matchesJsonSchema(args, tools[String(node.tool)]!.inputSchema), `${flow.slug}: ${nodeId} ${JSON.stringify(args)}`);
    calls.set(nodeId, args);
  };
  const onReadOnlyTool = (node: { id: string }, args: unknown) => {
    record(node.id, args);
    return state[node.id];
  };
  const unpinned = { ...flow, pinData };
  const supplied = flow.nodes.filter(n => n.type === 'connect_tool' && writeOutputs[String(n.tool)] !== undefined);
  const producers = supplied.filter(n => flow.nodes.some(other => collectExpressions(other.args).some(expression => expression.includes(`steps.${n.id}.output`))));
  const dependsOnWrite = (node: FlowDefinition['nodes'][number]) => collectExpressions(node.args)
    .some(expression => producers.some(n => expression.includes(`steps.${n.id}.output`)));
  const first = await simulateFlowDryRun(unpinned, { onReadOnlyTool });
  assert.ok(first.ok, first.error);
  for (const step of toolWrites(flow, first)) {
    const node = flow.nodes.find(n => n.id === step.nodeId)!;
    if (dependsOnWrite(node)) continue;
    assert.ok(isObject(step.output), step.nodeId);
    record(step.nodeId, step.output.args);
  }
  const second = await simulateFlowDryRun(unpinned, {
    onReadOnlyTool, pinData: Object.fromEntries(producers.map(n => [n.id, writeOutputs[String(n.tool)]])),
  });
  assert.ok(second.ok, second.error);
  assert.equal(second.executedExternalWrites, 0);
  for (const step of toolWrites(flow, second)) {
    if (calls.has(step.nodeId)) continue;
    assert.ok(isObject(step.output), step.nodeId);
    record(step.nodeId, step.output.args);
  }
  const third = await simulateFlowDryRun(unpinned, {
    onReadOnlyTool, pinData: Object.fromEntries(supplied.map(n => [n.id, writeOutputs[String(n.tool)]])),
  });
  assert.ok(third.ok, third.error);
  assert.equal(third.executedExternalWrites, 0);
  for (const step of toolWrites(flow, third)) {
    if (calls.has(step.nodeId)) continue;
    assert.ok(isObject(step.output), step.nodeId);
    record(step.nodeId, step.output.args);
  }
  const reached = new Set([...first.steps, ...second.steps, ...third.steps].filter(s => toolNode(s.nodeId)).map(s => s.nodeId));
  assert.deepEqual([...calls.keys()].sort(), [...reached].sort(), flow.slug);
  return [...calls].map(([nodeId, args]) => ({ nodeId, args }));
}

const offerApplied = {
  applied: true,
  contract_id: 'contract_456',
  cancellation_request_id: 'cancel_req_456',
  contract_revision: 'rev_0008',
  conflict_reason: null,
};

test('every cross-estate read and write receives arguments that satisfy its pinned input schema', async () => {
  for (const slug of crossEstateSlugs) {
    await checkCallArguments(crossEstateFlow(slug), {
      helpdesk_create_ticket: { ticket_id: 'ticket_1', status: 'open' },
      helpdesk_create_ticket_if_no_open: { ticket_id: 'ticket_1', created: true, existing_open_ticket_id: null },
      crm_upsert_deal: { id: 'deal_1', action: 'created' },
      subscriptions_apply_retention_offer_if_unchanged: offerApplied,
    });
  }
});

function stretchToSchema(record: unknown, schema: JsonSchema): Record<string, unknown> {
  assert.ok(isObject(record) && isObject(schema.properties));
  const properties = schema.properties;
  return Object.fromEntries(Object.entries(record).map(([key, value]) => {
    const property = properties[key];
    const limit = isObject(property) && property.enum === undefined && property.format === undefined ? property.maxLength : undefined;
    return [key, typeof value === 'string' && typeof limit === 'number' ? (key + ':').repeat(limit).slice(0, limit) : value];
  }));
}

test('maximum-length inputs satisfy every downstream input schema in all three cross-estate flows', async () => {
  const expected: Record<string, Record<string, Record<string, number>>> = {
    'estate-vip-churn-rescue': {
      refresh_account: { account_ref: 137 },
      open_rescue_ticket: { external_ref: 137, customer_id: 128, subject: 167 },
      create_owner_task: { record_id: 128, title: 172, assignee_id: 128 },
      pause_promotions: { profile_id: 137 },
      apply_retention_offer: {
        contract_id: 128,
        expected_cancellation_request_id: 128,
        expected_contract_revision: 128,
        expected_customer_id: 128,
      },
      tag_offer_applied: { ticket_id: 128 },
    },
    'estate-negative-review-escalation': {
      refresh_account: { account_ref: 137 },
      open_sla_ticket: { subject_ref: 135, customer_id: 128, subject: 26 },
      log_account_risk: { external_id: 84, record_id: 128 },
      tag_suppression: { profile_id: 137 },
    },
    'estate-convert-high-intent-crm-handoff': {
      refresh_funnel: { visitor_id: 112, session_id: 112 },
      refresh_account: { account_ref: 121 },
      upsert_deal: { external_id: 74, title: 142, company_id: 128, owner_id: 128 },
      log_intent_signal: { external_id: 78, record_id: 128 },
      refresh_marketing_profile: { profile_id: 121 },
      enroll_followup: { profile_id: 128 },
    },
  };
  for (const slug of crossEstateSlugs) {
    const flow = crossEstateFlow(slug);
    const event = flow.pinData?.[flow.trigger.id];
    assert.ok(isObject(event) && flow.pinData);
    const trigger = registry.getTriggerByEventName(String(flow.trigger.eventName))!;
    const properties = stretchToSchema(event.properties, trigger.propertiesSchema);
    assert.ok(matchesJsonSchema(properties, trigger.propertiesSchema), slug);
    const stretched = { ...event, event_id: 'e'.repeat(500), properties };
    flow.pinData[flow.trigger.id] = stretched;
    if (flow.nodes.some(n => n.id === 'validate_identity')) {
      const identified = { ...stretched, user_id: properties.customer_id };
      flow.pinData[flow.trigger.id] = identified;
      flow.pinData.validate_identity = resolvedIdentity(flow, identified);
    }
    for (const node of flow.nodes.filter(n => n.type === 'refresh_entity')) {
      const { outputSchema } = tools[String(node.tool)]!;
      const current = stretchToSchema(flow.pinData[node.id], outputSchema);
      if (Object.hasOwn(current, 'active_cancellation_request_id')) current.active_cancellation_request_id = properties.cancellation_request_id;
      const review = flow.pinData.refresh_review;
      if (node.id === 'refresh_order' && isObject(review)) current.order_id = review.order_id;
      if (node.id === 'refresh_marketing_profile' && typeof properties.customer_id === 'string') {
        current.linked_customer_id = properties.customer_id;
      }
      assert.ok(matchesJsonSchema(current, outputSchema), node.id);
      flow.pinData[node.id] = current;
    }
    const ticket = stretchToSchema({ ticket_id: 'ticket_1', status: 'open' }, tools.helpdesk_create_ticket!.outputSchema);
    const ticketIfNoOpen = { ticket_id: String(ticket.ticket_id), created: true, existing_open_ticket_id: null };
    assert.ok(matchesJsonSchema(ticketIfNoOpen, tools.helpdesk_create_ticket_if_no_open!.outputSchema));
    const deal = stretchToSchema({ id: 'deal_1', action: 'created' }, tools.crm_upsert_deal!.outputSchema);
    assert.equal(String(ticket.ticket_id).length, 128);
    assert.equal(String(deal.id).length, 128);
    const subscription = flow.pinData.refresh_subscription;
    const applied = isObject(subscription)
      ? { ...offerApplied, contract_id: subscription.contract_id, cancellation_request_id: subscription.active_cancellation_request_id }
      : offerApplied;
    assert.ok(matchesJsonSchema(applied, tools.subscriptions_apply_retention_offer_if_unchanged!.outputSchema), slug);
    if (isObject(subscription)) flow.pinData.apply_retention_offer = applied;
    const calls = await checkCallArguments(flow, {
      helpdesk_create_ticket: ticket,
      helpdesk_create_ticket_if_no_open: ticketIfNoOpen,
      crm_upsert_deal: deal,
      subscriptions_apply_retention_offer_if_unchanged: applied,
    });
    for (const [nodeId, lengths] of Object.entries(expected[slug]!)) {
      const call = calls.find(entry => entry.nodeId === nodeId);
      assert.ok(call && isObject(call.args), `${slug}: ${nodeId}`);
      for (const [key, length] of Object.entries(lengths)) {
        assert.equal(String(call.args[key]).length, length, `${slug}: ${nodeId}.${key}`);
      }
    }
    const run = await simulateFlowDryRun(flow);
    assert.ok(run.ok, run.error);
    assert.equal(run.finalStatus, 'succeeded');
    assert.deepEqual(run.steps.map(s => s.nodeId), (await simulateFlowDryRun(crossEstateFlow(slug))).steps.map(s => s.nodeId));
    if (slug === 'estate-vip-churn-rescue' && isObject(subscription)) {
      const staleRun = await simulateFlowDryRun(flow, {
        pinData: {
          open_rescue_ticket: ticket,
          apply_retention_offer: {
            applied: false,
            contract_id: subscription.contract_id,
            cancellation_request_id: subscription.active_cancellation_request_id,
            contract_revision: 'rev_0009',
            conflict_reason: 'revision_mismatch',
          },
          verify_applied_outcome: {
            outcome: 'confirmed_conflict', applied: false, already_applied: false, confirmed_conflict: true,
          },
        },
      });
      assert.ok(staleRun.ok, staleRun.error);
      const staleStep = staleRun.steps.find(s => s.nodeId === 'tag_offer_stale')?.output;
      assert.ok(isObject(staleStep) && isObject(staleStep.args));
      assert.ok(matchesJsonSchema(staleStep.args, tools.helpdesk_tag_ticket!.inputSchema));
      assert.equal(String(staleStep.args.ticket_id).length, 128);
      const declinedRun = await simulateFlowDryRun(flow, {
        pinData: { open_rescue_ticket: ticket, approve_retention: { decision: 'rejected' } },
      });
      assert.ok(declinedRun.ok, declinedRun.error);
      const declinedStep = declinedRun.steps.find(s => s.nodeId === 'note_offer_declined')?.output;
      assert.ok(isObject(declinedStep) && isObject(declinedStep.args));
      assert.ok(matchesJsonSchema(declinedStep.args, tools.helpdesk_add_internal_note!.inputSchema));
      assert.equal(String(declinedStep.args.ticket_id).length, 128);
    }
  }
});

test('review escalation proceeds only for an order whose payment still stands', async () => {
  const flow = crossEstateFlow('estate-negative-review-escalation');
  const gate = flow.nodes.find(n => n.id === 'still_needs_recovery')!;
  assert.ok(isObject(gate.condition) && Array.isArray(gate.condition.children));
  const path = 'steps.refresh_order.output.financial_status';
  assert.deepEqual(gate.condition.children.at(-1), {
    op: 'or', children: ['paid', 'partially_paid', 'partially_refunded'].map(value => ({ op: 'eq', path, value })),
  });
  assert.doesNotMatch(JSON.stringify(gate.condition.children.filter(child => !isObject(child) || child.op !== 'any')), /"neq"/);
  const order = flow.pinData?.refresh_order;
  assert.ok(isObject(order));
  const { financial_status: _status, ...missing } = order;
  for (const [current, proceeds] of [
    [{ ...order, financial_status: 'paid' }, true], [{ ...order, financial_status: 'partially_paid' }, true],
    [{ ...order, financial_status: 'partially_refunded' }, true], [missing, false],
    [{ ...order, financial_status: undefined }, false], [{ ...order, financial_status: null }, false],
    [{ ...order, financial_status: 'refunded' }, false], [{ ...order, financial_status: 'voided' }, false],
    [{ ...order, financial_status: 'unknown' }, false], [{ ...order, financial_status: '' }, false], [{}, false],
  ] as const) {
    const run = await simulateFlowDryRun(flow, { pinData: { refresh_order: current } });
    assert.ok(run.ok, run.error);
    assert.equal(run.finalStatus, 'succeeded');
    assert.equal(run.executedExternalWrites, 0);
    assert.equal(run.steps.some(s => s.nodeId === 'open_sla_ticket'), proceeds, JSON.stringify(current));
    assert.equal(toolWrites(flow, run).length > 0, proceeds, JSON.stringify(current));
    if (!proceeds) assert.equal(run.steps.at(-1)?.nodeId, gate.id);
  }
});

test('an oversized order number cannot break ticket creation or CRM logging', async () => {
  const flow = crossEstateFlow('estate-negative-review-escalation');
  const order = flow.pinData?.refresh_order;
  assert.ok(isObject(order) && flow.pinData);
  const order_number = '9'.repeat(300);
  const fulfillment_status = 'f'.repeat(300);
  const oversized = { ...order, order_number, fulfillment_status };
  assert.ok(matchesJsonSchema(oversized, tools.commerce_get_order!.outputSchema));
  flow.pinData.refresh_order = oversized;
  const calls = await checkCallArguments(flow, {
    helpdesk_create_ticket_if_no_open: { ticket_id: 'ticket_1', created: true, existing_open_ticket_id: null },
  });
  const args = (nodeId: string) => {
    const call = calls.find(entry => entry.nodeId === nodeId);
    assert.ok(call && isObject(call.args), nodeId);
    return call.args;
  };
  assert.equal(args('open_sla_ticket').subject, 'Negative review escalation');
  assert.equal(args('open_sla_ticket').note, 'Order ord_789 is paid. Reply within the priority service window.');
  assert.equal(
    args('log_account_risk').body,
    'A low rating on order ord_789 linked Helpdesk ticket ticket_1. Account health was watch at the time.',
  );
  assert.equal(args('log_account_risk').external_id, escalationKeys('review_789', 'alert_789').activityKey);
  assert.ok(isObject(args('tag_suppression')));
  assert.equal(JSON.stringify(calls).includes(order_number), false);
  assert.equal(JSON.stringify(calls).includes(fulfillment_status), false);
  for (const node of flow.nodes.filter(n => n.type === 'connect_tool')) {
    for (const expression of collectExpressions(node.args)) {
      assert.doesNotMatch(expression, /refresh_order\.output\.(?!financial_status\b)/, node.id);
    }
  }
});

test('high-intent handoff starts only for a checkout worth at least 25,000 cents that names its visitor, customer and session', () => {
  const flow = crossEstateFlow('estate-convert-high-intent-crm-handoff');
  assert.deepEqual(flow.tenant, { connectProfileSlug: 'store-primary', consentPolicy: { cancelOnWithdrawal: true } });
  const filter = flow.trigger.filter;
  const step = (value: string) => ({ op: 'eq', path: 'properties.funnel_step', value });
  assert.deepEqual(filter, {
    op: 'and',
    children: [
      { op: 'gte', path: 'properties.cart_value_cents', value: 25000 },
      { op: 'or', children: [step('checkout'), step('payment')] },
      ...['visitor_id', 'customer_id', 'session_id'].map(key => ({ op: 'exists', path: `properties.${key}`, value: true })),
    ],
  });
  assert.doesNotMatch(JSON.stringify(filter), /starts_with/);
  const event = flow.pinData?.[flow.trigger.id];
  assert.ok(isObject(event) && isObject(event.properties));
  const abandoned: Record<string, unknown> = event.properties;
  const starts = (changed: Record<string, unknown>) => evaluateFilter(filter, { ...event, properties: { ...abandoned, ...changed } });
  for (const changed of [{}, { cart_value_cents: 25000 }, { funnel_step: 'payment' }]) assert.ok(starts(changed), JSON.stringify(changed));
  for (const changed of [
    { cart_value_cents: 24999 }, { cart_value_cents: '480000' }, { cart_value_cents: null }, { funnel_step: 'cart' },
    { funnel_step: 'purchased' }, { visitor_id: null }, { customer_id: null }, { session_id: null },
  ]) {
    assert.equal(starts(changed), false, JSON.stringify(changed));
  }
  for (const key of ['visitor_id', 'customer_id', 'session_id', 'cart_value_cents', 'funnel_step']) {
    const missing = Object.fromEntries(Object.entries(abandoned).filter(([name]) => name !== key));
    assert.equal(evaluateFilter(filter, { ...event, properties: missing }), false, key);
  }
  const trigger = registry.getTriggerByEventName('high_intent_abandoned')!;
  assert.ok(isObject(trigger.propertiesSchema.properties) && Array.isArray(trigger.propertiesSchema.required));
  const sample = trigger.samplePayload;
  assert.ok(isObject(sample));
  assert.ok(evaluateFilter(filter, { properties: sample }));
  for (const key of ['customer_id', 'session_id']) {
    assert.deepEqual(trigger.propertiesSchema.properties[key], { type: 'string', minLength: 1, maxLength: 112 });
    assert.ok(trigger.propertiesSchema.required.includes(key), key);
    assert.equal(matchesJsonSchema({ ...sample, [key]: '' }, trigger.propertiesSchema), false, key);
  }
  const customer = { $expr: "concat('customer:', steps.validate_identity.output.customer_id)" };
  const args = (id: string) => {
    const node = flow.nodes.find(n => n.id === id)!;
    assert.ok(isObject(node.args));
    return node.args;
  };
  assert.deepEqual(args('refresh_account').account_ref, customer);
  assert.deepEqual(args('refresh_marketing_profile').profile_id, customer);
  assert.deepEqual(args('enroll_followup').profile_id, { $expr: 'steps.refresh_marketing_profile.output.profile_id' });
});

async function runWithComputedCode(flow: FlowDefinition, nodeId: string, pinData: Record<string, unknown> = {}) {
  const node = flow.nodes.find(n => n.id === nodeId)!;
  const { [nodeId]: _pinned, ...rest } = flow.pinData ?? {};
  const probe = await simulateFlowDryRun({ ...flow, pinData: rest }, { pinData });
  assert.ok(probe.ok, probe.error);
  const stub = probe.steps.find(s => s.nodeId === nodeId)?.output;
  assert.ok(isObject(stub), nodeId);
  const output = runCodeNode(node, stub.args);
  const run = await simulateFlowDryRun(flow, { pinData: { ...pinData, [nodeId]: output } });
  assert.ok(run.ok, run.error);
  assert.equal(run.finalStatus, 'succeeded');
  assert.equal(run.executedExternalWrites, 0);
  return { output, run };
}

function consentPersonKey(event: Record<string, unknown>): string {
  const sources = [event, isObject(event.identity) ? event.identity : {}, isObject(event.payload) ? event.payload : {}];
  for (const source of sources) {
    for (const key of ['person_key', 'personKey', 'userId', 'user_id', 'anonymousId', 'anonymous_id']) {
      const value = source[key];
      if (typeof value === 'string' && value.trim().length > 0) return value.trim();
    }
  }
  return '';
}

test('high-intent handoff exits before the wait unless the consent person key is the customer the event names', async () => {
  const flow = crossEstateFlow('estate-convert-high-intent-crm-handoff');
  const guard = flow.nodes.find(n => n.id === 'validate_identity')!;
  const exit = flow.nodes.find(n => n.id === 'skipped_invalid_identity')!;
  assert.equal(guard.type, 'code');
  assert.equal(guard.language, 'javascript');
  assert.deepEqual(guard.input, {
    customer_id: { $expr: 'trigger.properties.customer_id' },
    session_id: { $expr: 'trigger.properties.session_id' },
    visitor_id: { $expr: 'trigger.properties.visitor_id' },
    funnel_step: { $expr: 'trigger.properties.funnel_step' },
    person_key: { $expr: 'trigger.person_key' },
    personKey: { $expr: 'trigger.personKey' },
    userId: { $expr: 'trigger.userId' },
    user_id: { $expr: 'trigger.user_id' },
    anonymousId: { $expr: 'trigger.anonymousId' },
    anonymous_id: { $expr: 'trigger.anonymous_id' },
    identity_person_key: { $expr: 'trigger.identity.person_key' },
    identity_personKey: { $expr: 'trigger.identity.personKey' },
    identity_userId: { $expr: 'trigger.identity.userId' },
    identity_user_id: { $expr: 'trigger.identity.user_id' },
    identity_anonymousId: { $expr: 'trigger.identity.anonymousId' },
    identity_anonymous_id: { $expr: 'trigger.identity.anonymous_id' },
    payload_person_key: { $expr: 'trigger.payload.person_key' },
    payload_personKey: { $expr: 'trigger.payload.personKey' },
    payload_userId: { $expr: 'trigger.payload.userId' },
    payload_user_id: { $expr: 'trigger.payload.user_id' },
    payload_anonymousId: { $expr: 'trigger.payload.anonymousId' },
    payload_anonymous_id: { $expr: 'trigger.payload.anonymous_id' },
  });
  for (const expr of collectExpressions(guard.input)) {
    assert.notEqual(expr, 'trigger');
    assert.notEqual(expr, 'trigger.properties');
    assert.notEqual(expr, 'trigger.identity');
    assert.notEqual(expr, 'trigger.payload');
  }
  assert.ok(typeof guard.code === 'string');
  assert.doesNotMatch(guard.code, /\/\/|\/\*|\*\/|#/);
  assert.deepEqual(exit, { id: 'skipped_invalid_identity', type: 'transform', output: { reason: 'skipped-invalid-identity' } });
  assert.deepEqual(flow.edges.filter(e => e.from === flow.trigger.id).map(e => e.to), [guard.id]);
  assert.deepEqual(flow.edges.filter(e => e.from === guard.id).map(e => e.to), ['identity_is_valid']);
  assert.deepEqual(flow.nodes.find(n => n.id === 'identity_is_valid')!.condition, {
    op: 'eq', path: 'steps.validate_identity.output.valid', value: true,
  });
  assert.deepEqual(flow.edges.filter(e => e.from === 'identity_is_valid').map(e => [e.port, e.to]), [
    ['true', 'wait_for_return'], ['false', exit.id],
  ]);
  assert.deepEqual(flow.edges.filter(e => e.from === exit.id), []);
  const order = flow.nodes.map(n => n.id);
  for (const id of ['wait_for_return', 'upsert_deal', 'enroll_followup']) assert.ok(order.indexOf(guard.id) < order.indexOf(id), id);
  const event = flow.pinData?.[flow.trigger.id];
  assert.ok(isObject(event) && isObject(event.properties) && flow.pinData);
  assert.deepEqual(flow.pinData.validate_identity, resolvedIdentity(flow, event));
  const oversizedEvent = {
    ...event,
    extra_blob: 'y'.repeat(400000),
    properties: { ...event.properties, cart_blob: 'x'.repeat(600000) },
  };
  const { validate_identity: _pinnedGuard, ...withoutGuardPin } = flow.pinData;
  const probeLarge = await simulateFlowDryRun(
    { ...flow, pinData: withoutGuardPin },
    { pinData: { [flow.trigger.id]: oversizedEvent }, strictKernelExpr: true },
  );
  assert.ok(probeLarge.ok, probeLarge.error);
  const largeStub = probeLarge.steps.find(s => s.nodeId === guard.id)?.output;
  assert.ok(isObject(largeStub) && isObject(largeStub.args));
  assert.ok(JSON.stringify(largeStub.args).length < 1024);
  assert.deepEqual(runCodeNode(guard, largeStub.args), flow.pinData.validate_identity);
  const abandoned: Record<string, unknown> = event.properties;
  const { user_id, ...anonymous } = event;
  assert.equal(user_id, 'customer_555');
  assert.equal(abandoned.customer_id, 'customer_555');
  const decide = async (trigger: Record<string, unknown>) => {
    const next = structuredClone(flow);
    next.pinData![next.trigger.id] = trigger;
    const named = isObject(trigger.properties) && typeof trigger.properties.customer_id === 'string' ? trigger.properties.customer_id.trim() : null;
    next.pinData!.refresh_funnel = { ...(next.pinData!.refresh_funnel as Record<string, unknown>), customer_id: named };
    if (named) {
      next.pinData!.refresh_marketing_profile = {
        ...(next.pinData!.refresh_marketing_profile as Record<string, unknown>),
        linked_customer_id: named,
      };
    }
    const { output, run } = await runWithComputedCode(next, guard.id);
    const ids = run.steps.map(s => s.nodeId);
    assert.ok(isObject(output) && typeof output.valid === 'boolean');
    const properties = isObject(trigger.properties) ? trigger.properties : {};
    const filled = (key: string) => typeof properties[key] === 'string' && properties[key].trim().length > 0;
    const customer = typeof properties.customer_id === 'string' ? properties.customer_id.trim() : '';
    const expected = consentPersonKey(trigger) !== '' && consentPersonKey(trigger) === customer && filled('session_id') && filled('visitor_id') && filled('funnel_step');
    assert.equal(output.valid, expected, JSON.stringify(trigger));
    if (output.valid) {
      assert.ok(ids.includes('wait_for_return'));
      assert.equal(toolWrites(next, run).length, 3);
    } else {
      assert.deepEqual(ids, [guard.id, 'identity_is_valid', exit.id]);
      assert.equal(ids.includes('wait_for_return'), false);
      assert.equal(toolWrites(next, run).length, 0);
    }
    return output.valid;
  };
  assert.equal(await decide(event), true);
  const handoff = { ...abandoned, customer_id: 'cust_42' };
  const shadowed = { event_id: 'evt_1', anonymous_id: 'anon_1', identity: { user_id: 'cust_42' }, properties: handoff };
  assert.equal(consentPersonKey(shadowed), 'anon_1');
  assert.equal(await decide(shadowed), false);
  const whitespace = { event_id: 'evt_2', user_id: '   ', properties: handoff };
  assert.equal(consentPersonKey(whitespace), '');
  assert.equal(await decide(whitespace), false);
  const matching = { event_id: 'evt_3', user_id: 'cust_42', properties: handoff };
  assert.equal(consentPersonKey(matching), 'cust_42');
  assert.equal(await decide(matching), true);
  assert.equal(await decide({ event_id: 'evt_4', user_id: 'cust_42', anonymous_id: 'anon_1', properties: handoff }), true);
  assert.equal(await decide({ event_id: 'evt_5', person_key: 'anon_1', user_id: 'cust_42', properties: handoff }), false);
  assert.equal(await decide({ event_id: 'evt_6', payload: { person_key: 'cust_42' }, identity: { anonymous_id: 'anon_1' }, properties: handoff }), false);
  assert.equal(await decide({ event_id: 'evt_7', user_id: 'CUST_42', properties: handoff }), false);
  assert.equal(await decide({ event_id: 'evt_8', user_id: 'cust_420', properties: handoff }), false);
  const personKeys = ['person_key', 'personKey', 'userId', 'user_id', 'anonymousId', 'anonymous_id'];
  for (const key of personKeys) {
    assert.equal(await decide({ ...anonymous, [key]: ' customer_555 ' }), true, key);
    assert.equal(await decide({ ...anonymous, identity: { [key]: 'customer_555' } }), true, key);
    assert.equal(await decide({ ...anonymous, payload: { [key]: 'customer_555' } }), true, key);
    assert.equal(await decide({ ...anonymous, [key]: 'person_1' }), false, key);
    assert.equal(await decide({ ...anonymous, [key]: 'person_1', identity: { [key]: 'customer_555' } }), false, key);
    assert.equal(await decide({ ...anonymous, identity: { [key]: 'person_1' }, payload: { [key]: 'customer_555' } }), false, key);
    for (const value of ['', '   ', '\t\n', null, 7, true, {}]) {
      assert.equal(await decide({ ...anonymous, [key]: value }), false, `${key}: ${JSON.stringify(value)}`);
      assert.equal(await decide({ ...anonymous, [key]: value, identity: { user_id: 'customer_555' } }), true, `${key}: ${JSON.stringify(value)}`);
    }
  }
  assert.equal(await decide(anonymous), false);
  assert.equal(await decide({ ...anonymous, identity: '   ', payload: [] }), false);
  assert.equal(await decide({ ...anonymous, properties: { ...abandoned, user_id: 'customer_555' } }), false);
  assert.equal(await decide({ ...anonymous, email: 'customer_555' }), false);
  assert.equal(await decide({ ...event, properties: { ...abandoned, customer_id: ' customer_555 ' } }), true);
  assert.equal(await decide({ ...event, properties: { ...abandoned, customer_id: 'customer_556' } }), false);
  for (const key of ['customer_id', 'session_id', 'visitor_id', 'funnel_step']) {
    for (const value of ['', '   ', ' \u00a0\t', null, 7]) {
      assert.equal(await decide({ ...event, properties: { ...abandoned, [key]: value } }), false, `${key}: ${JSON.stringify(value)}`);
    }
    const missing = Object.fromEntries(Object.entries(abandoned).filter(([name]) => name !== key));
    assert.equal(await decide({ ...event, properties: missing }), false, key);
  }
  for (const invalid of [undefined, null, 'event', []]) {
    assert.deepEqual(runCodeNode(guard, invalid), {
      valid: false, customer_id: '', session_id: '', visitor_id: '', abandoned_funnel_step: '', person_key: '', deal_key: '', activity_key: '', enroll_key: '',
    });
  }
  const unpinned = await simulateFlowDryRun({ ...flow, pinData: { [flow.trigger.id]: event } });
  assert.ok(unpinned.ok, unpinned.error);
  assert.deepEqual(unpinned.steps.map(s => s.nodeId), [guard.id, 'identity_is_valid', exit.id]);
});

test('a newer checkout session started during the wait gets no deal and no journey from the older run', async () => {
  const flow = crossEstateFlow('estate-convert-high-intent-crm-handoff');
  const refresh = flow.nodes.find(n => n.id === 'refresh_funnel')!;
  assert.ok(isObject(refresh.args));
  assert.deepEqual(refresh.args, {
    visitor_id: { $expr: 'steps.validate_identity.output.visitor_id' }, session_id: { $expr: 'steps.validate_identity.output.session_id' },
  });
  const side = (source: string, customer: string) => [{
    session_id: { $expr: `coalesce(${source}.session_id, '')` }, visitor_id: { $expr: `coalesce(${source}.visitor_id, '')` },
    customer_id: { $expr: customer },
  }];
  assert.deepEqual(flow.nodes.find(n => n.id === 'compare_session'), {
    id: 'compare_session', type: 'compare_datasets',
    a: side('steps.validate_identity.output', 'steps.validate_identity.output.customer_id'),
    b: side('steps.refresh_funnel.output', "coalesce(steps.refresh_funnel.output.customer_id, '')"), keyField: 'session_id',
  });
  const gate = flow.nodes.find(n => n.id === 'still_high_intent')!;
  assert.ok(isObject(gate.condition) && Array.isArray(gate.condition.children));
  assert.deepEqual(gate.condition.children[0], {
    op: 'any', path: 'steps.compare_session.output.same',
    where: { op: 'and', children: [{ op: 'neq', path: 'session_id', value: '' }, { op: 'neq', path: 'customer_id', value: '' }] },
  });
  const order = flow.nodes.map(n => n.id);
  for (const write of flow.nodes.filter(n => n.type === 'connect_tool')) {
    assert.ok(order.indexOf('compare_session') < order.indexOf(write.id), write.id);
    assert.ok(reachableFrom(flow, gate.id).has(write.id), write.id);
  }
  assert.deepEqual(flow.edges.filter(e => e.to === 'upsert_deal').map(e => [e.from, e.port]), [[gate.id, 'true']]);
  const funnel = flow.pinData?.refresh_funnel;
  const event = flow.pinData?.[flow.trigger.id];
  const identity = flow.pinData?.validate_identity;
  assert.ok(isObject(funnel) && isObject(event) && isObject(event.properties) && isObject(identity));
  assert.equal(funnel.session_id, event.properties.session_id);
  assert.equal(funnel.visitor_id, event.properties.visitor_id);
  const after = async (changed: Record<string, unknown>, resolved: Record<string, unknown> = {}) => {
    const current = { ...funnel, ...changed };
    const run = await simulateFlowDryRun(flow, { pinData: { validate_identity: { ...identity, ...resolved }, refresh_funnel: current } });
    assert.ok(run.ok, run.error);
    assert.equal(run.finalStatus, 'succeeded');
    assert.equal(run.executedExternalWrites, 0);
    return run.steps.map(s => flow.nodes.find(n => n.id === s.nodeId)!).map(n => n.tool ?? n.id);
  };
  const same = await after({});
  for (const tool of ['crm_upsert_deal', 'crm_log_activity', 'campaigns_enroll_journey']) assert.ok(same.includes(tool), tool);
  const { session_id: _session, ...sessionless } = funnel;
  const blank = { session_id: '' };
  for (const [changed, resolved] of [
    [{ session_id: 'session_8842' }, {}], [{ session_id: 'session_8841 ' }, {}], [{ session_id: 'SESSION_8841' }, {}],
    [{ session_id: null }, {}], [{ session_id: '' }, {}], [{ session_id: '' }, blank], [{ session_id: null }, blank],
  ] as const) {
    const steps = await after(changed, resolved);
    assert.equal(steps.at(-1), gate.id, JSON.stringify(changed));
    for (const tool of ['crm_upsert_deal', 'crm_log_activity', 'campaigns_enroll_journey']) {
      assert.equal(steps.includes(tool), false, `${tool}: ${JSON.stringify(changed)}`);
    }
  }
  const missing = await simulateFlowDryRun(flow, { pinData: { refresh_funnel: sessionless } });
  assert.ok(missing.ok, missing.error);
  assert.equal(missing.steps.at(-1)?.nodeId, gate.id);
  assert.equal(toolWrites(flow, missing).length, 0);
  assert.ok(matchesJsonSchema({ ...funnel, session_id: 'session_8842' }, tools.convert_get_visitor_funnel!.outputSchema));
  assert.equal(matchesJsonSchema(sessionless, tools.convert_get_visitor_funnel!.outputSchema), false);
});

test('each abandoned checkout session gets its own deal, so a repeat abandonment cannot regress an earlier one', async () => {
  const flow = crossEstateFlow('estate-convert-high-intent-crm-handoff');
  const expectedRefs: Record<string, string> = {
    upsert_deal: 'steps.validate_identity.output.deal_key',
    log_intent_signal: 'steps.validate_identity.output.activity_key',
  };
  for (const [id, expr] of Object.entries(expectedRefs)) {
    const node = flow.nodes.find(n => n.id === id)!;
    assert.ok(isObject(node.args));
    assert.deepEqual(node.args.external_id, { $expr: expr }, id);
    assert.deepEqual(node.idempotencyKey, { $expr: expr }, id);
    assert.doesNotMatch(JSON.stringify(node.args.external_id), /visitor_id/);
    assert.doesNotMatch(JSON.stringify(node.idempotencyKey), /event_id/);
  }
  const event = flow.pinData?.[flow.trigger.id];
  assert.ok(isObject(event) && isObject(event.properties) && flow.pinData);
  const abandoned: Record<string, unknown> = event.properties;
  const keysFor = async (event_id: string, customer_id: string, session_id: string) => {
    const next = structuredClone(flow);
    const trigger = { ...event, event_id, user_id: customer_id, properties: { ...abandoned, customer_id, session_id } };
    const identity = resolvedIdentity(next, trigger);
    assert.ok(isObject(identity) && identity.valid === true);
    next.pinData![next.trigger.id] = trigger;
    next.pinData!.validate_identity = identity;
    next.pinData!.refresh_funnel = { ...next.pinData!.refresh_funnel as object, customer_id, session_id };
    next.pinData!.refresh_marketing_profile = { ...next.pinData!.refresh_marketing_profile as object, linked_customer_id: customer_id };
    const calls = await checkCallArguments(next, { crm_upsert_deal: { id: 'deal_1', action: 'created' } });
    const ids = ['upsert_deal', 'log_intent_signal'].map(nodeId => {
      const call = calls.find(entry => entry.nodeId === nodeId);
      assert.ok(call && isObject(call.args), nodeId);
      return call.args.external_id;
    });
    const digest = pairDigest(customer_id, session_id);
    assert.deepEqual(ids, [`conv-deal:${digest}`, `conv-activity:${digest}`]);
    assert.equal(identity.deal_key, `conv-deal:${digest}`);
    assert.equal(identity.activity_key, `conv-activity:${digest}`);
    assert.equal(identity.enroll_key, `conv-enroll:${digest}`);
    return { deal: String(identity.deal_key), activity: String(identity.activity_key), enroll: String(identity.enroll_key) };
  };
  const first = await keysFor('evt_high_intent_abandoned_0001', 'customer_555', 'session_1');
  const second = await keysFor('evt_high_intent_abandoned_0002', 'customer_555', 'session_2');
  const otherCustomer = await keysFor('evt_high_intent_abandoned_0004', 'customer_556', 'session_1');
  assert.notEqual(first.deal, second.deal);
  assert.notEqual(first.activity, second.activity);
  assert.notEqual(first.deal, otherCustomer.deal);
  assert.notEqual(first.activity, otherCustomer.activity);
  assert.notEqual(first.enroll, otherCustomer.enroll);
  assert.deepEqual(await keysFor('evt_high_intent_abandoned_0003', 'customer_555', 'session_1'), first);
  const left = await keysFor('evt_high_intent_abandoned_0005', 'a:b', 'c');
  const right = await keysFor('evt_high_intent_abandoned_0006', 'a', 'b:c');
  assert.notEqual(left.deal, right.deal);
  assert.notEqual(left.activity, right.activity);
  assert.notEqual(left.enroll, right.enroll);
});

test('cross-estate flows stop before any write when refreshed state shows the situation resolved', async () => {
  const cases: Array<[string, string, Record<string, unknown>]> = [
    ['estate-vip-churn-rescue', 'refresh_subscription', { cancellation_requested: false }],
    ['estate-vip-churn-rescue', 'refresh_subscription', { status: 'cancelled' }],
    ['estate-vip-churn-rescue', 'refresh_subscription', { active_cancellation_request_id: null }],
    ['estate-vip-churn-rescue', 'refresh_subscription', { active_cancellation_request_id: 'cancel_req_457' }],
    ['estate-vip-churn-rescue', 'refresh_subscription', { active_cancellation_request_id: '' }],
    ['estate-vip-churn-rescue', 'refresh_subscription', { retention_offer_applied_for_request_id: 'cancel_req_456' }],
    ['estate-vip-churn-rescue', 'refresh_subscription', { contract_id: 'contract_457' }],
    ['estate-vip-churn-rescue', 'refresh_subscription', { customer_id: 'customer_457' }],
    ['estate-negative-review-escalation', 'refresh_review', { status: 'hidden' }],
    ['estate-negative-review-escalation', 'refresh_review', { status: 'pending' }],
    ['estate-negative-review-escalation', 'refresh_review', { verified_purchase: false }],
    ['estate-negative-review-escalation', 'refresh_review', { alert_status: 'resolved' }],
    ['estate-negative-review-escalation', 'refresh_review', { alert_id: null }],
    ['estate-negative-review-escalation', 'refresh_review', { rating: 4 }],
    ['estate-negative-review-escalation', 'refresh_order', { financial_status: 'refunded' }],
    ['estate-negative-review-escalation', 'refresh_order', { order_id: 'ord_790' }],
    ['estate-convert-high-intent-crm-handoff', 'refresh_funnel', { converted: true, funnel_step: 'purchased' }],
    ['estate-convert-high-intent-crm-handoff', 'refresh_funnel', { intent_score_bps: 7499 }],
    ['estate-convert-high-intent-crm-handoff', 'refresh_funnel', { session_id: 'session_8842' }],
    ['estate-convert-high-intent-crm-handoff', 'refresh_experiment', { guardrail_status: 'breached', status: 'paused' }],
    ['estate-convert-high-intent-crm-handoff', 'refresh_experiment', { experiment_id: 'experiment_124' }],
  ];
  for (const [slug, nodeId] of [
    ['estate-negative-review-escalation', 'refresh_review'], ['estate-convert-high-intent-crm-handoff', 'refresh_experiment'],
  ] as const) {
    const flow = crossEstateFlow(slug);
    const node = flow.nodes.find(n => n.id === nodeId)!;
    assert.ok(matchesJsonSchema(flow.pinData?.[nodeId], tools[String(node.tool)]!.outputSchema), slug);
    const run = await simulateFlowDryRun(flow);
    assert.ok(run.ok, run.error);
    assert.equal(toolWrites(flow, run).length, 3, slug);
  }
  for (const [slug, nodeId, changed] of cases) {
    const flow = crossEstateFlow(slug);
    const node = flow.nodes.find(n => n.id === nodeId)!;
    const original = flow.pinData?.[nodeId];
    assert.ok(isObject(original));
    const current = { ...original, ...changed };
    assert.ok(matchesJsonSchema(current, tools[String(node.tool)]!.outputSchema), `${slug}: ${JSON.stringify(changed)}`);
    const run = await simulateFlowDryRun(flow, { pinData: { [nodeId]: current } });
    assert.ok(run.ok, run.error);
    assert.equal(run.executedExternalWrites, 0);
    assert.equal(toolWrites(flow, run).length, 0, `${slug}: ${JSON.stringify(changed)}`);
    assert.equal(run.steps.at(-1)?.type, 'branch');
  }
});

test('VIP churn rescue qualifies on tier or lifetime value and gates the offer behind approval', async () => {
  const flow = crossEstateFlow('estate-vip-churn-rescue');
  const subscription = flow.pinData?.refresh_subscription;
  const account = flow.pinData?.refresh_account;
  assert.ok(isObject(subscription) && isObject(account));
  for (const [tier, accountTier, lifetime_value_cents, qualifies] of [
    ['vip', 'standard', 1000, true], ['standard', 'strategic', 1000, true], ['standard', 'standard', 250000, true],
    ['plus', 'growth', 249999, false],
  ] as const) {
    const run = await simulateFlowDryRun(flow, {
      pinData: { refresh_subscription: { ...subscription, tier, lifetime_value_cents }, refresh_account: { ...account, tier: accountTier } },
    });
    assert.ok(run.ok, run.error);
    assert.equal(run.steps.some(s => s.type === 'approval'), qualifies, `${tier}/${accountTier}/${lifetime_value_cents}`);
    assert.equal(toolWrites(flow, run).length > 0, qualifies);
  }
  const approval = flow.nodes.find(n => n.type === 'approval')!;
  const offer = flow.nodes.find(n => n.tool === 'subscriptions_apply_retention_offer_if_unchanged')!;
  assert.equal(flow.nodes.some(n => n.tool === 'subscriptions_apply_retention_offer'), false);
  assert.equal(approval.risk, 'high');
  assert.equal(approval.governedTool, 'subscriptions_apply_retention_offer_if_unchanged');
  assert.equal(tools.subscriptions_apply_retention_offer_if_unchanged!.defaultRisk, 'high');
  const discount = { $expr: 'steps.compute_discount.output.discount_cents' };
  const percent = { $expr: 'steps.compute_discount.output.discount_percent' };
  assert.deepEqual(offer.args, {
    contract_id: { $expr: 'steps.refresh_subscription.output.contract_id' }, offer_code: 'save_15_pct', discount_percent: percent,
    expected_cancellation_request_id: { $expr: 'steps.refresh_subscription.output.active_cancellation_request_id' },
    expected_contract_revision: { $expr: 'steps.refresh_subscription.output.contract_revision' },
    expected_customer_id: { $expr: 'steps.refresh_subscription.output.customer_id' },
    expected_amount_cents: { $expr: 'steps.refresh_subscription.output.amount_cents' },
    expected_currency: { $expr: 'steps.refresh_subscription.output.currency' },
    expected_next_billing_at: { $expr: 'coalesce(steps.refresh_subscription.output.next_billing_at, null)' },
  });
  assert.ok(isObject(approval.governedArgs) && isObject(approval.input));
  assert.deepEqual(approval.governedArgs, offer.args);
  assert.deepEqual(approval.amountCents, discount);
  assert.deepEqual(approval.input.discount_cents, discount);
  assert.deepEqual(approval.input.discount_percent, percent);
  assert.deepEqual(approval.currency, { $expr: 'steps.refresh_subscription.output.currency' });
  assert.doesNotMatch(JSON.stringify([approval, offer]), /"(discount_cents|discount_percent|amountCents)":\d/);
  const order = flow.nodes.map(n => n.id);
  for (const id of ['open_rescue_ticket', 'create_owner_task', 'pause_promotions']) {
    assert.ok(order.indexOf(id) < order.indexOf(approval.id), id);
    assert.ok(reachableFrom(flow, id).has(approval.id), id);
    assert.equal(flow.nodes.find(n => n.id === id)!.warrantRef, undefined);
  }
  assert.equal(tools.campaigns_pause_profile_promotions!.sideEffects, 'idempotent');
  for (const decision of ['rejected', 'expired']) {
    const run = await simulateFlowDryRun(flow, { pinData: { approve_retention: { decision } } });
    assert.ok(run.ok, run.error);
    assert.equal(run.steps.some(s => s.nodeId === offer.id), false, decision);
    assert.equal(run.steps.at(-1)?.nodeId, 'note_offer_declined');
  }
});

test('the retention discount is the largest whole percent up to 15 that stays within 1,500 cents, in every binding', async () => {
  const flow = crossEstateFlow('estate-vip-churn-rescue');
  const compute = flow.nodes.find(n => n.id === 'compute_discount')!;
  assert.deepEqual(compute.input, { amount_cents: { $expr: 'steps.refresh_subscription.output.amount_cents' } });
  assert.ok(typeof compute.code === 'string');
  assert.doesNotMatch(compute.code, /\/\/|\/\*|\*\/|#/);
  assert.deepEqual(flow.nodes.find(n => n.id === 'offer_has_value')!.condition, {
    op: 'and',
    children: [
      { op: 'gte', path: 'steps.compute_discount.output.discount_percent', value: 1 },
      { op: 'gte', path: 'steps.compute_discount.output.discount_cents', value: 1 },
    ],
  });
  const health = tools.subscriptions_get_contract_health!.outputSchema;
  assert.ok(isObject(health.properties) && Array.isArray(health.required));
  assert.deepEqual(health.properties.amount_cents, { type: 'integer', minimum: 0 });
  assert.ok(health.required.includes('amount_cents') && health.required.includes('currency'));
  assert.deepEqual(flow.pinData?.compute_discount, runCodeNode(compute, { amount_cents: 12000 }));
  for (const invalid of [1.5, -1, '5000', null, undefined, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => runCodeNode(compute, { amount_cents: invalid }), /amount_cents/, String(invalid));
  }
  const { compute_discount: _pinned, apply_retention_offer: _applied, ...pinData } = flow.pinData ?? {};
  for (const [amount_cents, discount_percent, discount_cents] of [
    [5000, 15, 750], [10000, 15, 1500], [9999, 15, 1499], [1234, 15, 185], [7, 15, 1], [10001, 14, 1400], [12000, 12, 1440],
    [20000, 7, 1400], [150000, 1, 1500], [100000, 1, 1000], [6, 15, 0], [150001, 0, 0], [900000, 0, 0], [0, 0, 0],
  ] as const) {
    const subscription = { ...flow.pinData!.refresh_subscription as object, amount_cents };
    const live = { refresh_subscription: subscription };
    assert.ok(matchesJsonSchema(subscription, health), String(amount_cents));
    const probe = await simulateFlowDryRun({ ...flow, pinData }, { pinData: live });
    assert.ok(probe.ok, probe.error);
    const stub = probe.steps.find(s => s.nodeId === compute.id)?.output;
    assert.ok(isObject(stub));
    assert.deepEqual(stub.args, { amount_cents });
    const computed = runCodeNode(compute, stub.args);
    assert.deepEqual(computed, { discount_percent, discount_cents });
    assert.ok(discount_cents <= 1500 && discount_percent <= 15);
    assert.equal(discount_cents, Math.floor(amount_cents * discount_percent / 100));
    const requested: unknown[] = [];
    const run = await simulateFlowDryRun({ ...flow, pinData }, {
      pinData: { ...live, compute_discount: computed },
      onApprovalDryRun: (_node, args) => {
        requested.push(args);
        return { decision: 'approved', actionId: 'action_1', warrant: { actionId: 'action_1', warrantId: 'warrant_1' } };
      },
    });
    assert.ok(run.ok, run.error);
    const ids = run.steps.map(s => s.nodeId);
    for (const id of ['open_rescue_ticket', 'create_owner_task', 'pause_promotions']) assert.ok(ids.includes(id), id);
    if (discount_cents === 0) {
      assert.equal(ids.at(-1), 'offer_has_value');
      assert.deepEqual(requested, []);
      continue;
    }
    assert.equal(requested.length, 1);
    assert.ok(isObject(requested[0]));
    assert.equal(requested[0].discount_cents, discount_cents);
    assert.equal(requested[0].discount_percent, discount_percent);
    assert.equal(requested[0].amount_cents, amount_cents);
    assert.equal(requested[0].expected_amount_cents, amount_cents);
    const applied = run.steps.find(s => s.nodeId === 'apply_retention_offer')?.output;
    assert.ok(isObject(applied));
    assert.deepEqual(applied.args, {
      contract_id: 'contract_456',
      offer_code: 'save_15_pct',
      discount_percent,
      expected_cancellation_request_id: 'cancel_req_456',
      expected_contract_revision: 'rev_0007',
      expected_customer_id: 'customer_456',
      expected_amount_cents: amount_cents,
      expected_currency: 'USD',
      expected_next_billing_at: '2026-01-15T00:00:00Z',
    });
    assert.ok(matchesJsonSchema(applied.args, tools.subscriptions_apply_retention_offer_if_unchanged!.inputSchema));
  }
});

test('a cancellation request that already received a retention offer or lacks valid CAS fields exits cleanly before opening tickets or proposing approval', async () => {
  const flow = crossEstateFlow('estate-vip-churn-rescue');
  const subscription = flow.pinData?.refresh_subscription;
  const account = flow.pinData?.refresh_account;
  assert.ok(isObject(subscription) && isObject(account));
  assert.equal(subscription.retention_offer_applied_for_request_id, null);
  assert.deepEqual(flow.nodes.find(n => n.id === 'compare_prior_offer'), {
    id: 'compare_prior_offer', type: 'compare_datasets',
    a: [{ cancellation_request_id: { $expr: "coalesce(steps.refresh_subscription.output.active_cancellation_request_id, '')" } }],
    b: [{ cancellation_request_id: { $expr: "coalesce(steps.refresh_subscription.output.retention_offer_applied_for_request_id, '')" } }],
    keyField: 'cancellation_request_id',
  });
  const validator = flow.nodes.find(n => n.id === 'validate_contract_state')!;
  assert.equal(validator.type, 'code');
  assert.equal(validator.language, 'javascript');
  assert.equal(validator.sideEffects, 'none');
  assert.ok(typeof validator.code === 'string');
  assert.doesNotMatch(validator.code, /\/\/|\/\*|\*\/|#/);
  assert.deepEqual(validator.input, {
    contract: { $expr: 'steps.refresh_subscription.output' },
    account: { $expr: 'steps.refresh_account.output' },
  });
  assert.deepEqual(flow.pinData?.validate_contract_state, runCodeNode(validator, { contract: subscription, account }));
  const gate = flow.nodes.find(n => n.id === 'vip_still_cancelling')!;
  assert.ok(isObject(gate.condition) && Array.isArray(gate.condition.children));
  assert.deepEqual(gate.condition.children[3], {
    op: 'none', path: 'steps.compare_prior_offer.output.same',
    where: { op: 'exists', path: 'cancellation_request_id', value: true },
  });
  assert.deepEqual(gate.condition.children[4], {
    op: 'eq', path: 'steps.validate_contract_state.output.valid', value: true,
  });
  const health = tools.subscriptions_get_contract_health!.outputSchema;
  for (const [appliedFor, proceeds] of [
    [null, true], ['cancel_req_100', true], ['cancel_req_456', false],
  ] as const) {
    const live = { ...subscription, retention_offer_applied_for_request_id: appliedFor };
    assert.ok(matchesJsonSchema(live, health), String(appliedFor));
    const validated = runCodeNode(validator, { contract: live, account });
    assert.deepEqual(validated, { valid: proceeds }, String(appliedFor));
    const run = await simulateFlowDryRun(flow, {
      pinData: { refresh_subscription: live, validate_contract_state: validated },
      strictKernelExpr: true,
    });
    assert.ok(run.ok, run.error);
    assert.equal(run.executedExternalWrites, 0);
    assert.equal(run.steps.some(s => s.nodeId === 'approve_retention'), proceeds, String(appliedFor));
    assert.equal(toolWrites(flow, run).length > 0, proceeds, String(appliedFor));
    if (!proceeds) assert.equal(run.steps.at(-1)?.nodeId, gate.id);
  }
  const { retention_offer_applied_for_request_id: _prior, ...missingPrior } = subscription;
  const { contract_revision: _rev, ...missingRevision } = subscription;
  const { currency: _curr, ...missingCurrency } = subscription;
  const { next_billing_at: _next, ...unscheduledSub } = subscription;
  assert.deepEqual(runCodeNode(validator, { contract: unscheduledSub, account }), { valid: true });
  assert.deepEqual(runCodeNode(validator, { contract: { ...subscription, next_billing_at: null }, account }), { valid: true });
  for (const validTs of [
    '2024-02-29T23:59:59.123+05:30',
    '2026-06-15t12:30:00.1234567890z',
    '2026-06-15t12:30:00+02:00',
  ]) {
    assert.deepEqual(runCodeNode(validator, { contract: { ...subscription, next_billing_at: validTs }, account }), { valid: true }, validTs);
    assert.ok(matchesJsonSchema({ ...subscription, next_billing_at: validTs }, health), validTs);
  }
  assert.equal(matchesJsonSchema({ ...subscription, next_billing_at: '2026-06-15T23:59:60Z' }, health), false);
  for (const malformed of [
    missingPrior,
    { ...subscription, retention_offer_applied_for_request_id: '' },
    { ...subscription, retention_offer_applied_for_request_id: '   ' },
    { ...subscription, retention_offer_applied_for_request_id: false },
    missingRevision,
    { ...subscription, contract_revision: '' },
    { ...subscription, contract_revision: '   ' },
    missingCurrency,
    { ...subscription, currency: 'US' },
    { ...subscription, amount_cents: -1 },
    { ...subscription, amount_cents: 12.5 },
    { ...subscription, next_billing_at: '' },
    { ...subscription, next_billing_at: '   ' },
    { ...subscription, next_billing_at: 'not-a-date' },
    { ...subscription, next_billing_at: '2026-02-29T00:00:00Z' },
    { ...subscription, next_billing_at: '2026-02-31T00:00:00Z' },
    { ...subscription, next_billing_at: '2026-01-15' },
    { ...subscription, next_billing_at: '2026-01-15T24:00:00Z' },
    { ...subscription, next_billing_at: '2026-06-15T23:59:60Z' },
    { ...subscription, next_billing_at: '2026-01-15T00:00:61Z' },
    { ...subscription, next_billing_at: '2026-01-15T00:00:00+25:00' },
    { ...subscription, next_billing_at: 123 },
    null,
    {},
  ]) {
    const validated = runCodeNode(validator, { contract: malformed, account });
    assert.deepEqual(validated, { valid: false }, JSON.stringify(malformed));
    if (isObject(malformed)) {
      const run = await simulateFlowDryRun(flow, {
        pinData: { refresh_subscription: malformed, validate_contract_state: validated },
        strictKernelExpr: true,
      });
      assert.ok(run.ok, run.error);
      assert.equal(toolWrites(flow, run).length, 0, JSON.stringify(malformed));
      assert.equal(run.steps.some(s => s.nodeId === 'approve_retention'), false, JSON.stringify(malformed));
      assert.equal(run.steps.at(-1)?.nodeId, gate.id, JSON.stringify(malformed));
    }
  }
  for (const badAccount of [
    { ...account, company_id: '' },
    { ...account, company_id: '   ' },
    { ...account, owner_id: '' },
    { ...account, owner_id: '   ' },
    {},
  ]) {
    const validated = runCodeNode(validator, { contract: subscription, account: badAccount });
    assert.deepEqual(validated, { valid: false }, JSON.stringify(badAccount));
    const run = await simulateFlowDryRun(flow, {
      pinData: { refresh_account: badAccount, validate_contract_state: validated },
      strictKernelExpr: true,
    });
    assert.ok(run.ok, run.error);
    assert.equal(toolWrites(flow, run).length, 0, JSON.stringify(badAccount));
    assert.equal(run.steps.at(-1)?.nodeId, gate.id, JSON.stringify(badAccount));
  }
});

test('the approved retention write connects directly to Connect with all six atomic CAS preconditions and reconciles already-applied vs stale cleanly', async () => {
  const flow = crossEstateFlow('estate-vip-churn-rescue');
  const approval = flow.nodes.find(n => n.type === 'approval')!;
  const write = flow.nodes.find(n => n.id === 'apply_retention_offer')!;
  const verify = flow.nodes.find(n => n.id === 'verify_applied_outcome')!;
  const descriptor = tools.subscriptions_apply_retention_offer_if_unchanged!;
  assert.equal(write.tool, 'subscriptions_apply_retention_offer_if_unchanged');
  assert.equal(write.schemaHash, descriptor.schemaHash);
  assert.equal(write.schemaHash, 'sha256:bd3af50284f109cf5810b3d969b73665279d7efb1789b345578d02a5d221edf2');
  assert.equal(approval.governedSchemaHash, write.schemaHash);
  for (const removed of [
    'recheck_subscription', 'compare_terms', 'still_eligible_after_approval', 'verify_applied_contract',
    'offer_was_applied', 'offer_already_applied_elsewhere',
  ]) {
    assert.equal(flow.nodes.some(n => n.id === removed), false, removed);
    assert.equal(Object.hasOwn(flow.pinData ?? {}, removed), false, removed);
    assert.equal(Object.hasOwn(flow.ui?.positions ?? {}, removed), false, removed);
  }
  assert.deepEqual(flow.edges.filter(e => e.from === approval.id && e.port === 'approved').map(e => e.to), [write.id]);
  assert.deepEqual(flow.edges.filter(e => e.to === write.id).map(e => [e.from, e.port]), [[approval.id, 'approved']]);
  assert.ok(isObject(descriptor.inputSchema) && Array.isArray(descriptor.inputSchema.required));
  const expected: Record<string, { $expr: string }> = {
    expected_cancellation_request_id: { $expr: 'steps.refresh_subscription.output.active_cancellation_request_id' },
    expected_contract_revision: { $expr: 'steps.refresh_subscription.output.contract_revision' },
    expected_customer_id: { $expr: 'steps.refresh_subscription.output.customer_id' },
    expected_amount_cents: { $expr: 'steps.refresh_subscription.output.amount_cents' },
    expected_currency: { $expr: 'steps.refresh_subscription.output.currency' },
    expected_next_billing_at: { $expr: 'coalesce(steps.refresh_subscription.output.next_billing_at, null)' },
  };
  assert.ok(isObject(approval.governedArgs) && isObject(approval.input) && isObject(write.args));
  for (const [key, source] of Object.entries(expected)) {
    assert.ok(descriptor.inputSchema.required.includes(key), key);
    assert.deepEqual(write.args[key], source, key);
    assert.deepEqual(approval.governedArgs[key], source, key);
    assert.deepEqual(approval.input[key], source, key);
  }
  const before = flow.pinData?.refresh_subscription;
  assert.ok(isObject(before) && flow.pinData);
  const { apply_retention_offer: pinnedResult, ...pinData } = flow.pinData;
  assert.ok(matchesJsonSchema(pinnedResult, descriptor.outputSchema));
  const send = async (overrides: Record<string, unknown>, triggerOverrides: Record<string, unknown> = {}) => {
    const live: Record<string, unknown> = { ...before, ...overrides };
    if (Object.hasOwn(overrides, 'next_billing_at') && overrides.next_billing_at === undefined) {
      delete live.next_billing_at;
    }
    const event = flow.pinData![flow.trigger.id];
    assert.ok(isObject(event) && isObject(event.properties));
    const trigger = { ...event, properties: { ...event.properties, ...triggerOverrides } };
    const requested: unknown[] = [];
    const run = await simulateFlowDryRun({ ...flow, pinData }, {
      strictKernelExpr: true,
      pinData: { [flow.trigger.id]: trigger, refresh_subscription: live },
      onApprovalDryRun: (_node, args) => {
        requested.push(args);
        return { decision: 'approved', actionId: 'action_1', warrant: { actionId: 'action_1', warrantId: 'warrant_1' } };
      },
    });
    assert.ok(run.ok, run.error);
    assert.equal(run.executedExternalWrites, 0);
    const sent = run.steps.find(s => s.nodeId === write.id)?.output;
    assert.ok(isObject(sent) && isObject(sent.args));
    assert.ok(matchesJsonSchema(sent.args, descriptor.inputSchema));
    assert.equal(requested.length, 1);
    assert.ok(isObject(requested[0]));
    for (const key of Object.keys(expected)) assert.deepEqual(requested[0][key], sent.args[key], key);
    return sent.args;
  };
  assert.deepEqual(await send({}), {
    contract_id: 'contract_456',
    offer_code: 'save_15_pct',
    discount_percent: 12,
    expected_cancellation_request_id: 'cancel_req_456',
    expected_contract_revision: 'rev_0007',
    expected_customer_id: 'customer_456',
    expected_amount_cents: 12000,
    expected_currency: 'USD',
    expected_next_billing_at: '2026-01-15T00:00:00Z',
  });
  const later = await send(
    { active_cancellation_request_id: 'cancel_req_900', contract_revision: 'rev_0031', customer_id: 'customer_900', currency: 'CAD', next_billing_at: undefined },
    { cancellation_request_id: 'cancel_req_900', customer_id: 'customer_900' },
  );
  assert.equal(later.expected_cancellation_request_id, 'cancel_req_900');
  assert.equal(later.expected_contract_revision, 'rev_0031');
  assert.equal(later.expected_customer_id, 'customer_900');
  assert.equal(later.expected_currency, 'CAD');
  assert.equal(later.expected_next_billing_at, null);
  const router = flow.nodes.find(n => n.id === 'route_applied_outcome')!;
  const alreadyExit = flow.nodes.find(n => n.id === 'offer_already_applied_for_request')!;
  const indeterminateExit = flow.nodes.find(n => n.id === 'offer_outcome_indeterminate')!;
  assert.equal(verify.type, 'code');
  assert.equal(verify.sideEffects, 'none');
  assert.deepEqual(router, {
    id: 'route_applied_outcome', type: 'switch',
    cases: [
      {
        port: 'applied',
        condition: {
          op: 'and',
          children: [
            { op: 'eq', path: 'steps.verify_applied_outcome.output.outcome', value: 'applied' },
            { op: 'eq', path: 'steps.apply_retention_offer.output.applied', value: true },
            { op: 'eq', path: 'steps.apply_retention_offer.output.conflict_reason', value: null },
          ],
        },
      },
      {
        port: 'already_applied',
        condition: {
          op: 'and',
          children: [
            { op: 'eq', path: 'steps.verify_applied_outcome.output.outcome', value: 'already_applied' },
            { op: 'eq', path: 'steps.apply_retention_offer.output.applied', value: false },
            { op: 'eq', path: 'steps.apply_retention_offer.output.conflict_reason', value: 'offer_already_applied_for_request' },
          ],
        },
      },
      {
        port: 'confirmed_conflict',
        condition: {
          op: 'and',
          children: [
            { op: 'eq', path: 'steps.verify_applied_outcome.output.outcome', value: 'confirmed_conflict' },
            { op: 'eq', path: 'steps.apply_retention_offer.output.applied', value: false },
            { op: 'in', path: 'steps.apply_retention_offer.output.conflict_reason', values: ['revision_mismatch', 'terms_changed', 'cancellation_inactive'] },
          ],
        },
      },
    ],
  });
  assert.deepEqual(alreadyExit, {
    id: 'offer_already_applied_for_request', type: 'transform', output: { reason: 'offer-already-applied-for-request' },
  });
  assert.deepEqual(indeterminateExit, {
    id: 'offer_outcome_indeterminate', type: 'transform', output: { reason: 'retention-offer-outcome-indeterminate' },
  });
  assert.deepEqual(flow.edges.filter(e => e.from === write.id).map(e => [e.port, e.to]), [['out', verify.id]]);
  assert.deepEqual(flow.edges.filter(e => e.from === verify.id).map(e => [e.port, e.to]), [['out', router.id]]);
  assert.deepEqual(flow.edges.filter(e => e.from === router.id).map(e => [e.port, e.to]), [
    ['applied', 'tag_offer_applied'],
    ['already_applied', alreadyExit.id],
    ['confirmed_conflict', 'tag_offer_stale'],
    ['default', indeterminateExit.id],
  ]);
  assert.deepEqual(flow.edges.filter(e => e.from === alreadyExit.id), []);
  assert.deepEqual(flow.edges.filter(e => e.from === indeterminateExit.id), []);
  assert.deepEqual(flow.edges.filter(e => e.to === 'tag_offer_applied').map(e => [e.from, e.port]), [[router.id, 'applied']]);
  const stale = flow.nodes.find(n => n.id === 'tag_offer_stale')!;
  assert.equal(stale.sideEffects, 'idempotent');
  assert.equal(stale.warrantRef, undefined);
  const runOutcome = async (result: unknown) => {
    const verified = runCodeNode(verify, {
      result,
      expected_contract_id: 'contract_456',
      expected_cancellation_request_id: 'cancel_req_456',
    });
    const run = await simulateFlowDryRun(flow, {
      pinData: { apply_retention_offer: result, verify_applied_outcome: verified },
      strictKernelExpr: true,
    });
    assert.ok(run.ok, run.error);
    return { verified, run, ids: run.steps.map(s => s.nodeId) };
  };
  const alreadyApplied = {
    applied: false,
    contract_id: 'contract_456',
    cancellation_request_id: 'cancel_req_456',
    contract_revision: 'rev_0008',
    conflict_reason: 'offer_already_applied_for_request',
  };
  assert.ok(matchesJsonSchema(alreadyApplied, descriptor.outputSchema));
  const reconciled = await runOutcome(alreadyApplied);
  assert.deepEqual(reconciled.verified, { outcome: 'already_applied', applied: false, already_applied: true, confirmed_conflict: false });
  assert.equal(reconciled.ids.includes('tag_offer_applied'), false);
  assert.equal(reconciled.ids.includes('tag_offer_stale'), false);
  assert.deepEqual(reconciled.ids.slice(-4), [
    'apply_retention_offer', 'verify_applied_outcome', 'route_applied_outcome', 'offer_already_applied_for_request',
  ]);
  assert.deepEqual(reconciled.run.steps.at(-1)?.output, { reason: 'offer-already-applied-for-request' });
  for (const conflict_reason of ['revision_mismatch', 'terms_changed', 'cancellation_inactive']) {
    const refused = {
      applied: false, contract_id: 'contract_456', cancellation_request_id: 'cancel_req_456', contract_revision: 'rev_0009', conflict_reason,
    };
    assert.ok(matchesJsonSchema(refused, descriptor.outputSchema), conflict_reason);
    const staleRun = await runOutcome(refused);
    assert.deepEqual(staleRun.verified, { outcome: 'confirmed_conflict', applied: false, already_applied: false, confirmed_conflict: true });
    assert.equal(staleRun.ids.includes('tag_offer_applied'), false, conflict_reason);
    assert.equal(staleRun.ids.includes('offer_already_applied_for_request'), false, conflict_reason);
    assert.deepEqual(staleRun.ids.slice(-4), [
      'apply_retention_offer', 'verify_applied_outcome', 'route_applied_outcome', 'tag_offer_stale',
    ], conflict_reason);
    const contradictory = { ...refused, applied: true };
    const blocked = await runOutcome(contradictory);
    assert.deepEqual(blocked.verified, { outcome: 'indeterminate', applied: false, already_applied: false, confirmed_conflict: false });
    assert.equal(blocked.ids.includes('tag_offer_applied'), false, `contradictory ${conflict_reason}`);
    assert.equal(blocked.ids.includes('tag_offer_stale'), false, `contradictory ${conflict_reason}`);
    assert.deepEqual(blocked.ids.slice(-4), [
      'apply_retention_offer', 'verify_applied_outcome', 'route_applied_outcome', 'offer_outcome_indeterminate',
    ], `contradictory ${conflict_reason}`);
    assert.deepEqual(blocked.run.steps.at(-1)?.output, { reason: 'retention-offer-outcome-indeterminate' });
  }
  const contradictoryAlready = await runOutcome({ ...alreadyApplied, applied: true });
  assert.equal(contradictoryAlready.ids.includes('tag_offer_applied'), false);
  assert.equal(contradictoryAlready.ids.includes('tag_offer_stale'), false);
  assert.equal(contradictoryAlready.ids.includes('offer_already_applied_for_request'), false);
  assert.equal(contradictoryAlready.ids.at(-1), 'offer_outcome_indeterminate');
});

test('the experiment guardrail must report healthy or warning before any handoff write', async () => {
  const flow = crossEstateFlow('estate-convert-high-intent-crm-handoff');
  const gate = flow.nodes.find(n => n.id === 'still_high_intent')!;
  assert.ok(isObject(gate.condition) && Array.isArray(gate.condition.children));
  const path = 'steps.refresh_experiment.output.guardrail_status';
  assert.deepEqual(gate.condition.children.at(-1), {
    op: 'or', children: [{ op: 'eq', path, value: 'healthy' }, { op: 'eq', path, value: 'warning' }],
  });
  assert.doesNotMatch(JSON.stringify(gate.condition.children.at(-1)), /"neq"/);
  assert.deepEqual(gate.condition.children.filter(child => isObject(child) && child.op === 'neq'), []);
  const experiment = flow.pinData?.refresh_experiment;
  assert.ok(isObject(experiment));
  const { guardrail_status: _status, ...missing } = experiment;
  for (const [current, proceeds] of [
    [{ ...experiment, guardrail_status: 'healthy' }, true], [{ ...experiment, guardrail_status: 'warning' }, true],
    [{ ...experiment, guardrail_status: 'breached' }, false], [missing, false],
    [{ ...experiment, guardrail_status: undefined }, false], [{ ...experiment, guardrail_status: null }, false],
    [{ ...experiment, guardrail_status: 'unknown' }, false], [{ ...experiment, guardrail_status: '' }, false],
    [{}, false],
  ] as const) {
    const run = await simulateFlowDryRun(flow, { pinData: { refresh_experiment: current } });
    assert.ok(run.ok, run.error);
    assert.equal(run.finalStatus, 'succeeded');
    assert.equal(run.executedExternalWrites, 0);
    assert.equal(toolWrites(flow, run).length > 0, proceeds, JSON.stringify(current));
    if (!proceeds) assert.equal(run.steps.at(-1)?.nodeId, gate.id);
  }
});

test('only a published review from a verified purchase opens a recovery ticket', async () => {
  const flow = crossEstateFlow('estate-negative-review-escalation');
  const gate = flow.nodes.find(n => n.id === 'still_needs_recovery')!;
  assert.ok(isObject(gate.condition) && Array.isArray(gate.condition.children));
  assert.deepEqual(gate.condition.children.slice(1, 3), [
    { op: 'eq', path: 'steps.refresh_review.output.status', value: 'published' },
    { op: 'eq', path: 'steps.refresh_review.output.verified_purchase', value: true },
  ]);
  const review = flow.pinData?.refresh_review;
  assert.ok(isObject(review));
  assert.equal(review.status, 'published');
  assert.equal(review.verified_purchase, true);
  const { status: _status, ...withoutStatus } = review;
  const { verified_purchase: _verified, ...withoutVerification } = review;
  for (const [current, escalates] of [
    [review, true], [{ ...review, status: 'pending' }, false], [{ ...review, status: 'hidden' }, false],
    [{ ...review, verified_purchase: false }, false], [withoutStatus, false], [withoutVerification, false],
  ] as const) {
    const run = await simulateFlowDryRun(flow, { pinData: { refresh_review: current } });
    assert.ok(run.ok, run.error);
    assert.equal(run.steps.some(s => s.nodeId === 'open_sla_ticket'), escalates, JSON.stringify(current));
    assert.equal(toolWrites(flow, run).length > 0, escalates);
    if (!escalates) assert.equal(run.steps.at(-1)?.nodeId, gate.id);
  }
});

test('negative review escalation starts when a low verified rating is published, immediately or after moderation', async () => {
  const flow = crossEstateFlow('estate-negative-review-escalation');
  assert.equal(flow.trigger.eventName, 'review_published');
  const trigger = registry.getTriggerByEventName('review_published')!;
  assert.equal(trigger.id, 'reviews_review_published');
  assert.equal(trigger.refreshQueryId, 'reviews.get_review');
  const state = registry.getQuery('reviews.get_review_state')!;
  assert.equal(flow.nodes[0]!.tool, state.toolOrOperation);
  assert.deepEqual(state.inputSchema, registry.getQuery('reviews.get_review')!.inputSchema);
  assert.deepEqual(flow.nodes[0]!.args, { review_id: { $expr: 'trigger.properties.review_id' } });
  assert.deepEqual(flow.trigger.filter, {
    op: 'and',
    children: [
      { op: 'lte', path: 'properties.rating', value: 2 }, { op: 'eq', path: 'properties.verified_purchase', value: true },
    ],
  });
  const event = flow.pinData?.[flow.trigger.id];
  assert.ok(isObject(event) && isObject(event.properties));
  assert.ok(matchesJsonSchema(event.properties, trigger.propertiesSchema));
  const published: Record<string, unknown> = event.properties;
  for (const [changed, starts] of [
    [{}, true], [{ rating: 2 }, true], [{ published_at: '2026-01-09T08:00:00Z' }, true],
    [{ rating: 3 }, false], [{ rating: 5 }, false], [{ verified_purchase: false }, false],
  ] as const) {
    const properties = { ...published, ...changed };
    assert.ok(matchesJsonSchema(properties, trigger.propertiesSchema), JSON.stringify(changed));
    assert.equal(evaluateFilter(flow.trigger.filter, { ...event, properties }), starts, JSON.stringify(changed));
  }
  const run = await simulateFlowDryRun(flow);
  assert.ok(run.ok, run.error);
  assert.deepEqual(toolWrites(flow, run).map(s => s.nodeId), ['open_sla_ticket', 'log_account_risk', 'tag_suppression']);
  assert.doesNotMatch(JSON.stringify(flow), /negative_review_received|review_submitted/);
});

test('negative review escalation carries identifiers only and never forwards review text', () => {
  const flow = crossEstateFlow('estate-negative-review-escalation');
  const personal = /email|phone|(^|_)ip($|_)|address|first_name|last_name/i;
  for (const expression of collectExpressions(flow)) {
    for (const path of expression.match(/(?:trigger|steps)(?:\.\w+)+/g) ?? []) {
      for (const field of path.split('.')) assert.doesNotMatch(field, personal, expression);
      assert.doesNotMatch(path, /refresh_review\.output\.(body|text|title|content)/);
    }
  }
  assert.doesNotMatch(JSON.stringify(flow.pinData), /[\w.+-]+@[\w.-]+|\b\d{3}[-. ]\d{3}[-. ]\d{4}\b/);
  const state = registry.getQuery('reviews.get_review_state')!;
  checkRequiredFields(state.outputSchema, [
    'review_id', 'product_id', 'store_id', 'order_id', 'customer_id', 'rating', 'status', 'alert_status', 'alert_id',
    'open_ticket_id', 'response_status', 'verified_purchase', 'helpful_count', 'updated_at',
  ]);
  const ticket = flow.nodes.find(n => n.tool === 'helpdesk_create_ticket_if_no_open')!;
  assert.ok(isObject(ticket.args));
  assert.equal(ticket.args.priority, 'high');
  assert.equal(ticket.args.sla_tier, 'priority');
  const tag = flow.nodes.find(n => n.tool === 'campaigns_add_suppression_tag')!;
  assert.ok(isObject(tag.args));
  assert.equal(tag.args.reason, 'negative_review');
});

test('high-intent handoff waits, then acts only on state refreshed after the wait', () => {
  const flow = crossEstateFlow('estate-convert-high-intent-crm-handoff');
  const wait = flow.nodes.find(n => n.type === 'wait')!;
  assert.equal(wait.durationSec, 3600);
  assert.deepEqual(flow.edges.filter(e => e.to === wait.id).map(e => [e.from, e.port]), [['identity_is_valid', 'true']]);
  const before = ['validate_identity', 'identity_is_valid', 'skipped_invalid_identity'];
  const after = reachableFrom(flow, wait.id);
  for (const node of flow.nodes.filter(n => n.id !== wait.id)) assert.equal(after.has(node.id), !before.includes(node.id), node.id);
  for (const id of before) assert.ok(['code', 'branch', 'transform'].includes(flow.nodes.find(n => n.id === id)!.type), id);
  const deal = flow.nodes.find(n => n.tool === 'crm_upsert_deal')!;
  assert.ok(isObject(deal.args));
  assert.deepEqual(deal.args.amount_cents, { $expr: 'steps.refresh_funnel.output.cart_value_cents' });
  assert.deepEqual(deal.args.company_id, { $expr: 'steps.refresh_account.output.company_id' });
  const journey = flow.nodes.find(n => n.tool === 'campaigns_enroll_journey')!;
  assert.equal(journey.sideEffects, 'non_idempotent');
  assert.deepEqual(journey.idempotencyKey, { $expr: 'steps.validate_identity.output.enroll_key' });
});

test('an approval granted for one cancellation request never discounts a later request on the same contract', async () => {
  const flow = crossEstateFlow('estate-vip-churn-rescue');
  const trigger = registry.getTriggerByEventName('cancellation_requested')!;
  const event = flow.pinData?.[flow.trigger.id];
  const before = flow.pinData?.refresh_subscription;
  assert.ok(isObject(event) && isObject(event.properties) && isObject(before));
  assert.ok(matchesJsonSchema(event.properties, trigger.propertiesSchema));
  assert.equal(event.properties.cancellation_request_id, 'cancel_req_456');
  assert.equal(before.active_cancellation_request_id, 'cancel_req_456');
  assert.deepEqual(flow.nodes.find(n => n.id === 'compare_request'), {
    id: 'compare_request', type: 'compare_datasets',
    a: [{
      contract_id: { $expr: "coalesce(trigger.properties.contract_id, '')" },
      customer_id: { $expr: "coalesce(trigger.properties.customer_id, '')" },
      cancellation_request_id: { $expr: "coalesce(trigger.properties.cancellation_request_id, '')" },
    }],
    b: [{
      contract_id: { $expr: "coalesce(steps.refresh_subscription.output.contract_id, '')" },
      customer_id: { $expr: "coalesce(steps.refresh_subscription.output.customer_id, '')" },
      cancellation_request_id: { $expr: "coalesce(steps.refresh_subscription.output.active_cancellation_request_id, '')" },
    }],
    keyField: 'cancellation_request_id',
  });
  const first = flow.nodes.find(n => n.id === 'vip_still_cancelling')!;
  assert.ok(isObject(first.condition) && Array.isArray(first.condition.children));
  assert.deepEqual(first.condition.children[2], {
    op: 'any', path: 'steps.compare_request.output.same',
    where: { op: 'and', children: ['cancellation_request_id', 'contract_id', 'customer_id'].map(path => ({ op: 'neq', path, value: '' })) },
  });
  const approval = flow.nodes.find(n => n.type === 'approval')!;
  assert.ok(isObject(approval.input));
  assert.deepEqual(approval.input.cancellation_request_id, { $expr: 'steps.refresh_subscription.output.active_cancellation_request_id' });
  const order = flow.nodes.map(n => n.id);
  assert.ok(order.indexOf('compare_request') < order.indexOf(first.id));
  assert.ok(reachableFrom(flow, 'compare_request').has(approval.id));
  const decide = async (pinData: Record<string, unknown>) => {
    const requested: unknown[] = [];
    const run = await simulateFlowDryRun(flow, {
      pinData,
      onApprovalDryRun: (_node, args) => {
        requested.push(args);
        return { decision: 'approved', actionId: 'action_1', warrant: { actionId: 'action_1', warrantId: 'warrant_1' } };
      },
    });
    assert.ok(run.ok, run.error);
    assert.equal(run.finalStatus, 'succeeded');
    assert.equal(run.executedExternalWrites, 0);
    return { ids: run.steps.map(s => s.nodeId), requested, run };
  };
  const unchanged = await decide({});
  assert.equal(unchanged.requested.length, 1);
  assert.ok(isObject(unchanged.requested[0]));
  assert.equal(unchanged.requested[0].cancellation_request_id, 'cancel_req_456');
  assert.equal(unchanged.ids.at(-1), 'tag_offer_applied');
  const verify = flow.nodes.find(n => n.id === 'verify_applied_outcome')!;
  const inactiveResult = {
    applied: false,
    contract_id: 'contract_456',
    cancellation_request_id: 'cancel_req_456',
    contract_revision: 'rev_0008',
    conflict_reason: 'cancellation_inactive',
  };
  const conflict = await decide({
    apply_retention_offer: inactiveResult,
    verify_applied_outcome: runCodeNode(verify, {
      result: inactiveResult, expected_contract_id: 'contract_456', expected_cancellation_request_id: 'cancel_req_456',
    }),
  });
  assert.equal(conflict.requested.length, 1);
  assert.equal(conflict.ids.includes('tag_offer_applied'), false);
  assert.deepEqual(conflict.ids.slice(conflict.ids.indexOf(approval.id) + 1), [
    'apply_retention_offer', 'verify_applied_outcome', 'route_applied_outcome', 'tag_offer_stale',
  ]);
  const stale = conflict.run.steps.find(s => s.nodeId === 'tag_offer_stale')?.output;
  assert.ok(isObject(stale) && isObject(stale.args));
  assert.equal(stale.args.tag, 'retention-offer-not-applied');
  const alreadyResult = { ...inactiveResult, conflict_reason: 'offer_already_applied_for_request' };
  const duplicate = await decide({
    apply_retention_offer: alreadyResult,
    verify_applied_outcome: runCodeNode(verify, {
      result: alreadyResult, expected_contract_id: 'contract_456', expected_cancellation_request_id: 'cancel_req_456',
    }),
  });
  assert.equal(duplicate.requested.length, 1);
  assert.equal(duplicate.ids.includes('tag_offer_applied'), false);
  assert.equal(duplicate.ids.includes('tag_offer_stale'), false);
  assert.deepEqual(duplicate.ids.slice(duplicate.ids.indexOf(approval.id) + 1), [
    'apply_retention_offer', 'verify_applied_outcome', 'route_applied_outcome', 'offer_already_applied_for_request',
  ]);
  for (const active_cancellation_request_id of ['cancel_req_457', null, '']) {
    const superseded = await decide({ refresh_subscription: { ...before, active_cancellation_request_id } });
    assert.deepEqual(superseded.requested, []);
    assert.equal(superseded.ids.at(-1), first.id);
    assert.equal(toolWrites(flow, superseded.run).length, 0);
  }
  const blankEvent = { ...event, properties: { ...event.properties, cancellation_request_id: '' } };
  const blank = await decide({ [flow.trigger.id]: blankEvent, refresh_subscription: { ...before, active_cancellation_request_id: '' } });
  assert.deepEqual(blank.requested, []);
  assert.equal(toolWrites(flow, blank.run).length, 0);
});

const escalationSkipped = { mode: 'skip', existingTicketId: '', idempotencyKey: '', activityKey: '', suppressionKey: '' };

function escalationKeys(reviewId: string, alertId: string) {
  const digest = pairDigest(reviewId, alertId);
  return {
    idempotencyKey: `neg-review:${digest}`, activityKey: `neg-review-activity:${digest}`, suppressionKey: `neg-review-suppress:${digest}`,
  };
}

test('the refreshed review decides between opening a ticket, finishing an open escalation and exiting', async () => {
  const flow = crossEstateFlow('estate-negative-review-escalation');
  const review = flow.pinData?.refresh_review;
  assert.ok(isObject(review) && flow.pinData);
  assert.deepEqual([review.alert_id, review.open_ticket_id], ['alert_789', null]);
  const prepare = flow.nodes.find(n => n.id === 'prepare_escalation')!;
  assert.equal(prepare.type, 'code');
  assert.equal(prepare.language, 'javascript');
  assert.equal(prepare.sideEffects, 'none');
  assert.ok(typeof prepare.code === 'string');
  assert.doesNotMatch(prepare.code, /\/\/|\/\*|\*\/|#/);
  assert.doesNotMatch(prepare.code, /Date|Math\.random|fetch|crypto/);
  assert.deepEqual(prepare.input, {
    review: { $expr: 'steps.refresh_review.output' },
    review_id: { $expr: 'trigger.properties.review_id' },
    store_id: { $expr: 'trigger.properties.store_id' },
    product_id: { $expr: 'trigger.properties.product_id' },
    customer_id: { $expr: 'trigger.properties.customer_id' },
    order_id: { $expr: 'trigger.properties.order_id' },
  });
  assert.deepEqual(flow.edges.filter(e => e.from === 'refresh_review').map(e => e.to), [prepare.id]);
  assert.deepEqual(flow.edges.filter(e => e.from === prepare.id).map(e => [e.port, e.to]), [['out', 'escalation_is_valid']]);
  assert.deepEqual(flow.edges.filter(e => e.from === 'escalation_is_valid').map(e => [e.port, e.to]), [
    ['proceed', 'refresh_order'], ['default', 'ticket_not_opened'],
  ]);
  const matchArgs = { review_id: 'review_789', store_id: 'store_123', product_id: 'product_321' };
  assert.deepEqual(flow.pinData.prepare_escalation, runCodeNode(prepare, { review, ...matchArgs }));
  const gate = flow.nodes.find(n => n.id === 'still_needs_recovery')!;
  assert.ok(isObject(gate.condition) && Array.isArray(gate.condition.children));
  assert.deepEqual(gate.condition.children[4], { op: 'exists', path: 'steps.refresh_review.output.alert_id', value: true });
  const mode = (value: string) => ({ port: value, condition: { op: 'eq', path: 'steps.prepare_escalation.output.mode', value } });
  assert.deepEqual(flow.nodes.find(n => n.id === 'route_escalation'), {
    id: 'route_escalation', type: 'switch', cases: [mode('create_ticket'), mode('recover_downstream')],
  });
  assert.doesNotMatch(JSON.stringify(flow.nodes.filter(n => ['branch', 'switch'].includes(n.type))), /open_ticket_id/);
  const ticketValidator = flow.nodes.find(n => n.id === 'validate_ticket_result')!;
  assert.equal(ticketValidator.type, 'code');
  assert.equal(ticketValidator.sideEffects, 'none');
  assert.ok(typeof ticketValidator.code === 'string');
  assert.doesNotMatch(ticketValidator.code, /\/\/|\/\*|\*\/|#/);
  assert.deepEqual(flow.pinData.validate_ticket_result, runCodeNode(ticketValidator, { result: flow.pinData.open_sla_ticket }));
  assert.deepEqual(flow.nodes.find(n => n.id === 'ticket_was_opened'), {
    id: 'ticket_was_opened', type: 'branch',
    condition: {
      op: 'and',
      children: [
        { op: 'eq', path: 'steps.validate_ticket_result.output.valid', value: true },
        { op: 'exists', path: 'steps.open_sla_ticket.output.ticket_id', value: true },
        { op: 'starts_with', path: 'steps.open_sla_ticket.output.ticket_id', value: '' },
        { op: 'neq', path: 'steps.open_sla_ticket.output.ticket_id', value: '' },
        {
          op: 'or',
          children: [
            { op: 'eq', path: 'steps.open_sla_ticket.output.created', value: true },
            { op: 'eq', path: 'steps.open_sla_ticket.output.created', value: false },
          ],
        },
      ],
    },
  });
  assert.deepEqual(flow.nodes.find(n => n.id === 'ticket_not_opened'), {
    id: 'ticket_not_opened', type: 'transform', output: { reason: 'ticket-not-opened' },
  });
  assert.deepEqual(flow.edges.filter(e => e.from === gate.id).map(e => [e.port, e.to]), [['true', 'route_escalation']]);
  assert.deepEqual(flow.edges.filter(e => e.from === 'route_escalation').map(e => [e.port, e.to]), [
    ['create_ticket', 'open_sla_ticket'], ['recover_downstream', 'log_account_risk'], ['default', 'ticket_not_opened'],
  ]);
  assert.deepEqual(flow.edges.filter(e => e.to === 'open_sla_ticket').map(e => [e.from, e.port]), [['route_escalation', 'create_ticket']]);
  assert.deepEqual(flow.edges.filter(e => e.from === 'open_sla_ticket').map(e => [e.port, e.to]), [['out', 'validate_ticket_result']]);
  assert.deepEqual(flow.edges.filter(e => e.from === 'validate_ticket_result').map(e => [e.port, e.to]), [['out', 'ticket_was_opened']]);
  assert.deepEqual(flow.edges.filter(e => e.from === 'ticket_was_opened').map(e => [e.port, e.to]), [
    ['true', 'log_account_risk'], ['false', 'ticket_not_opened'],
  ]);
  assert.deepEqual(flow.edges.filter(e => e.to === 'log_account_risk').map(e => [e.from, e.port]), [
    ['route_escalation', 'recover_downstream'], ['ticket_was_opened', 'true'],
  ]);
  assert.deepEqual(flow.edges.filter(e => e.to === 'tag_suppression').map(e => [e.from, e.port]), [['log_account_risk', 'out']]);
  assert.deepEqual(flow.edges.filter(e => e.from === 'ticket_not_opened'), []);
  const activityNode = flow.nodes.find(n => n.id === 'log_account_risk')!;
  assert.ok(isObject(activityNode.args));
  assert.deepEqual(activityNode.args.external_id, { $expr: 'steps.prepare_escalation.output.activityKey' });
  assert.deepEqual(activityNode.idempotencyKey, { $expr: 'steps.prepare_escalation.output.activityKey' });
  assert.deepEqual(flow.nodes.find(n => n.id === 'tag_suppression')!.idempotencyKey, { $expr: 'steps.prepare_escalation.output.suppressionKey' });
  const state = tools.reviews_get_review_state!.outputSchema;
  const keys = escalationKeys('review_789', 'alert_789');
  const decide = async (current: Record<string, unknown>, extraPin: Record<string, unknown> = {}) => {
    const computedExtra = Object.hasOwn(extraPin, 'open_sla_ticket')
      ? { ...extraPin, validate_ticket_result: runCodeNode(ticketValidator, { result: extraPin.open_sla_ticket }) }
      : extraPin;
    const { output, run } = await runWithComputedCode(flow, prepare.id, { refresh_review: current, ...computedExtra });
    assert.ok(isObject(output) && typeof output.mode === 'string');
    assert.ok(['create_ticket', 'recover_downstream', 'skip'].includes(output.mode), output.mode);
    for (const name of ['idempotencyKey', 'activityKey', 'suppressionKey']) assert.equal(output[name] !== '', output.mode !== 'skip', name);
    const writes = toolWrites(flow, run);
    return { output, run, writes, tools: run.steps.map(s => flow.nodes.find(n => n.id === s.nodeId)!).map(n => n.tool ?? n.id) };
  };
  const fresh = await decide(review);
  assert.deepEqual(fresh.output, { mode: 'create_ticket', existingTicketId: '', ...keys });
  assert.deepEqual(fresh.writes.map(s => s.nodeId), ['open_sla_ticket', 'log_account_risk', 'tag_suppression']);
  assert.deepEqual(fresh.tools.slice(-6), [
    'route_escalation', 'helpdesk_create_ticket_if_no_open', 'validate_ticket_result', 'ticket_was_opened', 'crm_log_activity', 'campaigns_add_suppression_tag',
  ]);
  const atomicExisting = await decide(review, {
    open_sla_ticket: { ticket_id: 'tkt_human_88', created: false, existing_open_ticket_id: 'tkt_human_88' },
  });
  const atomicActivity = atomicExisting.writes.find(s => s.nodeId === 'log_account_risk')?.output;
  assert.ok(isObject(atomicActivity) && isObject(atomicActivity.args));
  assert.equal(
    atomicActivity.args.body,
    'A low rating on order ord_789 linked Helpdesk ticket tkt_human_88. Account health was watch at the time.',
  );
  for (const malformedTicket of [
    {},
    { ticket_id: '', created: true, existing_open_ticket_id: null },
    { ticket_id: '   ', created: true, existing_open_ticket_id: null },
    { ticket_id: null, created: true, existing_open_ticket_id: null },
    { ticket_id: 123, created: true, existing_open_ticket_id: null },
    { ticket_id: 'ticket_9102' },
    { ticket_id: 'ticket_9102', created: 'true', existing_open_ticket_id: null },
    { ticket_id: 'ticket_9102', created: null, existing_open_ticket_id: null },
    { ticket_id: 'ticket_9102', created: false, existing_open_ticket_id: null },
    { ticket_id: 'ticket_9102', created: false, existing_open_ticket_id: 'other_ticket' },
    { ticket_id: 'ticket_9102', created: true },
    { ticket_id: 'ticket_9102', created: true, existing_open_ticket_id: undefined },
    { ticket_id: 'ticket_9102', created: true, existing_open_ticket_id: 'ticket_9102' },
  ]) {
    assert.deepEqual(runCodeNode(ticketValidator, { result: malformedTicket }), { valid: false, ticket_id: '' }, JSON.stringify(malformedTicket));
    const rejectedTicket = await decide(review, { open_sla_ticket: malformedTicket });
    assert.deepEqual(rejectedTicket.writes.map(s => s.nodeId), ['open_sla_ticket'], JSON.stringify(malformedTicket));
    assert.equal(rejectedTicket.tools.includes('crm_log_activity'), false, JSON.stringify(malformedTicket));
    assert.equal(rejectedTicket.tools.includes('campaigns_add_suppression_tag'), false, JSON.stringify(malformedTicket));
    assert.equal(rejectedTicket.tools.at(-1), 'ticket_not_opened', JSON.stringify(malformedTicket));
    assert.deepEqual(rejectedTicket.run.steps.at(-1)?.output, { reason: 'ticket-not-opened' }, JSON.stringify(malformedTicket));
  }
  for (const open_ticket_id of ['tkt_existing', 'ticket_9102', 'x'.repeat(128)]) {
    const current = { ...review, open_ticket_id };
    assert.ok(matchesJsonSchema(current, state), open_ticket_id);
    const recovered = await decide(current);
    assert.deepEqual(recovered.output, { mode: 'recover_downstream', existingTicketId: open_ticket_id, ...keys }, open_ticket_id);
    assert.equal(recovered.tools.includes('helpdesk_create_ticket_if_no_open'), false, open_ticket_id);
    assert.equal(recovered.run.steps.some(s => s.nodeId === 'open_sla_ticket'), false, open_ticket_id);
    assert.deepEqual(recovered.tools.slice(-3), ['route_escalation', 'crm_log_activity', 'campaigns_add_suppression_tag'], open_ticket_id);
    assert.deepEqual(recovered.writes.map(s => s.nodeId), ['log_account_risk', 'tag_suppression'], open_ticket_id);
    const [activity, suppression] = recovered.writes.map(s => s.output);
    assert.ok(isObject(activity) && isObject(activity.args) && isObject(suppression) && isObject(suppression.args));
    assert.ok(matchesJsonSchema(activity.args, tools.crm_log_activity!.inputSchema), open_ticket_id);
    assert.ok(matchesJsonSchema(suppression.args, tools.campaigns_add_suppression_tag!.inputSchema), open_ticket_id);
    assert.equal(
      activity.args.body,
      `A low rating on order ord_789 linked Helpdesk ticket ${open_ticket_id}. Account health was watch at the time.`,
    );
    assert.equal(activity.args.external_id, keys.activityKey);
    assert.deepEqual(suppression.args, { profile_id: 'customer:customer_789', tag: 'open-review-escalation', reason: 'negative_review' });
  }
  const { open_ticket_id: _ticket, ...unreported } = review;
  assert.equal(Object.hasOwn(unreported, 'open_ticket_id'), false);
  assert.equal(matchesJsonSchema(unreported, state), false);
  const omitted = await decide(unreported);
  assert.deepEqual(omitted.output, escalationSkipped);
  assert.equal(omitted.run.steps.some(s => s.nodeId === 'open_sla_ticket'), false);
  assert.equal(omitted.tools.at(-1), 'ticket_not_opened');
  assert.equal(omitted.writes.length, 0);
  for (const open_ticket_id of [undefined, false, 0, 7, {}, '', '   ', '\t\n']) {
    const unknown = await decide({ ...review, open_ticket_id });
    assert.deepEqual(unknown.output, escalationSkipped, JSON.stringify(open_ticket_id));
    assert.equal(unknown.tools.at(-1), 'ticket_not_opened', JSON.stringify(open_ticket_id));
    assert.equal(unknown.writes.length, 0, JSON.stringify(open_ticket_id));
  }
  assert.deepEqual(runCodeNode(prepare, { review: {}, ...matchArgs }), escalationSkipped);
  assert.deepEqual(runCodeNode(prepare, { review: { open_ticket_id: null }, ...matchArgs }), escalationSkipped);
  assert.deepEqual(runCodeNode(prepare, { review: { open_ticket_id: 'tkt_existing' }, ...matchArgs }), escalationSkipped);
  for (const invalid of [undefined, null, 'review', 7, []]) {
    assert.deepEqual(runCodeNode(prepare, { review: invalid, ...matchArgs }), escalationSkipped);
  }
  for (const open_ticket_id of [null, 'tkt_existing']) {
    for (const changed of [
      { alert_id: null }, { alert_id: '' }, { alert_id: '   ' }, { alert_status: 'resolved' }, { alert_status: 'dismissed' },
      { alert_status: '' }, { alert_status: null }, { status: 'hidden' }, { verified_purchase: false }, { rating: 3 }, { rating: '1' },
    ]) {
      assert.deepEqual(runCodeNode(prepare, { review: { ...review, open_ticket_id, ...changed }, ...matchArgs }), escalationSkipped, JSON.stringify(changed));
    }
    for (const key of ['review_id', 'store_id', 'product_id'] as const) {
      for (const bad of [undefined, null, '', '   ', 7]) {
        assert.deepEqual(runCodeNode(prepare, { review: { ...review, open_ticket_id }, ...matchArgs, [key]: bad }), escalationSkipped, `${key}:${String(bad)}`);
      }
    }
    const { review_id: _review, ...unnamed } = review;
    const { store_id: _store, ...unlocated } = review;
    const { product_id: _product, ...unlisted } = review;
    const { customer_id: _customer, ...unattributed } = review;
    const { order_id: _order, ...unlinkedOrder } = review;
    for (const other of [
      { ...review, review_id: 'review_790' }, { ...review, review_id: 'review_789 ' }, { ...review, review_id: 'REVIEW_789' },
      { ...review, review_id: null }, { ...review, review_id: 789 }, unnamed,
      { ...review, store_id: 'store_999' }, { ...review, store_id: 'store_123 ' }, { ...review, store_id: 'STORE_123' },
      { ...review, store_id: null }, { ...review, store_id: 123 }, unlocated,
      { ...review, product_id: 'product_999' }, { ...review, product_id: 'product_321 ' }, { ...review, product_id: 'PRODUCT_321' },
      { ...review, product_id: null }, { ...review, product_id: 321 }, unlisted,
      { ...review, customer_id: '' }, { ...review, customer_id: '   ' }, { ...review, customer_id: null }, unattributed,
      { ...review, order_id: '' }, { ...review, order_id: '   ' }, { ...review, order_id: null }, unlinkedOrder,
    ]) {
      const mismatched = await decide({ ...other, open_ticket_id });
      assert.deepEqual(mismatched.output, escalationSkipped, JSON.stringify([other.review_id, other.store_id, other.product_id, other.customer_id, other.order_id]));
      assert.equal(mismatched.tools.includes('commerce_get_order'), false);
      assert.equal(mismatched.tools.includes('crm_get_account_health'), false);
      assert.equal(mismatched.tools.at(-1), 'ticket_not_opened');
      assert.equal(mismatched.writes.length, 0);
    }
    assert.deepEqual(runCodeNode(prepare, { review: { ...review, open_ticket_id }, ...matchArgs, customer_id: 'other_customer' }), escalationSkipped);
    assert.deepEqual(runCodeNode(prepare, { review: { ...review, open_ticket_id }, ...matchArgs, order_id: 'other_order' }), escalationSkipped);
  }
  const unalerted = await decide({ ...review, alert_id: null, open_ticket_id: 'ticket_9102' });
  assert.equal(unalerted.tools.includes('commerce_get_order'), false);
  assert.equal(unalerted.tools.at(-1), 'ticket_not_opened');
  assert.equal(unalerted.writes.length, 0);
  for (const alert_status of ['resolved', 'dismissed']) {
    const resolvedAlert = await decide({ ...review, alert_status, alert_id: 'alert_789' });
    assert.deepEqual(resolvedAlert.output, escalationSkipped, alert_status);
    assert.equal(resolvedAlert.tools.includes('commerce_get_order'), false, alert_status);
    assert.equal(resolvedAlert.tools.includes('crm_get_account_health'), false, alert_status);
    assert.equal(resolvedAlert.tools.at(-1), 'ticket_not_opened', alert_status);
    assert.equal(resolvedAlert.writes.length, 0, alert_status);
  }
});

test('the ticket idempotency key is stable across republished events and cannot collide across review and alert pairs', async () => {
  const flow = crossEstateFlow('estate-negative-review-escalation');
  const ticket = flow.nodes.find(n => n.tool === 'helpdesk_create_ticket_if_no_open')!;
  const prepare = flow.nodes.find(n => n.id === 'prepare_escalation')!;
  assert.deepEqual(ticket.idempotencyKey, { $expr: 'steps.prepare_escalation.output.idempotencyKey' });
  assert.equal(ticket.sideEffects, 'idempotent');
  assert.ok(isObject(ticket.args));
  assert.deepEqual(ticket.args.subject_ref, { $expr: "concat('review:', steps.refresh_review.output.review_id)" });
  assert.doesNotMatch(JSON.stringify(prepare), /event_id/);
  const event = flow.pinData?.[flow.trigger.id];
  const review = flow.pinData?.refresh_review;
  assert.ok(isObject(event) && isObject(event.properties) && isObject(review));
  const published: Record<string, unknown> = event.properties;
  const keyFor = async (event_id: string, changed: Record<string, unknown> = {}, state: Record<string, unknown> = {}) => {
    const trigger = { ...event, event_id, properties: { ...published, ...changed } };
    assert.ok(evaluateFilter(flow.trigger.filter, trigger), event_id);
    const { output, run } = await runWithComputedCode(flow, prepare.id, { [flow.trigger.id]: trigger, refresh_review: { ...review, ...state } });
    assert.ok(isObject(output) && output.mode === 'create_ticket' && typeof output.idempotencyKey === 'string');
    assert.ok(run.steps.some(s => s.nodeId === ticket.id), event_id);
    const pair = escalationKeys(String(trigger.properties.review_id), String({ ...review, ...state }.alert_id));
    assert.deepEqual(output, { mode: 'create_ticket', existingTicketId: '', ...pair }, event_id);
    return output.idempotencyKey;
  };
  const first = await keyFor('evt_review_published_7719');
  assert.equal(first, `neg-review:${pairDigest('review_789', 'alert_789')}`);
  assert.match(first, /^neg-review:[0-9a-f]{64}$/);
  assert.equal(first.length, 75);
  assert.equal(await keyFor('evt_review_published_7720', { published_at: '2026-01-02T09:30:00Z' }), first);
  assert.equal(await keyFor('evt_review_published_7721', { rating: 2 }, { updated_at: '2026-01-02T09:30:04Z' }), first);
  assert.notEqual(await keyFor('evt_review_published_7722', {}, { alert_id: 'alert_790' }), first);
  assert.notEqual(await keyFor('evt_review_published_7723', { review_id: 'review_790' }, { review_id: 'review_790' }), first);
  for (const mismatch of [{ review_id: 'review_790' }, { store_id: 'store_999' }, { product_id: 'product_999' }]) {
    const renamed = { ...event, event_id: 'evt_review_published_7726', properties: { ...published, ...mismatch } };
    const rejected = await runWithComputedCode(flow, prepare.id, { [flow.trigger.id]: renamed });
    assert.deepEqual(rejected.output, escalationSkipped, JSON.stringify(mismatch));
    const reached = rejected.run.steps.map(s => flow.nodes.find(n => n.id === s.nodeId)!).map(n => n.tool ?? n.id);
    assert.equal(reached.includes('helpdesk_create_ticket_if_no_open'), false);
    assert.equal(reached.includes('campaigns_add_suppression_tag'), false);
    assert.equal(reached.at(-1), 'ticket_not_opened');
    assert.equal(toolWrites(flow, rejected.run).length, 0);
  }
  const left = await keyFor('evt_review_published_7724', { review_id: 'a:b' }, { review_id: 'a:b', alert_id: 'c' });
  const right = await keyFor('evt_review_published_7725', { review_id: 'a' }, { review_id: 'a', alert_id: 'b:c' });
  assert.equal(left, `neg-review:${pairDigest('a:b', 'c')}`);
  assert.equal(right, `neg-review:${pairDigest('a', 'b:c')}`);
  assert.notEqual(left, right);
  assert.equal(['a:b', 'c'].join(':'), ['a', 'b:c'].join(':'));
  const padded = await keyFor('evt_review_published_7727', {}, { alert_id: 'alert_1 \t' });
  assert.equal(padded, `neg-review:${pairDigest('review_789', 'alert_1 \t')}`);
  assert.match(padded, HEADER_SAFE_KEY);
  assert.doesNotMatch(padded, /[\s\u0000-\u001f\u007f]/);
  assert.notEqual(padded, await keyFor('evt_review_published_7728', {}, { alert_id: 'alert_1' }));
  const pairs = [
    ['a', 'b'], ['a:', 'b'], ['a', ':b'], ['1:a', 'b'], ['a', '1:b'], ['a:1', 'b'], ['a:1:b', 'c'], ['a', '1:b:c'], ['11', '1'], ['1', '11'],
    ['a', 'b '], ['a ', 'b'], ['a\tb', 'c'], ['a', 'b\r\nc'], ['a","b', 'c'], ['a', 'b","c'], ['r\u00e9sum\u00e9', '\u65e5\u672c'], ['\ud83d\ude00', '\u0000'],
    ['x'.repeat(128), 'y'.repeat(128)],
  ];
  const keys = pairs.map(([review_id, alert_id]) => {
    const output = runCodeNode(prepare, {
      review: { ...review, review_id, alert_id }, review_id, store_id: 'store_123', product_id: 'product_321',
    });
    assert.ok(isObject(output) && output.mode === 'create_ticket' && typeof output.idempotencyKey === 'string');
    assert.equal(output.idempotencyKey, `neg-review:${pairDigest(review_id!, alert_id!)}`);
    assert.match(output.idempotencyKey, HEADER_SAFE_KEY);
    assert.equal(output.idempotencyKey.length, 75);
    for (const name of ['activityKey', 'suppressionKey']) assert.match(String(output[name]), HEADER_SAFE_KEY, name);
    assert.equal(new Set([output.idempotencyKey, output.activityKey, output.suppressionKey]).size, 3);
    return output.idempotencyKey;
  });
  assert.equal(new Set(keys).size, pairs.length);
  const bound: Record<string, string> = { log_account_risk: 'activityKey', tag_suppression: 'suppressionKey' };
  const others = flow.nodes.filter(n => n.type === 'connect_tool' && n.id !== ticket.id);
  assert.deepEqual(others.map(n => n.id), Object.keys(bound));
  for (const node of others) {
    assert.deepEqual(node.idempotencyKey, { $expr: `steps.prepare_escalation.output.${bound[node.id]}` }, node.id);
    assert.doesNotMatch(JSON.stringify(node.idempotencyKey), /event_id/, node.id);
  }
});

test('high-intent handoff sends the trimmed customer, session and visitor to every read and write', async () => {
  const flow = crossEstateFlow('estate-convert-high-intent-crm-handoff');
  const event = flow.pinData?.[flow.trigger.id];
  const funnel = flow.pinData?.refresh_funnel;
  assert.ok(isObject(event) && isObject(event.properties) && isObject(funnel) && flow.pinData);
  const padded = {
    ...event, user_id: 'cust_42', properties: { ...event.properties, customer_id: ' cust_42 ', session_id: ' sess_1 ', visitor_id: ' vis_1 ' },
  };
  assert.ok(evaluateFilter(flow.trigger.filter, padded));
  const identity = resolvedIdentity(flow, padded);
  const trimmedDigest = pairDigest('cust_42', 'sess_1');
  assert.deepEqual(identity, {
    valid: true, customer_id: 'cust_42', session_id: 'sess_1', visitor_id: 'vis_1', abandoned_funnel_step: 'checkout', person_key: 'cust_42',
    deal_key: `conv-deal:${trimmedDigest}`,
    activity_key: `conv-activity:${trimmedDigest}`,
    enroll_key: `conv-enroll:${trimmedDigest}`,
  });
  flow.pinData[flow.trigger.id] = padded;
  flow.pinData.validate_identity = identity;
  flow.pinData.refresh_funnel = { ...funnel, session_id: 'sess_1', visitor_id: 'vis_1', customer_id: 'cust_42' };
  flow.pinData.refresh_marketing_profile = {
    ...(flow.pinData.refresh_marketing_profile as Record<string, unknown>),
    profile_id: 'prof_9012',
    linked_customer_id: 'cust_42',
  };
  const calls = await checkCallArguments(flow, { crm_upsert_deal: { id: 'deal_1', action: 'created' } });
  const sent = (nodeId: string) => {
    const call = calls.find(entry => entry.nodeId === nodeId);
    assert.ok(call && isObject(call.args), nodeId);
    return call.args;
  };
  assert.deepEqual(sent('refresh_funnel'), { visitor_id: 'vis_1', session_id: 'sess_1' });
  assert.equal(sent('refresh_account').account_ref, 'customer:cust_42');
  assert.equal(sent('upsert_deal').external_id, `conv-deal:${trimmedDigest}`);
  assert.equal(sent('log_intent_signal').external_id, `conv-activity:${trimmedDigest}`);
  assert.equal(sent('refresh_marketing_profile').profile_id, 'customer:cust_42');
  assert.equal(sent('enroll_followup').profile_id, 'prof_9012');
  const tool = (nodeId: string) => flow.nodes.find(n => n.id === nodeId)!.tool;
  assert.deepEqual(['refresh_account', 'upsert_deal', 'log_intent_signal', 'refresh_marketing_profile', 'enroll_followup'].map(tool), [
    'crm_get_account_health', 'crm_upsert_deal', 'crm_log_activity', 'campaigns_get_profile_state', 'campaigns_enroll_journey',
  ]);
  for (const { nodeId, args } of calls) assert.doesNotMatch(JSON.stringify(args), /^\s|\s"|"\s/, nodeId);
  const downstream = flow.nodes.filter(n => !['validate_identity', 'identity_is_valid'].includes(n.id));
  assert.doesNotMatch(JSON.stringify(downstream), /trigger\.properties\./);
});

test('a refreshed funnel for the same session but another visitor gets no deal and no journey', async () => {
  const flow = crossEstateFlow('estate-convert-high-intent-crm-handoff');
  const funnel = flow.pinData?.refresh_funnel;
  const identity = flow.pinData?.validate_identity;
  assert.ok(isObject(funnel) && isObject(identity));
  assert.deepEqual([funnel.session_id, funnel.visitor_id], [identity.session_id, identity.visitor_id]);
  const reached = async (changed: Record<string, unknown>) => {
    const current = { ...funnel, ...changed };
    assert.equal(current.session_id, identity.session_id);
    const run = await simulateFlowDryRun(flow, { pinData: { refresh_funnel: current } });
    assert.ok(run.ok, run.error);
    assert.equal(run.finalStatus, 'succeeded');
    assert.equal(run.executedExternalWrites, 0);
    return { run, ids: run.steps.map(s => s.nodeId) };
  };
  const same = await reached({});
  for (const id of ['upsert_deal', 'log_intent_signal', 'enroll_followup']) assert.ok(same.ids.includes(id), id);
  assert.ok(matchesJsonSchema({ ...funnel, visitor_id: 'visitor_556' }, tools.convert_get_visitor_funnel!.outputSchema));
  for (const visitor_id of ['visitor_556', 'visitor_555 ', 'VISITOR_555', '', null]) {
    const other = await reached({ visitor_id });
    assert.equal(other.ids.at(-1), 'still_high_intent', String(visitor_id));
    for (const id of ['upsert_deal', 'log_intent_signal', 'enroll_followup']) assert.equal(other.ids.includes(id), false, `${id}: ${visitor_id}`);
    assert.equal(toolWrites(flow, other.run).length, 0, String(visitor_id));
  }
});

test('repeated cancellation events for one contract and request reuse the same ticket, task and promotion-pause keys', async () => {
  const flow = crossEstateFlow('estate-vip-churn-rescue');
  const derive = flow.nodes.find(n => n.id === 'derive_rescue_keys')!;
  assert.equal(derive.type, 'code');
  assert.equal(derive.language, 'javascript');
  assert.equal(derive.sideEffects, 'none');
  assert.ok(typeof derive.code === 'string');
  assert.doesNotMatch(derive.code, /\/\/|\/\*|\*\/|#/);
  assert.doesNotMatch(derive.code, /Date|Math\.random|fetch|crypto/);
  assert.deepEqual(derive.input, {
    contract_id: { $expr: 'steps.refresh_subscription.output.contract_id' },
    cancellation_request_id: { $expr: 'steps.refresh_subscription.output.active_cancellation_request_id' },
  });
  assert.doesNotMatch(JSON.stringify(derive), /event_id/);
  assert.deepEqual(flow.edges.filter(e => e.to === derive.id).map(e => [e.from, e.port]), [['vip_still_cancelling', 'true']]);
  assert.deepEqual(flow.edges.filter(e => e.from === derive.id).map(e => [e.port, e.to]), [['out', 'open_rescue_ticket']]);
  const bound: Record<string, string> = {
    open_rescue_ticket: 'ticket_key', create_owner_task: 'task_key', pause_promotions: 'pause_key',
    tag_offer_applied: 'applied_key', note_offer_declined: 'declined_key', tag_offer_stale: 'stale_key',
  };
  const order = flow.nodes.map(n => n.id);
  for (const [nodeId, name] of Object.entries(bound)) {
    assert.deepEqual(flow.nodes.find(n => n.id === nodeId)!.idempotencyKey, { $expr: `steps.derive_rescue_keys.output.${name}` }, nodeId);
    assert.ok(order.indexOf(derive.id) < order.indexOf(nodeId), nodeId);
    assert.ok(reachableFrom(flow, derive.id).has(nodeId), nodeId);
  }
  assert.deepEqual(
    [flow.nodes.find(n => n.id === 'open_rescue_ticket')!.tool, flow.nodes.find(n => n.id === 'create_owner_task')!.tool, flow.nodes.find(n => n.id === 'pause_promotions')!.tool],
    ['helpdesk_create_ticket', 'crm_create_task', 'campaigns_pause_profile_promotions'],
  );
  for (const node of flow.nodes.filter(n => n.type === 'connect_tool')) {
    assert.doesNotMatch(JSON.stringify(node.idempotencyKey), /event_id/, node.id);
  }
  const event = flow.pinData?.[flow.trigger.id];
  const subscription = flow.pinData?.refresh_subscription;
  assert.ok(isObject(event) && isObject(event.properties) && isObject(subscription) && flow.pinData);
  const requested: Record<string, unknown> = event.properties;
  const keysFor = async (event_id: string, contract_id = 'contract_456', cancellation_request_id = 'cancel_req_456') => {
    const trigger = { ...event, event_id, properties: { ...requested, contract_id, cancellation_request_id } };
    const { output, run } = await runWithComputedCode(flow, derive.id, {
      [flow.trigger.id]: trigger,
      refresh_subscription: { ...subscription, contract_id, active_cancellation_request_id: cancellation_request_id },
    });
    assert.ok(isObject(output));
    assert.deepEqual(Object.keys(output), [
      'ticket_key', 'task_key', 'pause_key', 'applied_key', 'declined_key', 'stale_key',
    ]);
    for (const id of ['open_rescue_ticket', 'create_owner_task', 'pause_promotions']) assert.ok(run.steps.some(s => s.nodeId === id), id);
    const digest = pairDigest(contract_id, cancellation_request_id);
    assert.deepEqual(output, {
      ticket_key: `vip-rescue-ticket:${digest}`, task_key: `vip-rescue-task:${digest}`, pause_key: `vip-rescue-pause:${digest}`,
      applied_key: `vip-rescue-applied:${digest}`, declined_key: `vip-rescue-declined:${digest}`, stale_key: `vip-rescue-stale:${digest}`,
    });
    for (const value of Object.values(output)) assert.match(String(value), HEADER_SAFE_KEY);
    assert.equal(new Set(Object.values(output)).size, 6);
    return output as Record<string, unknown>;
  };
  const first = await keysFor('cancellation_requested:contract_456:cancel_req_456');
  assert.deepEqual(flow.pinData.derive_rescue_keys, first);
  const repeat = await keysFor('evt_cancellation_requested_5128');
  assert.deepEqual(repeat, first);
  for (const name of ['ticket_key', 'task_key', 'pause_key']) assert.equal(repeat[name], first[name], name);
  const laterRequest = await keysFor('evt_cancellation_requested_5129', 'contract_456', 'cancel_req_457');
  const otherContract = await keysFor('evt_cancellation_requested_5130', 'contract_457', 'cancel_req_456');
  for (const name of ['ticket_key', 'task_key', 'pause_key']) {
    assert.notEqual(laterRequest[name], first[name], name);
    assert.notEqual(otherContract[name], first[name], name);
    assert.notEqual(otherContract[name], laterRequest[name], name);
  }
  const left = await keysFor('evt_cancellation_requested_5131', 'a:b', 'c');
  const right = await keysFor('evt_cancellation_requested_5132', 'a', 'b:c');
  assert.notEqual(left.ticket_key, right.ticket_key);
  const unsafe = await keysFor('evt_cancellation_requested_5133', 'contract 456\t', 'cancel\r\nreq \u65e5\u672c');
  assert.doesNotMatch(Object.values(unsafe).join(''), /[\s\u0000-\u001f\u007f]/);
  for (const input of [
    { contract_id: '', cancellation_request_id: 'cancel_req_456' }, { contract_id: 'contract_456', cancellation_request_id: '' },
    { contract_id: 'contract_456', cancellation_request_id: null }, { contract_id: 7, cancellation_request_id: 'cancel_req_456' }, {},
  ]) {
    assert.throws(() => runCodeNode(derive, input), /contract_id and cancellation_request_id must be non-empty strings/, JSON.stringify(input));
  }
  const approval = flow.nodes.find(n => n.type === 'approval')!;
  const offer = flow.nodes.find(n => n.tool === 'subscriptions_apply_retention_offer_if_unchanged')!;
  assert.equal(approval.idempotencyKey, undefined);
  assert.deepEqual(offer.idempotencyKey, { $expr: 'steps.approve_retention.output.warrant.actionId' });
});

test('VIP churn rescue uses a standard approval node wired directly into atomic CAS apply and clean rejection handling', async () => {
  const flow = crossEstateFlow('estate-vip-churn-rescue');
  assert.deepEqual(validateFlowDefinition(flow), { ok: true, findings: [] });
  const clean = { valid: true, errors: [], warnings: [] };
  assert.deepEqual(await validateFlow(flow), clean);
  assert.deepEqual(await validateFlowWithSchemas(flow, schemas), clean);
  assert.deepEqual(flow.trigger.idempotencyKey, { $expr: 'trigger.event_id' });
  const pinnedEvent = flow.pinData?.[flow.trigger.id];
  assert.ok(isObject(pinnedEvent) && isObject(pinnedEvent.properties));
  assert.equal(
    pinnedEvent.event_id,
    `cancellation_requested:${String(pinnedEvent.properties.contract_id)}:${String(pinnedEvent.properties.cancellation_request_id)}`,
  );
  const approval = flow.nodes.find(n => n.id === 'approve_retention')!;
  assert.deepEqual(flow.nodes.filter(n => n.type === 'dedupe'), []);
  assert.deepEqual(flow.edges.filter(e => e.from === 'offer_has_value').map(e => [e.port, e.to]), [
    ['true', approval.id],
  ]);
  assert.deepEqual(flow.edges.filter(e => e.to === approval.id).map(e => [e.from, e.port]), [
    ['offer_has_value', 'true'],
  ]);
  const declinedNoteNode = flow.nodes.find(n => n.id === 'note_offer_declined')!;
  assert.ok(isObject(declinedNoteNode.args) && typeof declinedNoteNode.args.note === 'string');
  assert.match(declinedNoteNode.args.note, /approval did not pass/i);
  assert.match(declinedNoteNode.args.note, /recheck confirmed no retention offer was applied for this cancellation request/i);
  const rescueTicketValidator = flow.nodes.find(n => n.id === 'validate_rescue_ticket')!;
  assert.equal(rescueTicketValidator.type, 'code');
  assert.equal(rescueTicketValidator.sideEffects, 'none');
  assert.deepEqual(flow.pinData?.validate_rescue_ticket, runCodeNode(rescueTicketValidator, { result: flow.pinData?.open_rescue_ticket }));
  assert.deepEqual(flow.edges.filter(e => e.from === 'open_rescue_ticket').map(e => [e.port, e.to]), [
    ['out', 'validate_rescue_ticket'],
  ]);
  assert.deepEqual(flow.edges.filter(e => e.from === 'validate_rescue_ticket').map(e => [e.port, e.to]), [
    ['out', 'rescue_ticket_opened'],
  ]);
  assert.deepEqual(flow.edges.filter(e => e.from === 'rescue_ticket_opened').map(e => [e.port, e.to]), [
    ['true', 'create_owner_task'],
    ['false', 'rescue_ticket_missing'],
  ]);
  for (const badTicket of [
    {},
    { ticket_id: '', status: 'open' },
    { ticket_id: '   ', status: 'open' },
    { ticket_id: null, status: 'open' },
    { ticket_id: 123, status: 'open' },
  ]) {
    const validatedTicket = runCodeNode(rescueTicketValidator, { result: badTicket });
    assert.deepEqual(validatedTicket, { valid: false, ticket_id: '' }, JSON.stringify(badTicket));
    const missingTicketRun = await simulateFlowDryRun(flow, {
      strictKernelExpr: true,
      pinData: { open_rescue_ticket: badTicket, validate_rescue_ticket: validatedTicket },
    });
    assert.ok(missingTicketRun.ok, missingTicketRun.error);
    assert.equal(missingTicketRun.steps.some(s => s.nodeId === 'create_owner_task'), false, JSON.stringify(badTicket));
    assert.equal(missingTicketRun.steps.some(s => s.nodeId === 'pause_promotions'), false, JSON.stringify(badTicket));
    assert.equal(missingTicketRun.steps.some(s => s.nodeId === 'approve_retention'), false, JSON.stringify(badTicket));
    assert.equal(missingTicketRun.steps.at(-1)?.nodeId, 'rescue_ticket_missing', JSON.stringify(badTicket));
    assert.deepEqual(missingTicketRun.steps.at(-1)?.output, { reason: 'rescue-ticket-missing' }, JSON.stringify(badTicket));
  }
  for (const removed of [
    'derive_approval_key', 'offer_already_executed', 'duplicate_rescue_request',
    'claim_rescue_request', 'rescue_request_is_new', 'claim_approved_offer', 'approved_offer_is_new',
    'claim_cancellation_request', 'is_first_rescue_for_request', 'duplicate_cancellation_request',
    'recheck_subscription', 'compare_terms', 'still_eligible_after_approval',
  ]) {
    assert.equal(flow.nodes.some(n => n.id === removed), false, removed);
    assert.equal(Object.hasOwn(flow.pinData ?? {}, removed), false, removed);
    assert.equal(Object.hasOwn(flow.ui?.positions ?? {}, removed), false, removed);
  }
  assert.equal(approval.type, 'approval');
  assert.equal(approval.idempotencyKey, undefined);
  assert.ok(isObject(approval.input));
  assert.deepEqual(approval.input.customer_id, { $expr: 'steps.refresh_subscription.output.customer_id' });
  assert.deepEqual(approval.input.expected_next_billing_at, { $expr: 'coalesce(steps.refresh_subscription.output.next_billing_at, null)' });
  assert.deepEqual(approval.input.next_billing_at, { $expr: "coalesce(steps.refresh_subscription.output.next_billing_at, 'unscheduled')" });
  assert.deepEqual(flow.edges.filter(e => e.from === approval.id).map(e => [e.port, e.to]), [
    ['approved', 'apply_retention_offer'],
    ['rejected', 'recheck_before_declined'],
    ['expired', 'recheck_before_declined'],
  ]);
  const recheckBeforeDeclined = flow.nodes.find(n => n.id === 'recheck_before_declined')!;
  const declineCheck = flow.nodes.find(n => n.id === 'offer_already_applied_before_decline')!;
  assert.equal(recheckBeforeDeclined.type, 'refresh_entity');
  assert.equal(recheckBeforeDeclined.tool, 'subscriptions_get_contract_health');
  assert.equal(recheckBeforeDeclined.schemaHash, tools.subscriptions_get_contract_health!.schemaHash);
  assert.equal(declineCheck.type, 'code');
  assert.equal(declineCheck.sideEffects, 'none');
  for (const node of flow.nodes.filter(n => n.type === 'code')) {
    assert.ok(typeof node.code === 'string');
    assert.doesNotMatch(node.code, /\/\/|\/\*|\*\/|#/, node.id);
  }
  const event = flow.pinData?.[flow.trigger.id] as Record<string, unknown>;
  const subscription = flow.pinData?.refresh_subscription as Record<string, unknown>;
  const proposalFor = async (subOverrides: Record<string, unknown>, triggerCustomer?: string) => {
    const nextSub = { ...subscription, ...subOverrides };
    if (subOverrides.next_billing_at === undefined && Object.hasOwn(subOverrides, 'next_billing_at')) {
      delete nextSub.next_billing_at;
    }
    const nextEvent = triggerCustomer
      ? { ...event, properties: { ...(event.properties as Record<string, unknown>), customer_id: triggerCustomer } }
      : event;
    const proposals: unknown[] = [];
    const run = await simulateFlowDryRun(flow, {
      pinData: { [flow.trigger.id]: nextEvent, refresh_subscription: nextSub },
      onApprovalDryRun: (_node, args) => {
        proposals.push(args);
        return { decision: 'approved', actionId: 'action_1', warrant: { actionId: 'action_1', warrantId: 'warrant_1' } };
      },
    });
    assert.ok(run.ok, run.error);
    assert.equal(run.executedExternalWrites, 0);
    assert.equal(proposals.length, 1);
    assert.ok(isObject(proposals[0]));
    return { proposal: proposals[0], ids: run.steps.map(s => s.nodeId) };
  };
  const baseline = await proposalFor({});
  assert.equal(baseline.proposal.customer_id, 'customer_456');
  assert.equal(baseline.proposal.expected_customer_id, 'customer_456');
  assert.equal(baseline.proposal.next_billing_at, '2026-01-15T00:00:00Z');
  assert.equal(baseline.proposal.expected_next_billing_at, '2026-01-15T00:00:00Z');
  assert.equal(baseline.proposal.expected_contract_revision, 'rev_0007');
  assert.equal(baseline.proposal.expected_cancellation_request_id, 'cancel_req_456');
  assert.deepEqual(baseline.ids.slice(baseline.ids.indexOf(approval.id)), [
    'approve_retention', 'apply_retention_offer', 'verify_applied_outcome', 'route_applied_outcome', 'tag_offer_applied',
  ]);
  const otherCustomer = await proposalFor({ customer_id: 'customer_999' }, 'customer_999');
  assert.equal(otherCustomer.proposal.customer_id, 'customer_999');
  assert.equal(otherCustomer.proposal.expected_customer_id, 'customer_999');
  const unscheduled = await proposalFor({ next_billing_at: undefined });
  assert.equal(unscheduled.proposal.next_billing_at, 'unscheduled');
  assert.equal(unscheduled.proposal.expected_next_billing_at, null);
  for (const decision of ['rejected', 'expired']) {
    const declined = await simulateFlowDryRun(flow, { pinData: { [approval.id]: { decision } }, strictKernelExpr: true });
    assert.ok(declined.ok, declined.error);
    const ids = declined.steps.map(s => s.nodeId);
    assert.deepEqual(ids.slice(ids.indexOf(approval.id)), [
      'approve_retention', 'recheck_before_declined', 'offer_already_applied_before_decline', 'route_decline_outcome', 'note_offer_declined',
    ], decision);
    assert.equal(ids.includes('apply_retention_offer'), false, decision);
    const appliedContract = { ...subscription, retention_offer_applied_for_request_id: 'cancel_req_456' };
    const alreadyCheck = runCodeNode(declineCheck, {
      contract: appliedContract,
      expected_contract_id: 'contract_456',
      expected_customer_id: 'customer_456',
      expected_cancellation_request_id: 'cancel_req_456',
    });
    assert.deepEqual(alreadyCheck, { outcome: 'already_applied', already_applied: true, confirmed_not_applied: false }, decision);
    const suppressedDecline = await simulateFlowDryRun(flow, {
      strictKernelExpr: true,
      pinData: {
        [approval.id]: { decision },
        recheck_before_declined: appliedContract,
        offer_already_applied_before_decline: alreadyCheck,
      },
    });
    assert.ok(suppressedDecline.ok, suppressedDecline.error);
    assert.equal(suppressedDecline.steps.some(s => s.nodeId === 'note_offer_declined'), false, decision);
    assert.equal(suppressedDecline.steps.at(-1)?.nodeId, 'offer_already_applied_for_request', decision);
    assert.deepEqual(suppressedDecline.steps.at(-1)?.output, { reason: 'offer-already-applied-for-request' }, decision);
    const { retention_offer_applied_for_request_id: _omitted, ...omittedPrior } = subscription;
    for (const ambiguous of [
      omittedPrior,
      { ...subscription, status: 'paused', retention_offer_applied_for_request_id: null },
      { ...subscription, status: 'cancelled', retention_offer_applied_for_request_id: null },
      { ...subscription, cancellation_requested: false, retention_offer_applied_for_request_id: null },
      { ...subscription, active_cancellation_request_id: 'cancel_req_457', retention_offer_applied_for_request_id: null },
      { ...subscription, active_cancellation_request_id: null, retention_offer_applied_for_request_id: null },
      { ...subscription, retention_offer_applied_for_request_id: 'cancel_req_100' },
      { ...subscription, customer_id: 'customer_999', retention_offer_applied_for_request_id: null },
      { ...subscription, customer_id: 'customer_999', retention_offer_applied_for_request_id: 'cancel_req_456' },
      { ...subscription, contract_id: 'contract_999', retention_offer_applied_for_request_id: null },
    ]) {
      const indeterminateCheck = runCodeNode(declineCheck, {
        contract: ambiguous,
        expected_contract_id: 'contract_456',
        expected_customer_id: 'customer_456',
        expected_cancellation_request_id: 'cancel_req_456',
      });
      assert.deepEqual(indeterminateCheck, { outcome: 'indeterminate', already_applied: false, confirmed_not_applied: false }, `${decision}: ${JSON.stringify(ambiguous)}`);
      const indeterminateDecline = await simulateFlowDryRun(flow, {
        strictKernelExpr: true,
        pinData: {
          [approval.id]: { decision },
          recheck_before_declined: ambiguous,
          offer_already_applied_before_decline: indeterminateCheck,
        },
      });
      assert.ok(indeterminateDecline.ok, indeterminateDecline.error);
      assert.equal(indeterminateDecline.steps.some(s => s.nodeId === 'note_offer_declined'), false, decision);
      assert.equal(indeterminateDecline.steps.at(-1)?.nodeId, 'offer_outcome_indeterminate', decision);
      assert.deepEqual(indeterminateDecline.steps.at(-1)?.output, { reason: 'retention-offer-outcome-indeterminate' }, decision);
    }
  }
  const worthless = await simulateFlowDryRun(flow, { pinData: { compute_discount: { discount_percent: 0, discount_cents: 0 } } });
  assert.ok(worthless.ok, worthless.error);
  assert.equal(worthless.steps.at(-1)?.nodeId, 'offer_has_value');
  assert.equal(worthless.steps.some(s => s.nodeId === approval.id), false);
});

test('an applied offer that omits conflict_reason or contract_revision, names another target or conflicts never tags the ticket as discounted', async () => {
  const flow = crossEstateFlow('estate-vip-churn-rescue');
  const verify = flow.nodes.find(n => n.id === 'verify_applied_outcome')!;
  assert.equal(verify.type, 'code');
  assert.equal(verify.language, 'javascript');
  assert.equal(verify.sideEffects, 'none');
  assert.ok(typeof verify.code === 'string');
  assert.doesNotMatch(verify.code, /\/\/|\/\*|\*\/|#/);
  assert.deepEqual(verify.input, {
    result: { $expr: 'steps.apply_retention_offer.output' },
    expected_contract_id: { $expr: 'steps.refresh_subscription.output.contract_id' },
    expected_cancellation_request_id: { $expr: 'steps.refresh_subscription.output.active_cancellation_request_id' },
  });
  const order = flow.nodes.map(n => n.id);
  assert.ok(order.indexOf('apply_retention_offer') < order.indexOf('verify_applied_outcome'));
  assert.ok(order.indexOf('verify_applied_outcome') < order.indexOf('route_applied_outcome'));
  const subscription = flow.pinData?.refresh_subscription;
  const pinned = flow.pinData?.apply_retention_offer;
  assert.ok(isObject(subscription) && isObject(pinned));
  assert.equal(pinned.contract_id, subscription.contract_id);
  assert.equal(pinned.cancellation_request_id, subscription.active_cancellation_request_id);
  assert.deepEqual(flow.pinData?.verify_applied_outcome, runCodeNode(verify, {
    result: pinned, expected_contract_id: subscription.contract_id, expected_cancellation_request_id: subscription.active_cancellation_request_id,
  }));
  const result = tools.subscriptions_apply_retention_offer_if_unchanged!.outputSchema;
  const tail = ['apply_retention_offer', 'verify_applied_outcome', 'route_applied_outcome'];
  const after = async (applied: unknown) => {
    const verified = runCodeNode(verify, {
      result: applied,
      expected_contract_id: 'contract_456',
      expected_cancellation_request_id: 'cancel_req_456',
    });
    const run = await simulateFlowDryRun(flow, {
      pinData: { apply_retention_offer: applied, verify_applied_outcome: verified },
      strictKernelExpr: true,
    });
    assert.ok(run.ok, run.error);
    assert.equal(run.finalStatus, 'succeeded');
    assert.equal(run.executedExternalWrites, 0);
    return { verified, ids: run.steps.map(s => s.nodeId), lastOutput: run.steps.at(-1)?.output };
  };
  assert.deepEqual((await after(offerApplied)).ids.slice(-4), [...tail, 'tag_offer_applied']);
  const alreadyElsewhere = {
    applied: false,
    contract_id: 'contract_456',
    cancellation_request_id: 'cancel_req_456',
    contract_revision: 'rev_0008',
    conflict_reason: 'offer_already_applied_for_request',
  };
  assert.deepEqual((await after(alreadyElsewhere)).ids.slice(-4), [...tail, 'offer_already_applied_for_request']);
  for (const conflict_reason of ['revision_mismatch', 'terms_changed', 'cancellation_inactive']) {
    const confirmed = {
      applied: false, contract_id: 'contract_456', cancellation_request_id: 'cancel_req_456', contract_revision: 'rev_0008', conflict_reason,
    };
    assert.deepEqual((await after(confirmed)).ids.slice(-4), [...tail, 'tag_offer_stale'], conflict_reason);
  }
  const other = {
    applied: true, contract_id: 'other_contract', cancellation_request_id: 'cancel_req_456', contract_revision: 'rev_0008', conflict_reason: null,
  };
  assert.ok(matchesJsonSchema(other, result));
  const { contract_id: _contract, ...unnamed } = offerApplied;
  const { cancellation_request_id: _req, ...unrequested } = offerApplied;
  const { conflict_reason: _conflict, ...missingConflict } = offerApplied;
  const { contract_revision: _revision, ...missingRevision } = offerApplied;
  const { contract_revision: _alreadyRev, ...alreadyMissingRevision } = alreadyElsewhere;
  for (const applied of [
    other,
    { ...offerApplied, contract_id: 'contract_456 ' },
    { ...offerApplied, contract_id: 'CONTRACT_456' },
    { ...offerApplied, contract_id: '' },
    { ...offerApplied, contract_id: null },
    unnamed,
    { ...offerApplied, cancellation_request_id: 'cancel_req_457' },
    { ...offerApplied, cancellation_request_id: 'cancel_req_456 ' },
    { ...offerApplied, cancellation_request_id: '' },
    { ...offerApplied, cancellation_request_id: null },
    unrequested,
    missingConflict,
    missingRevision,
    { ...offerApplied, contract_revision: '' },
    { ...offerApplied, contract_revision: '   ' },
    { ...offerApplied, contract_revision: null },
    { ...offerApplied, contract_revision: 8 },
    { ...offerApplied, conflict_reason: 'revision_mismatch' },
    { ...offerApplied, conflict_reason: 'offer_already_applied_for_request' },
    { ...offerApplied, conflict_reason: 'terms_changed' },
    { ...offerApplied, conflict_reason: 'cancellation_inactive' },
    { ...offerApplied, conflict_reason: '' },
    { ...offerApplied, applied: false },
    { ...other, applied: false },
    { ...offerApplied, applied: 'true' },
    { ...alreadyElsewhere, contract_id: 'other_contract' },
    { ...alreadyElsewhere, cancellation_request_id: 'cancel_req_457' },
    alreadyMissingRevision,
    {},
    null,
  ]) {
    const outcome = await after(applied);
    assert.equal(outcome.ids.includes('tag_offer_applied'), false, JSON.stringify(applied));
    assert.equal(outcome.ids.includes('tag_offer_stale'), false, JSON.stringify(applied));
    assert.equal(outcome.ids.includes('offer_already_applied_for_request'), false, JSON.stringify(applied));
    assert.deepEqual(outcome.ids.slice(-4), [...tail, 'offer_outcome_indeterminate'], JSON.stringify(applied));
    assert.deepEqual(outcome.lastOutput, { reason: 'retention-offer-outcome-indeterminate' }, JSON.stringify(applied));
  }
});

test('a refreshed contract or customer other than the one the cancellation event names gets no write and no approval', async () => {
  const flow = crossEstateFlow('estate-vip-churn-rescue');
  const subscription = flow.pinData?.refresh_subscription;
  assert.ok(isObject(subscription));
  const health = tools.subscriptions_get_contract_health!.outputSchema;
  const outcome = async (pinData: Record<string, unknown>) => {
    for (const state of Object.values(pinData)) assert.ok(matchesJsonSchema(state, health), JSON.stringify(state));
    const approvals: unknown[] = [];
    const run = await simulateFlowDryRun(flow, {
      pinData,
      onApprovalDryRun: (_node, args) => {
        approvals.push(args);
        return { decision: 'approved', actionId: 'action_1', warrant: { actionId: 'action_1', warrantId: 'warrant_1' } };
      },
    });
    assert.ok(run.ok, run.error);
    assert.equal(run.finalStatus, 'succeeded');
    assert.equal(run.executedExternalWrites, 0);
    return { run, approvals, ids: run.steps.map(s => s.nodeId) };
  };
  const matching = await outcome({});
  assert.equal(matching.approvals.length, 1);
  assert.ok(matching.ids.includes('apply_retention_offer'));
  for (const changed of [
    { contract_id: 'contract_457' }, { customer_id: 'customer_457' }, { contract_id: 'contract_457', customer_id: 'customer_457' },
    { contract_id: 'contract_456 ' }, { customer_id: 'CUSTOMER_456' },
  ]) {
    const other = await outcome({ refresh_subscription: { ...subscription, ...changed } });
    assert.equal(other.ids.at(-1), 'vip_still_cancelling', JSON.stringify(changed));
    assert.equal(other.approvals.length, 0, JSON.stringify(changed));
    assert.equal(toolWrites(flow, other.run).length, 0, JSON.stringify(changed));
    assert.equal(other.ids.includes('approve_retention'), false, JSON.stringify(changed));
  }
});

test('two abandonment events for one customer and session share one deal, activity and enrollment key set while different customers stay distinct', async () => {
  const flow = crossEstateFlow('estate-convert-high-intent-crm-handoff');
  const guard = flow.nodes.find(n => n.id === 'validate_identity')!;
  const deal = flow.nodes.find(n => n.id === 'upsert_deal')!;
  const activity = flow.nodes.find(n => n.id === 'log_intent_signal')!;
  const journey = flow.nodes.find(n => n.id === 'enroll_followup')!;
  assert.ok(typeof guard.code === 'string');
  assert.doesNotMatch(guard.code, /\/\/|\/\*|\*\/|#/);
  assert.doesNotMatch(guard.code, /Date|Math\.random|fetch|crypto|event_id/);
  assert.deepEqual(deal.idempotencyKey, { $expr: 'steps.validate_identity.output.deal_key' });
  assert.deepEqual(activity.idempotencyKey, { $expr: 'steps.validate_identity.output.activity_key' });
  assert.deepEqual(journey.idempotencyKey, { $expr: 'steps.validate_identity.output.enroll_key' });
  assert.doesNotMatch(JSON.stringify([deal, activity, journey]), /event_id/);
  const event = flow.pinData?.[flow.trigger.id];
  assert.ok(isObject(event) && isObject(event.properties) && flow.pinData);
  const properties: Record<string, unknown> = event.properties;
  const handoffKeys = async (event_id: string, customer_id = 'customer_555', session_id = 'session_8841') => {
    const trigger = { ...event, event_id, user_id: customer_id, properties: { ...properties, customer_id, session_id } };
    const identity = resolvedIdentity(flow, trigger);
    assert.ok(isObject(identity) && identity.valid === true);
    const funnel = { ...(flow.pinData!.refresh_funnel as Record<string, unknown>), session_id, customer_id };
    const profile = { ...(flow.pinData!.refresh_marketing_profile as Record<string, unknown>), linked_customer_id: customer_id };
    const run = await simulateFlowDryRun(flow, {
      pinData: { [flow.trigger.id]: trigger, validate_identity: identity, refresh_funnel: funnel, refresh_marketing_profile: profile },
    });
    assert.ok(run.ok, run.error);
    for (const id of [deal.id, activity.id, journey.id]) {
      const step = run.steps.find(s => s.nodeId === id);
      assert.ok(step && isObject(step.output), `${event_id}: ${id}`);
      assert.equal(JSON.stringify(step.output).includes(event_id), false, `${event_id}: ${id}`);
    }
    const digest = pairDigest(customer_id, session_id);
    assert.equal(identity.deal_key, `conv-deal:${digest}`);
    assert.equal(identity.activity_key, `conv-activity:${digest}`);
    assert.equal(identity.enroll_key, `conv-enroll:${digest}`);
    for (const key of [identity.deal_key, identity.activity_key, identity.enroll_key]) {
      assert.match(String(key), HEADER_SAFE_KEY);
    }
    return { deal_key: String(identity.deal_key), activity_key: String(identity.activity_key), enroll_key: String(identity.enroll_key) };
  };
  const first = await handoffKeys('evt_high_intent_abandoned_3306');
  const pinned = flow.pinData.validate_identity as Record<string, unknown>;
  assert.deepEqual(first, { deal_key: pinned.deal_key, activity_key: pinned.activity_key, enroll_key: pinned.enroll_key });
  assert.deepEqual(await handoffKeys('evt_high_intent_abandoned_3307'), first);
  const nextSession = await handoffKeys('evt_high_intent_abandoned_3308', 'customer_555', 'session_8842');
  const otherCustomer = await handoffKeys('evt_high_intent_abandoned_3309', 'customer_556', 'session_8841');
  for (const field of ['deal_key', 'activity_key', 'enroll_key'] as const) {
    assert.notEqual(nextSession[field], first[field], field);
    assert.notEqual(otherCustomer[field], first[field], field);
  }
  const left = await handoffKeys('evt_high_intent_abandoned_3310', 'a:b', 'c');
  const right = await handoffKeys('evt_high_intent_abandoned_3311', 'a', 'b:c');
  for (const field of ['deal_key', 'activity_key', 'enroll_key'] as const) {
    assert.notEqual(left[field], right[field], field);
  }
  const unicode = await handoffKeys('evt_high_intent_abandoned_3312', 'cust 42', 'sess\u65e5\u672c 1');
  assert.doesNotMatch(Object.values(unicode).join(''), /[\s\u0000-\u001f\u007f]/);
});

test('a refreshed order other than the one the review names opens no ticket and suppresses no profile', async () => {
  const flow = crossEstateFlow('estate-negative-review-escalation');
  assert.deepEqual(flow.nodes.find(n => n.id === 'compare_order'), {
    id: 'compare_order', type: 'compare_datasets',
    a: [{ order_id: { $expr: "coalesce(steps.refresh_review.output.order_id, '')" } }],
    b: [{ order_id: { $expr: "coalesce(steps.refresh_order.output.order_id, '')" } }],
    keyField: 'order_id',
  });
  const gate = flow.nodes.find(n => n.id === 'still_needs_recovery')!;
  assert.ok(isObject(gate.condition) && Array.isArray(gate.condition.children));
  assert.deepEqual(gate.condition.children.at(-2), {
    op: 'any', path: 'steps.compare_order.output.same', where: { op: 'neq', path: 'order_id', value: '' },
  });
  const order = flow.nodes.map(n => n.id);
  assert.ok(order.indexOf('refresh_order') < order.indexOf('compare_order') && order.indexOf('compare_order') < order.indexOf(gate.id));
  const paid = flow.pinData?.refresh_order;
  const review = flow.pinData?.refresh_review;
  assert.ok(isObject(paid) && isObject(review));
  assert.equal(paid.order_id, review.order_id);
  assert.equal(paid.financial_status, 'paid');
  const reached = async (pinData: Record<string, unknown>) => {
    const run = await simulateFlowDryRun(flow, { pinData });
    assert.ok(run.ok, run.error);
    assert.equal(run.finalStatus, 'succeeded');
    assert.equal(run.executedExternalWrites, 0);
    return { run, tools: toolWrites(flow, run).map(s => flow.nodes.find(n => n.id === s.nodeId)!.tool) };
  };
  assert.deepEqual((await reached({})).tools, ['helpdesk_create_ticket_if_no_open', 'crm_log_activity', 'campaigns_add_suppression_tag']);
  assert.ok(matchesJsonSchema({ ...paid, order_id: 'ord_790' }, tools.commerce_get_order!.outputSchema));
  for (const order_id of ['ord_790', 'ord_789 ', 'ORD_789', '', null]) {
    const other = await reached({ refresh_order: { ...paid, order_id } });
    assert.equal(other.run.steps.at(-1)?.nodeId, gate.id, String(order_id));
    assert.deepEqual(other.tools, [], String(order_id));
  }
  const unlinked = await reached({ refresh_review: { ...review, order_id: null }, refresh_order: { ...paid, order_id: null } });
  assert.deepEqual(unlinked.tools, []);
});

test('a refreshed experiment other than the one the funnel names gets no deal, no activity and no journey', async () => {
  const flow = crossEstateFlow('estate-convert-high-intent-crm-handoff');
  assert.deepEqual(flow.nodes.find(n => n.id === 'compare_experiment'), {
    id: 'compare_experiment', type: 'compare_datasets',
    a: [{ experiment_id: { $expr: "coalesce(steps.refresh_funnel.output.experiment_id, '')" } }],
    b: [{ experiment_id: { $expr: "coalesce(steps.refresh_experiment.output.experiment_id, '')" } }],
    keyField: 'experiment_id',
  });
  const gate = flow.nodes.find(n => n.id === 'still_high_intent')!;
  assert.ok(isObject(gate.condition) && Array.isArray(gate.condition.children));
  assert.deepEqual(gate.condition.children[1], {
    op: 'any', path: 'steps.compare_experiment.output.same', where: { op: 'neq', path: 'experiment_id', value: '' },
  });
  const order = flow.nodes.map(n => n.id);
  assert.ok(order.indexOf('refresh_experiment') < order.indexOf('compare_experiment') && order.indexOf('compare_experiment') < order.indexOf(gate.id));
  const experiment = flow.pinData?.refresh_experiment;
  const funnel = flow.pinData?.refresh_funnel;
  assert.ok(isObject(experiment) && isObject(funnel));
  assert.equal(experiment.experiment_id, funnel.experiment_id);
  const writes = ['upsert_deal', 'log_intent_signal', 'enroll_followup'];
  const reached = async (pinData: Record<string, unknown>) => {
    const run = await simulateFlowDryRun(flow, { pinData });
    assert.ok(run.ok, run.error);
    assert.equal(run.finalStatus, 'succeeded');
    assert.equal(run.executedExternalWrites, 0);
    return { run, ids: run.steps.map(s => s.nodeId) };
  };
  const same = await reached({});
  for (const id of writes) assert.ok(same.ids.includes(id), id);
  assert.ok(matchesJsonSchema({ ...experiment, experiment_id: 'experiment_124' }, tools.convert_get_experiment_state!.outputSchema));
  for (const experiment_id of ['experiment_124', 'experiment_123 ', 'EXPERIMENT_123', '', null]) {
    const other = await reached({ refresh_experiment: { ...experiment, experiment_id } });
    assert.equal(other.ids.at(-1), gate.id, String(experiment_id));
    for (const id of writes) assert.equal(other.ids.includes(id), false, `${id}: ${experiment_id}`);
    assert.equal(toolWrites(flow, other.run).length, 0, String(experiment_id));
  }
});

test('a refreshed funnel that names another customer, or none, gets no deal and no journey', async () => {
  const flow = crossEstateFlow('estate-convert-high-intent-crm-handoff');
  const pinnedFunnel = flow.pinData?.refresh_funnel;
  const pinnedIdentity = flow.pinData?.validate_identity;
  const event = flow.pinData?.[flow.trigger.id];
  assert.ok(isObject(pinnedFunnel) && isObject(pinnedIdentity) && isObject(event) && isObject(event.properties));
  const funnel: Record<string, unknown> = pinnedFunnel;
  const identity: Record<string, unknown> = pinnedIdentity;
  const abandoned: Record<string, unknown> = event.properties;
  assert.deepEqual(
    [funnel.session_id, funnel.visitor_id, funnel.customer_id], [identity.session_id, identity.visitor_id, identity.customer_id],
  );
  const state = tools.convert_get_visitor_funnel!.outputSchema;
  assert.ok(isObject(state.properties) && Array.isArray(state.required));
  assert.deepEqual(state.properties.customer_id, { type: ['string', 'null'], maxLength: 112 });
  assert.ok(state.required.includes('customer_id'));
  assert.equal(flow.nodes.find(n => n.id === 'refresh_funnel')!.schemaHash, tools.convert_get_visitor_funnel!.schemaHash);
  const writes = ['upsert_deal', 'log_intent_signal', 'enroll_followup'];
  const reached = async (pinData: Record<string, unknown>) => {
    const run = await simulateFlowDryRun(flow, { pinData });
    assert.ok(run.ok, run.error);
    assert.equal(run.finalStatus, 'succeeded');
    assert.equal(run.executedExternalWrites, 0);
    return { run, ids: run.steps.map(s => s.nodeId) };
  };
  const stopped = (outcome: Awaited<ReturnType<typeof reached>>, label: string) => {
    assert.equal(outcome.ids.at(-1), 'still_high_intent', label);
    for (const id of writes) assert.equal(outcome.ids.includes(id), false, `${id}: ${label}`);
    assert.equal(toolWrites(flow, outcome.run).length, 0, label);
  };
  const same = await reached({});
  for (const id of writes) assert.ok(same.ids.includes(id), id);
  for (const customer_id of ['customer_556', 'customer_555 ', 'CUSTOMER_555', '', null]) {
    const current: Record<string, unknown> = { ...funnel, customer_id };
    assert.ok(matchesJsonSchema(current, state), String(customer_id));
    assert.deepEqual([current.session_id, current.visitor_id], [identity.session_id, identity.visitor_id]);
    stopped(await reached({ refresh_funnel: current }), String(customer_id));
  }
  const { customer_id: _customer, ...unnamed } = funnel;
  assert.equal(matchesJsonSchema(unnamed, state), false);
  stopped(await reached({ refresh_funnel: unnamed }), 'omitted');
  stopped(await reached({ validate_identity: { ...identity, customer_id: '' }, refresh_funnel: { ...funnel, customer_id: null } }), 'blank');
  stopped(await reached({ validate_identity: { ...identity, customer_id: '' }, refresh_funnel: { ...funnel, customer_id: '' } }), 'both blank');
  const claimedBy = async (customer_id: string) => {
    const trigger = { ...event, event_id: `evt_${customer_id}`, user_id: customer_id, properties: { ...abandoned, customer_id } };
    const resolved = resolvedIdentity(flow, trigger);
    assert.ok(isObject(resolved) && resolved.valid === true);
    assert.deepEqual([resolved.session_id, resolved.visitor_id], [identity.session_id, identity.visitor_id]);
    return reached({ [flow.trigger.id]: trigger, validate_identity: resolved });
  };
  const owner = await claimedBy('customer_555');
  for (const id of writes) assert.ok(owner.ids.includes(id), id);
  stopped(await claimedBy('customer_556'), 'second customer');
});

test('a funnel recovers only for recognized non-purchased steps and fails closed on purchased, missing, null or unknown steps', async () => {
  const flow = crossEstateFlow('estate-convert-high-intent-crm-handoff');
  const gate = flow.nodes.find(n => n.id === 'still_high_intent')!;
  assert.ok(isObject(gate.condition) && Array.isArray(gate.condition.children));
  assert.deepEqual(gate.condition.children.slice(2, 4), [
    { op: 'eq', path: 'steps.refresh_funnel.output.converted', value: false },
    { op: 'in', path: 'steps.refresh_funnel.output.funnel_step', values: ['browse', 'cart', 'checkout', 'payment'] },
  ]);
  const funnel = flow.pinData?.refresh_funnel;
  assert.ok(isObject(funnel));
  const state = tools.convert_get_visitor_funnel!.outputSchema;
  const runFunnel = async (current: Record<string, unknown>) => {
    const run = await simulateFlowDryRun(flow, { pinData: { refresh_funnel: current } });
    assert.ok(run.ok, run.error);
    assert.equal(run.finalStatus, 'succeeded');
    assert.equal(run.executedExternalWrites, 0);
    return { ids: run.steps.map(s => s.nodeId), writes: toolWrites(flow, run).map(s => s.nodeId) };
  };
  const after = async (changed: Record<string, unknown>) => {
    const current = { ...funnel, ...changed };
    assert.ok(matchesJsonSchema(current, state), JSON.stringify(changed));
    return runFunnel(current);
  };
  for (const funnel_step of ['browse', 'cart', 'checkout', 'payment']) {
    assert.deepEqual((await after({ converted: false, funnel_step })).writes, ['upsert_deal', 'log_intent_signal', 'enroll_followup'], funnel_step);
  }
  for (const changed of [
    { converted: false, funnel_step: 'purchased' }, { converted: true, funnel_step: 'purchased' }, { converted: true, funnel_step: 'checkout' },
  ]) {
    const contradictory = await after(changed);
    assert.equal(contradictory.ids.at(-1), gate.id, JSON.stringify(changed));
    assert.deepEqual(contradictory.writes, [], JSON.stringify(changed));
    for (const id of ['upsert_deal', 'log_intent_signal', 'enroll_followup']) assert.equal(contradictory.ids.includes(id), false, id);
  }
  const { funnel_step: _step, ...missingStep } = funnel;
  for (const invalid of [
    missingStep,
    { ...funnel, funnel_step: undefined },
    { ...funnel, funnel_step: null },
    { ...funnel, funnel_step: '' },
    { ...funnel, funnel_step: 'CHECKOUT' },
    { ...funnel, funnel_step: 'mystery_step' },
  ]) {
    const rejected = await runFunnel(invalid);
    assert.equal(rejected.ids.at(-1), gate.id, JSON.stringify(invalid));
    assert.deepEqual(rejected.writes, [], JSON.stringify(invalid));
    for (const id of ['upsert_deal', 'log_intent_signal', 'enroll_followup']) assert.equal(rejected.ids.includes(id), false, id);
  }
});

test('high-intent recovery refreshes live marketing consent and skips journey enrollment when suppressed, paused or unsubscribed while keeping CRM writes', async () => {
  const flow = crossEstateFlow('estate-convert-high-intent-crm-handoff');
  const refresh = flow.nodes.find(n => n.id === 'refresh_marketing_profile')!;
  const compare = flow.nodes.find(n => n.id === 'compare_marketing_profile')!;
  const validator = flow.nodes.find(n => n.id === 'validate_marketing_profile')!;
  const gate = flow.nodes.find(n => n.id === 'marketing_eligible')!;
  const enroll = flow.nodes.find(n => n.id === 'enroll_followup')!;
  const skipped = flow.nodes.find(n => n.id === 'skipped_marketing_ineligible')!;
  assert.deepEqual(refresh, {
    id: 'refresh_marketing_profile', type: 'refresh_entity', tool: 'campaigns_get_profile_state',
    schemaHash: tools.campaigns_get_profile_state!.schemaHash, sideEffects: 'none',
    args: { profile_id: { $expr: "concat('customer:', steps.validate_identity.output.customer_id)" } },
  });
  assert.deepEqual(compare, {
    id: 'compare_marketing_profile', type: 'compare_datasets',
    a: [{ linked_customer_id: { $expr: 'steps.validate_identity.output.customer_id' } }],
    b: [{ linked_customer_id: { $expr: "coalesce(steps.refresh_marketing_profile.output.linked_customer_id, '')" } }],
    keyField: 'linked_customer_id',
  });
  assert.equal(validator.type, 'code');
  assert.equal(validator.sideEffects, 'none');
  assert.ok(typeof validator.code === 'string');
  assert.doesNotMatch(validator.code, /\/\/|\/\*|\*\/|#/);
  assert.deepEqual(gate, {
    id: 'marketing_eligible', type: 'branch',
    condition: {
      op: 'and',
      children: [
        { op: 'any', path: 'steps.compare_marketing_profile.output.same', where: { op: 'neq', path: 'linked_customer_id', value: '' } },
        { op: 'eq', path: 'steps.validate_marketing_profile.output.valid', value: true },
        { op: 'starts_with', path: 'steps.refresh_marketing_profile.output.profile_id', value: '' },
        { op: 'neq', path: 'steps.refresh_marketing_profile.output.profile_id', value: '' },
        { op: 'eq', path: 'steps.refresh_marketing_profile.output.subscription_status', value: 'subscribed' },
        { op: 'eq', path: 'steps.refresh_marketing_profile.output.suppressed', value: false },
        { op: 'eq', path: 'steps.refresh_marketing_profile.output.promotions_paused', value: false },
        {
          op: 'none', path: 'steps.refresh_marketing_profile.output.suppression_tags',
          where: { op: 'or', children: [{ op: 'exists', path: 'x', value: true }, { op: 'exists', path: 'x', value: false }] },
        },
      ],
    },
  });
  assert.ok(isObject(enroll.args));
  assert.deepEqual(enroll.args.profile_id, { $expr: 'steps.refresh_marketing_profile.output.profile_id' });
  assert.deepEqual(skipped, { id: 'skipped_marketing_ineligible', type: 'transform', output: { reason: 'skipped-marketing-ineligible' } });
  assert.deepEqual(flow.edges.filter(e => e.from === 'log_intent_signal').map(e => [e.port, e.to]), [['out', refresh.id]]);
  assert.deepEqual(flow.edges.filter(e => e.from === refresh.id).map(e => [e.port, e.to]), [['out', compare.id]]);
  assert.deepEqual(flow.edges.filter(e => e.from === compare.id).map(e => [e.port, e.to]), [['out', validator.id]]);
  assert.deepEqual(flow.edges.filter(e => e.from === validator.id).map(e => [e.port, e.to]), [['out', gate.id]]);
  assert.deepEqual(flow.edges.filter(e => e.from === gate.id).map(e => [e.port, e.to]), [
    ['true', 'enroll_followup'], ['false', skipped.id],
  ]);
  assert.deepEqual(flow.edges.filter(e => e.to === 'enroll_followup').map(e => [e.from, e.port]), [[gate.id, 'true']]);
  assert.deepEqual(flow.edges.filter(e => e.from === skipped.id), []);
  const profile = flow.pinData?.refresh_marketing_profile;
  assert.ok(isObject(profile));
  assert.equal(profile.profile_id, 'prof_9012');
  assert.equal(profile.linked_customer_id, 'customer_555');
  assert.deepEqual(
    flow.pinData?.validate_marketing_profile,
    runCodeNode(validator, { profile, expected_customer_id: 'customer_555' }),
  );
  const schema = tools.campaigns_get_profile_state!.outputSchema;
  assert.ok(matchesJsonSchema(profile, schema));
  const runProfile = async (current: Record<string, unknown>) => {
    const validated = runCodeNode(validator, { profile: current, expected_customer_id: 'customer_555' });
    const run = await simulateFlowDryRun(flow, {
      strictKernelExpr: true,
      pinData: { refresh_marketing_profile: current, validate_marketing_profile: validated },
    });
    assert.ok(run.ok, run.error);
    assert.equal(run.finalStatus, 'succeeded');
    assert.equal(run.executedExternalWrites, 0);
    return { run, validated, ids: run.steps.map(s => s.nodeId), writes: toolWrites(flow, run).map(s => s.nodeId) };
  };
  const eligible = await runProfile(profile);
  assert.deepEqual(eligible.writes, ['upsert_deal', 'log_intent_signal', 'enroll_followup']);
  assert.equal(eligible.ids.at(-1), 'enroll_followup');
  const enrolledOut = eligible.run.steps.find(s => s.nodeId === 'enroll_followup')?.output;
  assert.ok(isObject(enrolledOut) && isObject(enrolledOut.args));
  assert.equal(enrolledOut.args.profile_id, 'prof_9012');
  const canonicalAlias = await runProfile({ ...profile, profile_id: 'prof_canonical_77' });
  assert.deepEqual(canonicalAlias.writes, ['upsert_deal', 'log_intent_signal', 'enroll_followup']);
  const aliasOut = canonicalAlias.run.steps.find(s => s.nodeId === 'enroll_followup')?.output;
  assert.ok(isObject(aliasOut) && isObject(aliasOut.args));
  assert.equal(aliasOut.args.profile_id, 'prof_canonical_77');
  for (const changed of [
    { subscription_status: 'unsubscribed' },
    { subscription_status: 'never_subscribed' },
    { suppressed: true },
    { promotions_paused: true },
    { suppression_tags: ['open-review-escalation'] },
    { linked_customer_id: 'customer_556' },
    { linked_customer_id: null },
  ]) {
    const current = { ...profile, ...changed };
    assert.ok(matchesJsonSchema(current, schema), JSON.stringify(changed));
    const blocked = await runProfile(current);
    assert.deepEqual(blocked.writes, ['upsert_deal', 'log_intent_signal'], JSON.stringify(changed));
    assert.equal(blocked.ids.includes('enroll_followup'), false, JSON.stringify(changed));
    assert.equal(blocked.ids.at(-1), skipped.id, JSON.stringify(changed));
  }
  const { subscription_status: _sub, ...noStatus } = profile;
  const { suppressed: _sup, ...noSuppressed } = profile;
  const { promotions_paused: _paused, ...noPaused } = profile;
  const { suppression_tags: _tags, ...noTags } = profile;
  const { linked_customer_id: _linked, ...noLinked } = profile;
  for (const invalid of [
    { ...profile, suppression_tags: [''] },
    { ...profile, suppression_tags: null },
    { ...profile, suppression_tags: 'none' },
    { ...profile, profile_id: 'prof_9012 ' },
    { ...profile, profile_id: ' prof_9012' },
    { ...profile, profile_id: '   ' },
    { ...profile, profile_id: '' },
    { ...profile, profile_id: 'p'.repeat(129) },
    { ...profile, profile_id: null },
    { ...profile, linked_customer_id: 'customer_555 ' },
    noStatus, noSuppressed, noPaused, noTags, noLinked, {},
  ]) {
    const blocked = await runProfile(invalid);
    assert.deepEqual(blocked.writes, ['upsert_deal', 'log_intent_signal'], JSON.stringify(invalid));
    assert.equal(blocked.ids.includes('enroll_followup'), false, JSON.stringify(invalid));
    assert.equal(blocked.ids.at(-1), skipped.id, JSON.stringify(invalid));
  }
});

test('high-intent CRM activity note distinguishes the original abandonment step from the one-hour funnel recheck state', async () => {
  const flow = crossEstateFlow('estate-convert-high-intent-crm-handoff');
  const event = flow.pinData?.[flow.trigger.id] as Record<string, unknown>;
  const funnel = flow.pinData?.refresh_funnel as Record<string, unknown>;
  const trigger = {
    ...event,
    properties: { ...(event.properties as Record<string, unknown>), funnel_step: 'checkout' },
  };
  const identity = resolvedIdentity(flow, trigger);
  assert.ok(isObject(identity) && identity.abandoned_funnel_step === 'checkout');
  const run = await simulateFlowDryRun(flow, {
    strictKernelExpr: true,
    pinData: {
      [flow.trigger.id]: trigger,
      validate_identity: identity,
      refresh_funnel: { ...funnel, funnel_step: 'browse' },
    },
  });
  assert.ok(run.ok, run.error);
  const activity = run.steps.find(s => s.nodeId === 'log_intent_signal')?.output;
  assert.ok(isObject(activity) && isObject(activity.args));
  assert.equal(
    activity.args.body,
    'The visitor abandoned at the checkout step. One hour later, the funnel recheck reported the browse step of experiment experiment_123 on variant variant_b, and the experiment status was running.',
  );
});

test('skip-reason transform nodes emit real skip reasons in strict simulation and no noop nodes remain in estate templates', async () => {
  for (const slug of crossEstateSlugs) {
    const flow = crossEstateFlow(slug);
    assert.deepEqual(flow.nodes.filter(n => n.type === 'noop'), [], slug);
  }
  const convertFlow = crossEstateFlow('estate-convert-high-intent-crm-handoff');
  const invalidIdentity = await simulateFlowDryRun(convertFlow, {
    strictKernelExpr: true,
    pinData: {
      validate_identity: {
        valid: false, customer_id: '', session_id: '', visitor_id: '', abandoned_funnel_step: '', person_key: '', deal_key: '', activity_key: '', enroll_key: '',
      },
    },
  });
  assert.ok(invalidIdentity.ok, invalidIdentity.error);
  assert.deepEqual(invalidIdentity.steps.at(-1)?.output, { reason: 'skipped-invalid-identity' });
  const profile = convertFlow.pinData?.refresh_marketing_profile as Record<string, unknown>;
  const ineligible = await simulateFlowDryRun(convertFlow, {
    strictKernelExpr: true,
    pinData: { refresh_marketing_profile: { ...profile, suppressed: true } },
  });
  assert.ok(ineligible.ok, ineligible.error);
  assert.deepEqual(ineligible.steps.at(-1)?.output, { reason: 'skipped-marketing-ineligible' });
  const reviewFlow = crossEstateFlow('estate-negative-review-escalation');
  const skippedReview = await simulateFlowDryRun(reviewFlow, {
    strictKernelExpr: true,
    pinData: { prepare_escalation: escalationSkipped },
  });
  assert.ok(skippedReview.ok, skippedReview.error);
  assert.deepEqual(skippedReview.steps.at(-1)?.output, { reason: 'ticket-not-opened' });
  const malformedTicketRun = await simulateFlowDryRun(reviewFlow, {
    strictKernelExpr: true,
    pinData: { open_sla_ticket: {} },
  });
  assert.ok(malformedTicketRun.ok, malformedTicketRun.error);
  assert.deepEqual(malformedTicketRun.steps.at(-1)?.output, { reason: 'ticket-not-opened' });
  const vipFlow = crossEstateFlow('estate-vip-churn-rescue');
  const alreadyOffer = await simulateFlowDryRun(vipFlow, {
    strictKernelExpr: true,
    pinData: {
      apply_retention_offer: {
        applied: false,
        contract_id: 'contract_456',
        cancellation_request_id: 'cancel_req_456',
        contract_revision: 'rev_0008',
        conflict_reason: 'offer_already_applied_for_request',
      },
      verify_applied_outcome: { outcome: 'already_applied', applied: false, already_applied: true, confirmed_conflict: false },
    },
  });
  assert.ok(alreadyOffer.ok, alreadyOffer.error);
  assert.deepEqual(alreadyOffer.steps.at(-1)?.output, { reason: 'offer-already-applied-for-request' });
  const indeterminateOffer = await simulateFlowDryRun(vipFlow, {
    strictKernelExpr: true,
    pinData: {
      apply_retention_offer: {},
      verify_applied_outcome: { outcome: 'indeterminate', applied: false, already_applied: false, confirmed_conflict: false },
    },
  });
  assert.ok(indeterminateOffer.ok, indeterminateOffer.error);
  assert.deepEqual(indeterminateOffer.steps.at(-1)?.output, { reason: 'retention-offer-outcome-indeterminate' });
});

test('all three estate templates reject blank or missing CRM company_id, owner_id and deal id before dependent CRM writes', async () => {
  const reviewFlow = crossEstateFlow('estate-negative-review-escalation');
  const reviewAccount = reviewFlow.pinData?.refresh_account as Record<string, unknown>;
  const reviewValidator = reviewFlow.nodes.find(n => n.id === 'validate_account_state')!;
  assert.deepEqual(reviewFlow.pinData?.validate_account_state, runCodeNode(reviewValidator, { account: reviewAccount }));
  for (const badAccount of [
    { ...reviewAccount, company_id: '' },
    { ...reviewAccount, company_id: '   ' },
    { ...reviewAccount, owner_id: '' },
    { ...reviewAccount, owner_id: '   ' },
    {},
  ]) {
    const validated = runCodeNode(reviewValidator, { account: badAccount });
    assert.deepEqual(validated, { valid: false }, JSON.stringify(badAccount));
    const run = await simulateFlowDryRun(reviewFlow, {
      strictKernelExpr: true,
      pinData: { refresh_account: badAccount, validate_account_state: validated },
    });
    assert.ok(run.ok, run.error);
    assert.equal(toolWrites(reviewFlow, run).length, 0, JSON.stringify(badAccount));
    assert.equal(run.steps.at(-1)?.nodeId, 'still_needs_recovery', JSON.stringify(badAccount));
  }
  const convertFlow = crossEstateFlow('estate-convert-high-intent-crm-handoff');
  const convertAccount = convertFlow.pinData?.refresh_account as Record<string, unknown>;
  const convertAcctValidator = convertFlow.nodes.find(n => n.id === 'validate_account_state')!;
  assert.deepEqual(convertFlow.pinData?.validate_account_state, runCodeNode(convertAcctValidator, { account: convertAccount }));
  for (const badAccount of [
    { ...convertAccount, company_id: '' },
    { ...convertAccount, company_id: '   ' },
    { ...convertAccount, owner_id: '' },
    { ...convertAccount, owner_id: '   ' },
    {},
  ]) {
    const validated = runCodeNode(convertAcctValidator, { account: badAccount });
    assert.deepEqual(validated, { valid: false }, JSON.stringify(badAccount));
    const run = await simulateFlowDryRun(convertFlow, {
      strictKernelExpr: true,
      pinData: { refresh_account: badAccount, validate_account_state: validated },
    });
    assert.ok(run.ok, run.error);
    assert.equal(toolWrites(convertFlow, run).length, 0, JSON.stringify(badAccount));
    assert.equal(run.steps.at(-1)?.nodeId, 'still_high_intent', JSON.stringify(badAccount));
  }
  const dealValidator = convertFlow.nodes.find(n => n.id === 'validate_deal_result')!;
  assert.deepEqual(convertFlow.pinData?.validate_deal_result, runCodeNode(dealValidator, { result: convertFlow.pinData?.upsert_deal }));
  for (const badDeal of [
    {},
    { id: '', action: 'created' },
    { id: '   ', action: 'created' },
    { id: null, action: 'created' },
    { id: 42, action: 'created' },
  ]) {
    const validated = runCodeNode(dealValidator, { result: badDeal });
    assert.deepEqual(validated, { valid: false, deal_id: '' }, JSON.stringify(badDeal));
    const run = await simulateFlowDryRun(convertFlow, {
      strictKernelExpr: true,
      pinData: { upsert_deal: badDeal, validate_deal_result: validated },
    });
    assert.ok(run.ok, run.error);
    assert.equal(run.steps.some(s => s.nodeId === 'log_intent_signal'), false, JSON.stringify(badDeal));
    assert.equal(run.steps.some(s => s.nodeId === 'enroll_followup'), false, JSON.stringify(badDeal));
    assert.equal(run.steps.at(-1)?.nodeId, 'skipped_invalid_deal', JSON.stringify(badDeal));
    assert.deepEqual(run.steps.at(-1)?.output, { reason: 'skipped-invalid-deal' }, JSON.stringify(badDeal));
  }
});
