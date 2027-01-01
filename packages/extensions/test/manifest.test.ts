import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { simulateFlowDryRun, validateFlowDefinition } from '@archwayai/flows-config';
import {
  BUILTIN_ESTATE_MANIFESTS, CAMPAIGNS_EXTENSION_MANIFEST, CONVERT_EXTENSION_MANIFEST,
  CRM_EXTENSION_MANIFEST, HELPDESK_EXTENSION_MANIFEST, createEstateExtensionRegistry,
  ExtensionRegistry, validateExtensionManifest, validateFlowExtensionManifest,
} from '../dist/index.js';
import { isObject, matchesJsonSchema, validateJsonSchema } from '../dist/json-schema.js';

const copy = <T>(value: T): T => structuredClone(value);
const commerce = BUILTIN_ESTATE_MANIFESTS[0];

test('estate manifests validate and hash is independent of object key order', () => {
  for (const original of BUILTIN_ESTATE_MANIFESTS) {
    const a = validateFlowExtensionManifest(original);
    assert.equal(a.ok, true, JSON.stringify(a));
    const reordered = Object.fromEntries(Object.entries(original).reverse());
    const b = validateExtensionManifest(reordered);
    assert.ok(a.ok && b.ok);
    assert.equal(a.manifest_sha256, b.manifest_sha256);
    assert.deepEqual(a.findings, []);
  }
});

test('Campaigns, Convert and Helpdesk register their refresh queries and action policies', () => {
  const registry = createEstateExtensionRegistry();
  const manifests = [CAMPAIGNS_EXTENSION_MANIFEST, CONVERT_EXTENSION_MANIFEST, HELPDESK_EXTENSION_MANIFEST];
  assert.deepEqual(BUILTIN_ESTATE_MANIFESTS.slice(3, 6), manifests);
  assert.equal(BUILTIN_ESTATE_MANIFESTS[6], CRM_EXTENSION_MANIFEST);
  assert.deepEqual(manifests.flatMap(m => m.triggers.map(t => [t.eventName, t.refreshQueryId])), [
    ['campaign_sent', 'campaigns.get_campaign'],
    ['deliverability_alert', 'campaigns.get_campaign'],
    ['segment_threshold_crossed', 'campaigns.get_segment_stats'],
    ['campaign_paused', 'campaigns.get_campaign_health'],
    ['profile_suppressed', 'campaigns.get_profile_state'],
    ['experiment_significant', 'convert.get_experiment'],
    ['guardrail_breached', 'convert.get_experiment'],
    ['rollout_completed', 'convert.get_experiment'],
    ['high_intent_abandoned', 'convert.get_visitor_funnel'],
    ['experiment_paused', 'convert.get_experiment_state'],
    ['ticket_created', 'helpdesk.get_ticket'],
    ['sla_breach_imminent', 'helpdesk.get_ticket'],
    ['vip_escalation', 'helpdesk.get_ticket'],
    ['sla_breached', 'helpdesk.get_ticket_sla'],
    ['ticket_resolved', 'helpdesk.get_ticket_sla'],
  ]);
  for (const manifest of registry.listManifests()) {
    for (const query of manifest.queries) assert.equal(query.sideEffects, 'none', query.id);
  }
  const tools = registry.exportConnectToolDescriptors();
  for (const manifest of manifests) {
    for (const trigger of manifest.triggers) assert.equal(trigger.id, `${manifest.appSlug}.${trigger.eventName}`);
    for (const tool of [...manifest.queries, ...manifest.actions]) {
      assert.equal(tool.toolOrOperation, tool.id.replace('.', '_'));
      assert.equal(tools[tool.toolOrOperation]?.extensionId, tool.id);
    }
  }
  assert.deepEqual(manifests.flatMap(m => m.actions.map(a => [a.id, a.sideEffects, a.defaultRisk])), [
    ['campaigns.trigger_transactional', 'non_idempotent', 'standard'],
    ['campaigns.pause_campaign', 'idempotent', 'high'],
    ['campaigns.enroll_journey', 'non_idempotent', 'standard'],
    ['campaigns.add_suppression_tag', 'idempotent', 'standard'],
    ['campaigns.pause_profile_promotions', 'idempotent', 'standard'],
    ['convert.pause_experiment', 'idempotent', 'high'],
    ['convert.promote_winner', 'non_idempotent', 'high'],
    ['convert.notify_owner', 'non_idempotent', 'standard'],
    ['helpdesk.add_internal_note', 'non_idempotent', 'standard'],
    ['helpdesk.tag_ticket', 'idempotent', 'standard'],
    ['helpdesk.assign_queue', 'idempotent', 'standard'],
    ['helpdesk.send_reply', 'non_idempotent', 'high'],
    ['helpdesk.create_ticket', 'non_idempotent', 'standard'],
    ['helpdesk.create_ticket_if_no_open', 'idempotent', 'standard'],
  ]);
  assert.deepEqual(tools.helpdesk_add_internal_note?.inputSchema.required, ['ticket_id', 'note']);
  assert.deepEqual(tools.helpdesk_send_reply?.inputSchema.required, ['ticket_id', 'reply_text']);
});

test('Campaigns, Convert and Helpdesk enforce pause reasons and text limits', () => {
  const registry = createEstateExtensionRegistry();
  for (const [action, id] of [
    ['campaigns.pause_campaign', 'campaign_id'],
    ['convert.pause_experiment', 'experiment_id'],
  ] as const) {
    const { inputSchema } = registry.getAction(action)!;
    for (const reason of ['deliverability_alert', 'guardrail_breached', 'manual']) {
      assert.ok(matchesJsonSchema({ [id]: 'id_1', reason }, inputSchema), action);
    }
    assert.equal(matchesJsonSchema({ [id]: 'id_1', reason: 'other' }, inputSchema), false, action);
  }
  for (const [action, target, field, limit] of [
    ['convert.notify_owner', { experiment_id: 'exp_1' }, 'message', 500],
    ['helpdesk.add_internal_note', { ticket_id: 'ticket_1' }, 'note', 2000],
    ['helpdesk.send_reply', { ticket_id: 'ticket_1' }, 'reply_text', 4000],
  ] as const) {
    const { inputSchema } = registry.getAction(action)!;
    const text = 'x'.repeat(limit);
    assert.ok(matchesJsonSchema({ ...target, [field]: text }, inputSchema), action);
    assert.equal(matchesJsonSchema({ ...target, [field]: text + 'x' }, inputSchema), false, action);
  }
});

test('estate schemas enforce closed objects, ID limits, nonnegative counts and basis point ranges', () => {
  const widenedIds: Record<string, number> = {
    'campaigns.profile_suppressed.profile_id': 160,
    'campaigns.get_profile_state.input.profile_id': 160,
    'campaigns.add_suppression_tag.input.profile_id': 160,
    'campaigns.pause_profile_promotions.input.profile_id': 160,
    'convert.high_intent_abandoned.visitor_id': 112,
    'convert.high_intent_abandoned.customer_id': 112,
    'convert.high_intent_abandoned.session_id': 112,
    'convert.get_visitor_funnel.input.visitor_id': 112,
    'convert.get_visitor_funnel.output.visitor_id': 112,
    'convert.get_visitor_funnel.input.session_id': 112,
    'convert.get_visitor_funnel.output.session_id': 112,
    'convert.get_visitor_funnel.output.customer_id': 112,
    'helpdesk.get_ticket_sla.input.ticket_id': 160,
  };
  const checked = new Set<string>();
  function inspect(schema: unknown, app: string, owner: string): void {
    if (!isObject(schema)) return;
    if (schema.type === 'object') assert.equal(schema.additionalProperties, false);
    if (isObject(schema.properties)) {
      for (const [key, property] of Object.entries(schema.properties)) {
        assert.ok(isObject(property));
        if (key.endsWith('_bps')) {
          for (const value of [0, 10000]) assert.ok(matchesJsonSchema(value, property), key);
          for (const value of [-1, 0.5, 10001]) assert.equal(matchesJsonSchema(value, property), false, key);
        }
        if (key.endsWith('_count')) {
          assert.ok(matchesJsonSchema(0, property), key);
          for (const value of [-1, 0.5]) assert.equal(matchesJsonSchema(value, property), false, key);
        }
        if (key.endsWith('_id') && ['campaigns', 'convert', 'helpdesk'].includes(app)) {
          const limit = widenedIds[`${owner}.${key}`] ?? 128;
          checked.add(`${owner}.${key}`);
          assert.ok(matchesJsonSchema('x'.repeat(limit), property), key);
          assert.equal(matchesJsonSchema('x'.repeat(limit + 1), property), false, key);
        }
        inspect(property, app, owner);
      }
    }
    inspect(schema.items, app, owner);
  }
  for (const manifest of BUILTIN_ESTATE_MANIFESTS) {
    for (const trigger of manifest.triggers) inspect(trigger.propertiesSchema, manifest.appSlug, trigger.id);
    for (const tool of [...manifest.queries, ...manifest.actions]) {
      inspect(tool.inputSchema, manifest.appSlug, `${tool.id}.input`);
      inspect(tool.outputSchema, manifest.appSlug, `${tool.id}.output`);
    }
  }
  for (const path of Object.keys(widenedIds)) assert.ok(checked.has(path), path);
  for (const path of [
    'campaigns.trigger_transactional.input.profile_id', 'campaigns.enroll_journey.input.profile_id',
    'campaigns.get_profile_state.output.profile_id', 'campaigns.get_profile_state.output.linked_customer_id',
    'helpdesk.get_ticket_sla.output.ticket_id', 'helpdesk.create_ticket.output.ticket_id',
    'helpdesk.create_ticket_if_no_open.output.ticket_id', 'helpdesk.create_ticket_if_no_open.output.existing_open_ticket_id',
  ]) {
    assert.ok(checked.has(path), path);
    assert.equal(widenedIds[path], undefined, path);
  }
  const alert = createEstateExtensionRegistry().getTriggerByEventName('deliverability_alert')!;
  assert.ok(isObject(alert.samplePayload));
  for (const key of ['bounce_rate_bps', 'complaint_rate_bps', 'threshold_bps']) {
    assert.ok(Number.isSafeInteger(alert.samplePayload[key]), key);
    const incomplete: Record<string, unknown> = { ...alert.samplePayload };
    delete incomplete[key];
    assert.equal(matchesJsonSchema(incomplete, alert.propertiesSchema), false, key);
  }
});

test('review schemas are closed and contain no PII property names', () => {
  const manifest = BUILTIN_ESTATE_MANIFESTS[2];
  const inspect = (schema: Record<string, unknown>): void => {
    if (schema.type === 'object') {
      assert.equal(schema.additionalProperties, false);
      for (const [key, value] of Object.entries(schema.properties as Record<string, Record<string, unknown>>)) {
        assert.doesNotMatch(key, /email|name|phone|(^|_)ip($|_)|address|body/i);
        inspect(value);
      }
    }
    if (schema.type === 'array') inspect(schema.items as Record<string, unknown>);
  };
  for (const trigger of manifest.triggers) inspect(trigger.propertiesSchema);
  for (const query of manifest.queries) { inspect(query.inputSchema); inspect(query.outputSchema); }
});

test('manifest rejects malformed and unsafe declarations', () => {
  const mutations: Array<(m: any) => void> = [
    m => m.triggers.push(copy(m.triggers[0])),
    m => { m.triggers[1].eventName = m.triggers[0].eventName; },
    m => { m.actions[0].connectToolName = m.queries[0].toolOrOperation; },
    m => { m.triggers[0].refreshQueryId = 'missing.query'; },
    m => { m.pickers[0].queryId = 'missing.query'; },
    m => { m.queries[0].sideEffects = 'idempotent'; },
    m => { m.queries[0].inputSchema.type = 'string'; },
    m => { m.actions[0].inputSchema.type = 'string'; },
    m => { m.triggers[0].propertiesSchema.type = 'string'; },
    m => { m.triggers[0].samplePayload.total_cents = 'not a number'; },
    m => { m.triggers[0].samplePayload = []; },
    m => { m.queries[0].inputSchema.properties.order_id.type = 'wat'; },
    m => { m.pickers[0].labelPath = 'x.constructor'; },
    m => { m.appSlug = 'Invalid'; },
    m => { m.version = '01.2.3'; },
    m => { m.title = '\ud800'; },
    m => { m.description = 'sk_live_12345678901234567890'; },
    m => { m.description = 'eyJabcdefghi.abcdefghijk.abcdefghijk'; },
    m => { m.description = '-----BEGIN PRIVATE KEY-----'; },
    m => { m.triggers[0].samplePayload.access_token = 'credential'; },
    m => { m.queries[0].inputSchema.properties.api_key = { type: 'string', default: 'credential' }; },
  ];
  for (const mutate of mutations) { const m = copy(commerce); mutate(m); assert.equal(validateExtensionManifest(m).ok, false, mutate.toString()); }
});

test('JSON Schema matching enforces scalar, object, array and prototype constraints', () => {
  const schema = {type:'object',properties:{value:{type:'string',minLength:2,maxLength:3,pattern:'^a',enum:['ab','abc']}, count:{type:'integer',minimum:1,maximum:3}, list:{type:'array',minItems:1,maxItems:2,items:{const:1}}},required:['value','count','list'],additionalProperties:false};
  assert.equal(validateJsonSchema(schema), true);
  assert.equal(matchesJsonSchema({value:'ab',count:2,list:[1]},schema),true);
  for (const value of [{value:'b',count:2,list:[1]}, {value:'ab',count:4,list:[1]}, {value:'ab',count:2,list:[2]}, {value:'ab',count:2,list:[]}, {value:'ab',count:2,list:[1],extra:1}, JSON.parse('{"value":"ab","count":2,"list":[1],"__proto__":{}}')]) assert.equal(matchesJsonSchema(value,schema),false);
  assert.equal(matchesJsonSchema(JSON.parse('{"constructor":1}'), {type:'object'}),false);
  assert.equal(matchesJsonSchema(JSON.parse('{"nested":{"__proto__":{}}}'), {type:'object'}),false);
});

test('registry exports isolated metadata and detects cross-app collisions', () => {
  const registry = createEstateExtensionRegistry();
  assert.equal(registry.listManifests().length, 7);
  assert.equal(registry.getTriggerByEventName('order_created')?.refreshQueryId,'commerce.get_order');
  assert.equal(registry.getTriggerByEventName('crm_deal_stage_changed')?.refreshQueryId,'crm.get_deal');
  assert.ok(registry.getAction('reviews.publish_review'));
  assert.equal(registry.getAction('crm.issue_quote')?.defaultRisk, 'high');
  assert.equal(registry.getAction('crm.issue_quote')?.sideEffects, 'non_idempotent');
  assert.equal(registry.getPicker('commerce.locations')?.labelPath,'name');
  assert.equal(registry.getPicker('crm.pipelines')?.valuePath,'slug');
  assert.equal(registry.exportPaletteMetadata().triggers.length, 40);
  const tools = registry.exportConnectToolDescriptors();
  assert.equal(tools.commerce_get_order?.kind,'query');
  assert.equal(registry.exportKernelToolSchemas().commerce_get_order?.name,'commerce_get_order');
  const original = new ExtensionRegistry(); assert.equal(original.register(commerce).ok,true);
  const make = (): any => { const m:any=copy(commerce); m.appSlug='other'; for (const kind of ['triggers','queries','actions','pickers']) for (const x of m[kind]) x.id = 'other.' + x.id; for (const x of m.triggers) { x.eventName='other_'+x.eventName; x.refreshQueryId='other.'+x.refreshQueryId; } for (const x of m.pickers) x.queryId='other.'+x.queryId; for (const x of [...m.queries,...m.actions]) x.toolOrOperation='other_'+x.toolOrOperation; return m; };
  for (const mutate of [(m:any)=>m.triggers[0].id=commerce.triggers[0]!.id,(m:any)=>m.triggers[0].eventName=commerce.triggers[0]!.eventName,(m:any)=>{m.queries[0].id=commerce.queries[0]!.id;m.triggers[0].refreshQueryId=m.queries[0].id;},(m:any)=>m.actions[0].id=commerce.actions[0]!.id,(m:any)=>m.pickers[0].id=commerce.pickers[0]!.id,(m:any)=>m.actions[0].toolOrOperation=commerce.actions[0]!.toolOrOperation]) { const m=make(); mutate(m); assert.equal(original.register(m).ok,false); }
});

test('starter flows validate without warnings and pin estate schemas', async () => {
  const tools=createEstateExtensionRegistry().exportConnectToolDescriptors();
  const expectedTerminal: Record<string, string> = {
    'commerce-unfulfilled-order-followup': 'hold_fulfillment',
    'subscriptions-dunning-escalation': 'retry_billing',
    'reviews-sla-escalation': 'notify_sla',
  };
  for (const name of ['commerce-unfulfilled-order-followup','subscriptions-dunning-escalation','reviews-sla-escalation']) {
    const flow=JSON.parse(readFileSync(new URL(`../../../examples/extensions/${name}.flow.json`,import.meta.url),'utf8'));
    assert.deepEqual(validateFlowDefinition(flow),{ok:true,findings:[]},name);
    const sim = await simulateFlowDryRun(flow, { strictKernelExpr: true });
    assert.equal(sim.ok, true, `${name}: ${sim.error}`);
    assert.equal(sim.executedExternalWrites, 0, name);
    assert.equal(sim.steps.at(-1)?.nodeId, expectedTerminal[name], name);
    for (const n of flow.nodes) {
      if (n.sideEffects==='non_idempotent') assert.equal(typeof n.idempotencyKey?.$expr,'string');
      if (n.type !== 'connect_tool' || !tools[n.tool]) continue;
      const descriptor=tools[n.tool]!; assert.equal(n.schemaHash,descriptor.schemaHash);
      const args=Object.fromEntries(Object.entries(n.args).map(([key,value])=>[key, value && typeof value==='object' && '$expr' in value ? (key === 'amount_cents' ? 2500 : 'runtime-value') : value]));
      assert.equal(matchesJsonSchema(args,descriptor.inputSchema),true,`${name}: ${n.tool}`);
    }
  }
});

test('schema rejects unsafe patterns, formats and contradictory declarations', () => {
  for (const pattern of ['^(a+)+$', '(a*)*', '(a|aa)+', '([a-z]+)*', '(.+)+', '(?=x)', '(a)\\1']) assert.equal(validateJsonSchema({type:'string',pattern}),false,pattern);
  for (const schema of [{type:'string',format:'email'}, {type:'integer',minimum:5,maximum:4}, {type:'string',minLength:4,maxLength:2}, {type:'array',minItems:2,maxItems:1}, {type:'object',properties:{a:{type:'string'}},required:['b'],additionalProperties:false}, {type:'integer',enum:['1']}, {type:'integer',const:'1'}, {type:'integer',minimum:2,enum:[1]}]) assert.equal(validateJsonSchema(schema),false,JSON.stringify(schema));
  for (const [format,bad,good] of [['date-time','2024-02-30T12:00:00Z','2024-02-29T12:00:00Z'],['uuid','not-a-uuid','550e8400-e29b-41d4-a716-446655440000'],['uri','https://','https://example.com/a']] as const) { assert.equal(validateJsonSchema({type:'string',format}),true); assert.equal(matchesJsonSchema(bad,{type:'string',format}),false); assert.equal(matchesJsonSchema(good,{type:'string',format}),true); }
  assert.equal(matchesJsonSchema('a'.repeat(4097),{type:'string',pattern:'^a+$'}),false);
  for (const [pattern, sample] of [['\\d+','12345'],['[a-z]+$','abc'],['[A-Z]{2}\\d+$','AB12'],['[a-z]{1,4096}$','abc']] as const) {
    assert.equal(validateJsonSchema({type:'string',pattern}),true,pattern);
    assert.equal(matchesJsonSchema(sample,{type:'string',pattern}),true,pattern);
  }
  for (const pattern of [
    '\\d+',
    '[a-z]+$',
    '[a-z]+b',
    'a.*b',
    '^foo|[a-z]+$',
    '[a-z]{1,4096}$',
    '^a{1,2000}a{1,2000}$',
    `^${'a{0,2}'.repeat(14)}!$`,
    `${'a{0,64}'.repeat(3)}!`,
    '^.*a{0,64}a{0,64}!$',
    'a{0,63}!|a{0,63}!',
  ]) {
    assert.equal(validateJsonSchema({type:'string',pattern}, 0, { strictPatterns: true }),false,pattern);
  }
  for (const [pattern, sample] of [
    ['^[a-z]+$','abc'],
    ['^[A-Za-z0-9_.:-]{1,256}$','abc_1'],
    ['\\d{4}-\\d{2}-\\d{2}','2026-12-25'],
    ['[a-z]{1,16}','abc'],
    ['^[a-z]{1,4096}$','abc'],
    ['^\\+?[1-9]\\d{1,14}$','+14155550123'],
    ['^[1-9][0-9]{3}\\s?[A-Z]{2}$','1012 AB'],
    ['^[A-Z]{1,2}\\d[A-Z\\d]?\\s?\\d[A-Z]{2}$','SW1A 1AA'],
    ['^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$','#1a2b3c'],
  ] as const) {
    assert.equal(validateJsonSchema({type:'string',pattern}, 0, { strictPatterns: true }),true,pattern);
    assert.equal(matchesJsonSchema(sample,{type:'string',pattern}),true,pattern);
  }
  const bulkItems = Array.from({ length: 250 }, () => `${'a'.repeat(4094)}!a`);
  const boundedItems = Array.from({ length: 250 }, () => `${'a'.repeat(62)}!a`);
  const t0 = performance.now();
  assert.equal(matchesJsonSchema(bulkItems, { type: 'array', items: { type: 'string', pattern: '^[a-z]+!a$' } }), true);
  assert.equal(matchesJsonSchema(boundedItems, { type: 'array', items: { type: 'string', pattern: '^a{0,31}a{0,31}!a$' } }), true);
  assert.ok(performance.now() - t0 < 500);
});

test('review moderation reasons and retry approvals bind the amount', () => {
  const registry=createEstateExtensionRegistry();
  const hide=registry.getAction('reviews.hide_review')!;
  assert.equal(hide.defaultRisk,'high');
  assert.equal(matchesJsonSchema({review_id:'r',moderation_reason_code:'low_rating'},hide.inputSchema),false);
  const flow=JSON.parse(readFileSync(new URL('../../../examples/extensions/subscriptions-dunning-escalation.flow.json',import.meta.url),'utf8'));
  const approve=flow.nodes.find((n:any)=>n.id==='approve_retry'); const retry=flow.nodes.find((n:any)=>n.id==='retry_billing');
  assert.deepEqual(approve.governedArgs.amount_cents,retry.args.amount_cents);
  assert.ok(retry.args.amount_cents);
  assert.equal(matchesJsonSchema({subscription_id:'s'},registry.getAction('subscriptions.retry_billing')!.inputSchema),false);
});

test('registry replacement is atomic and reports digests and named collisions', () => {
  const registry=createEstateExtensionRegistry(); const old=registry.getManifest('commerce')!; const updated=copy(old); updated.title='Updated commerce';
  const replacement=registry.replace(updated); assert.match(replacement.previousSha256,/^[a-f0-9]{64}$/); assert.notEqual(replacement.previousSha256,replacement.nextSha256); assert.equal(registry.getManifest('commerce')!.title,'Updated commerce');
  const conflicting=copy(updated); conflicting.triggers[0]!.eventName=registry.getManifest('reviews')!.triggers[0]!.eventName;
  assert.throws(()=>registry.replace(conflicting)); assert.equal(registry.getManifest('commerce')!.title,'Updated commerce');
  const collision=registry.register(old); assert.equal(collision.ok,false); if(!collision.ok) assert.ok(collision.findings.some(x=>x.message.includes('commerce')));
});


test('UUID schema accepts versions 1 through 8', () => {
  const schema = { type: 'string', format: 'uuid' };
  for (const version of [1, 2, 3, 4, 5, 6, 7, 8]) assert.equal(matchesJsonSchema(`01890abc-1234-${version}abc-8abc-123456789abc`, schema), true);
  for (const version of [0, 9]) assert.equal(matchesJsonSchema(`01890abc-1234-${version}abc-8abc-123456789abc`, schema), false);
});

test('CRM manifest exposes full agent contact, deal, activity, and association tools', () => {
  const registry = createEstateExtensionRegistry();
  const tools = registry.exportConnectToolDescriptors();
  for (const [id, toolName] of [
    ['crm.search_contacts', 'crm_search_contacts'],
    ['crm.list_deals', 'crm_list_deals'],
    ['crm.list_activities', 'crm_list_activities'],
  ] as const) {
    const query = registry.getQuery(id);
    assert.ok(query, id);
    assert.equal(query.sideEffects, 'none');
    assert.equal(tools[toolName]?.kind, 'query');
  }
  for (const [id, toolName] of [
    ['crm.upsert_contact', 'crm_upsert_contact'],
    ['crm.log_activity', 'crm_log_activity'],
    ['crm.associate_records', 'crm_associate_records'],
  ] as const) {
    const action = registry.getAction(id);
    assert.ok(action, id);
    assert.equal(action.sideEffects, 'idempotent');
    assert.equal(action.defaultRisk, 'low');
    assert.equal(tools[toolName]?.kind, 'action');
  }
  assert.equal(
    matchesJsonSchema(
      { object_slug: 'deal', record_id: 'deal_1', activity_type: 'note', limit: 25 },
      registry.getQuery('crm.list_activities')!.inputSchema,
    ),
    true,
  );
  assert.equal(
    matchesJsonSchema(
      {
        external_id: 'act_001',
        object_slug: 'deal',
        record_id: 'deal_1',
        activity_type: 'call',
        body: 'Confirmed Q4 renewal scope.',
      },
      registry.getAction('crm.log_activity')!.inputSchema,
    ),
    true,
  );
  assert.equal(
    matchesJsonSchema(
      { from_object: 'contact', from_id: 'ct_1', to_object: 'deal', to_id: 'deal_1', relation_type: 'decision_maker' },
      registry.getAction('crm.associate_records')!.inputSchema,
    ),
    true,
  );
});

const liveStateFields: Record<string, string[]> = {
  'commerce.get_order': ['financial_status', 'fulfillment_status', 'updated_at'],
  'commerce.get_customer': ['tier', 'lifetime_value_cents', 'updated_at'],
  'commerce.get_fulfillment': ['fulfillment_status', 'shipment_status', 'hold_active', 'updated_at'],
  'commerce.get_inventory_level': ['available_quantity', 'reorder_threshold', 'updated_at'],
  'subscriptions.get_contract': ['status', 'amount_cents'],
  'subscriptions.get_contract_health': ['status', 'cancellation_requested', 'contract_revision', 'tier', 'lifetime_value_cents', 'updated_at'],
  'subscriptions.get_dunning_state': ['dunning_status', 'failed_attempt_count', 'amount_due_cents', 'updated_at'],
  'reviews.get_pending_alerts': ['overdue_count', 'pending_count', 'alerts'],
  'reviews.get_review': ['rating', 'status', 'alert_status'],
  'reviews.get_review_state': ['rating', 'status', 'alert_status', 'response_status', 'updated_at'],
  'campaigns.get_campaign': ['status'],
  'campaigns.get_segment_stats': ['member_count'],
  'campaigns.get_campaign_health': ['status', 'bounce_rate_bps', 'complaint_rate_bps', 'updated_at'],
  'campaigns.get_profile_state': ['subscription_status', 'suppressed', 'promotions_paused', 'updated_at'],
  'convert.get_experiment': ['status'],
  'convert.get_experiment_state': ['status', 'guardrail_status', 'rollout_bps', 'updated_at'],
  'convert.get_visitor_funnel': ['funnel_step', 'converted', 'intent_score_bps', 'updated_at'],
  'helpdesk.get_ticket': ['status', 'priority', 'queue_id'],
  'helpdesk.get_ticket_sla': ['status', 'priority', 'sla_status', 'sla_due_at', 'updated_at'],
  'crm.get_deal': ['stage_slug', 'status', 'amount_cents'],
  'crm.get_contact': ['lifecycle_stage', 'updated_at'],
  'crm.get_company': ['owner_id', 'updated_at'],
  'crm.get_account_health': ['health_status', 'health_score', 'tier', 'lifetime_value_cents', 'updated_at'],
};

function assertClosed(schema: unknown, label: string): void {
  if (!isObject(schema)) return;
  if (schema.type === 'object') {
    assert.equal(schema.additionalProperties, false, label);
    assert.ok(isObject(schema.properties), label);
    assert.ok(Array.isArray(schema.required), label);
    for (const key of schema.required) assert.ok(Object.hasOwn(schema.properties, String(key)), `${label}: ${String(key)}`);
    for (const [key, property] of Object.entries(schema.properties)) assertClosed(property, `${label}.${key}`);
  }
  if (schema.type === 'array') {
    assert.ok(isObject(schema.items), label);
    assertClosed(schema.items, `${label}[]`);
  }
}

test('every estate trigger refreshes live state through a closed read-only query in its own manifest', () => {
  const descriptors = createEstateExtensionRegistry().exportConnectToolDescriptors();
  const referenced = new Set<string>();
  for (const manifest of BUILTIN_ESTATE_MANIFESTS) {
    assert.match(manifest.version, /^1\.1\.0$/, manifest.appSlug);
    for (const trigger of manifest.triggers) {
      const label = `${manifest.appSlug}: ${trigger.id}`;
      assert.equal(typeof trigger.refreshQueryId, 'string', label);
      const matches = manifest.queries.filter(query => query.id === trigger.refreshQueryId);
      assert.equal(matches.length, 1, label);
      const query = matches[0]!;
      referenced.add(query.id);
      assert.ok(query.id.startsWith(`${manifest.appSlug}.`), label);
      assert.equal(manifest.actions.some(action => action.id === query.id), false, label);
      assert.equal(query.sideEffects, 'none', label);
      assert.equal(validateJsonSchema(query.inputSchema), true, label);
      assert.equal(validateJsonSchema(query.outputSchema), true, label);
      assert.equal(validateJsonSchema(trigger.propertiesSchema), true, label);
      assertClosed(trigger.propertiesSchema, label);
      assertClosed(query.inputSchema, query.id);
      assertClosed(query.outputSchema, query.id);
      assert.ok(matchesJsonSchema(trigger.samplePayload, trigger.propertiesSchema), label);
      const descriptor = descriptors[query.toolOrOperation];
      assert.ok(descriptor, query.id);
      assert.equal(descriptor.kind, 'query');
      assert.equal(descriptor.extensionId, query.id);
      assert.deepEqual(descriptor.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
      assert.match(descriptor.schemaHash, /^sha256:[0-9a-f]{64}$/);
      const input = query.inputSchema as { properties: Record<string, unknown>; required: string[] };
      const properties = trigger.propertiesSchema as { properties: Record<string, unknown>; required: string[] };
      const sample: Record<string, unknown> = trigger.samplePayload;
      const output = query.outputSchema as { properties: Record<string, unknown>; required: string[] };
      const fields = liveStateFields[query.id];
      assert.ok(fields && fields.length > 0, `${query.id} has no declared live state`);
      for (const field of fields) assert.ok(output.required.includes(field), `${query.id}: ${field}`);
      const bound: Record<string, unknown> = {};
      for (const key of input.required) {
        assert.ok(Object.hasOwn(properties.properties, key), `${label} has no property named ${key}`);
        assert.ok(properties.required.includes(key), `${label} does not require ${key}`);
        assert.ok(Object.hasOwn(sample, key), `${label} sample cannot supply ${key}`);
        bound[key] = sample[key];
        const declared = properties.properties[key];
        const accepted = input.properties[key];
        assert.ok(isObject(declared) && isObject(accepted), `${label}: ${key}`);
        const least = typeof accepted.minLength === 'number' ? accepted.minLength : 0;
        const most = typeof accepted.maxLength === 'number' ? accepted.maxLength : Infinity;
        assert.ok((typeof declared.minLength === 'number' ? declared.minLength : 0) >= least, `${label}: ${key} may be shorter than ${query.id} accepts`);
        assert.ok((typeof declared.maxLength === 'number' ? declared.maxLength : Infinity) <= most, `${label}: ${key} may be longer than ${query.id} accepts`);
      }
      assert.ok(matchesJsonSchema(bound, query.inputSchema), `${label} cannot call ${query.id}`);
    }
  }
  assert.deepEqual([...referenced].sort(), Object.keys(liveStateFields).sort());
  assert.equal(BUILTIN_ESTATE_MANIFESTS.reduce((count, manifest) => count + manifest.triggers.length, 0), 40);
  const suppressed = createEstateExtensionRegistry().getTriggerByEventName('profile_suppressed')!;
  assert.ok(isObject(suppressed.propertiesSchema.properties));
  assert.deepEqual(suppressed.propertiesSchema.properties.profile_id, { type: 'string', minLength: 1, maxLength: 160 });
  const suppressedSample = suppressed.samplePayload;
  assert.ok(isObject(suppressedSample));
  assert.equal(matchesJsonSchema({ ...suppressedSample, profile_id: '' }, suppressed.propertiesSchema), false);
});

test('new lifecycle triggers and refresh queries are registered without disturbing existing identifiers', () => {
  const registry = createEstateExtensionRegistry();
  for (const [eventName, id, refreshQueryId] of [
    ['order_cancelled', 'commerce.order_cancelled', 'commerce.get_order'],
    ['fulfillment_delayed', 'commerce.fulfillment_delayed', 'commerce.get_fulfillment'],
    ['customer_tier_changed', 'commerce.customer_tier_changed', 'commerce.get_customer'],
    ['inventory_low', 'commerce.inventory_low', 'commerce.get_inventory_level'],
    ['cancellation_requested', 'subscriptions.cancellation_requested', 'subscriptions.get_contract_health'],
    ['dunning_exhausted', 'subscriptions.dunning_exhausted', 'subscriptions.get_dunning_state'],
    ['billing_recovered', 'subscriptions.billing_recovered', 'subscriptions.get_dunning_state'],
    ['negative_review_received', 'reviews.negative_review_received', 'reviews.get_review_state'],
    ['review_published', 'reviews_review_published', 'reviews.get_review'],
    ['review_moderated', 'reviews.review_moderated', 'reviews.get_review_state'],
    ['campaign_paused', 'campaigns.campaign_paused', 'campaigns.get_campaign_health'],
    ['profile_suppressed', 'campaigns.profile_suppressed', 'campaigns.get_profile_state'],
    ['high_intent_abandoned', 'convert.high_intent_abandoned', 'convert.get_visitor_funnel'],
    ['experiment_paused', 'convert.experiment_paused', 'convert.get_experiment_state'],
    ['sla_breached', 'helpdesk.sla_breached', 'helpdesk.get_ticket_sla'],
    ['ticket_resolved', 'helpdesk.ticket_resolved', 'helpdesk.get_ticket_sla'],
    ['crm_lead_routed', 'crm.lead_routed', 'crm.get_company'],
    ['crm_account_health_changed', 'crm.account_health_changed', 'crm.get_account_health'],
    ['crm_deal_lost', 'crm.deal_lost', 'crm.get_deal'],
    ['crm_contact_lifecycle_changed', 'crm.contact_lifecycle_changed', 'crm.get_contact'],
  ] as const) {
    const trigger = registry.getTriggerByEventName(eventName);
    assert.equal(trigger?.id, id);
    assert.equal(trigger?.refreshQueryId, refreshQueryId);
  }
  assert.deepEqual(BUILTIN_ESTATE_MANIFESTS.map(m => [m.appSlug, m.triggers.length, m.queries.length, m.actions.length]), [
    ['commerce', 7, 6, 2], ['subscriptions', 6, 5, 4], ['reviews', 5, 4, 2], ['campaigns', 5, 4, 5],
    ['convert', 5, 4, 3], ['helpdesk', 5, 3, 6], ['crm', 7, 8, 9],
  ]);
  for (const id of [
    'commerce_order_created', 'commerce_order_paid', 'commerce_order_fulfilled', 'subscriptions_billing_attempt_failed',
    'subscriptions_subscription_paused', 'subscriptions_subscription_cancelled', 'reviews_moderation_sla_breached',
    'reviews_moderation_flagged_day_3', 'reviews_review_published',
  ]) {
    assert.ok(BUILTIN_ESTATE_MANIFESTS.some(m => m.triggers.some(t => t.id === id)), id);
  }
});

test('new cross-estate actions carry bounded inputs, explicit side effects and default risk', () => {
  const registry = createEstateExtensionRegistry();
  const ticket = registry.getAction('helpdesk.create_ticket')!;
  assert.deepEqual([ticket.sideEffects, ticket.defaultRisk], ['non_idempotent', 'standard']);
  const ticketArgs = { external_ref: 'review:review_1', subject: 'Negative review', priority: 'high', queue_id: 'review_recovery' };
  assert.ok(matchesJsonSchema(ticketArgs, ticket.inputSchema));
  assert.ok(matchesJsonSchema({ ...ticketArgs, customer_id: 'customer_1', sla_tier: 'vip', note: 'x'.repeat(2000) }, ticket.inputSchema));
  for (const invalid of [{ priority: 'critical' }, { sla_tier: 'gold' }, { subject: '' }, { subject: 'x'.repeat(201) }, { note: 'x'.repeat(2001) }, { extra: 1 }]) {
    assert.equal(matchesJsonSchema({ ...ticketArgs, ...invalid }, ticket.inputSchema), false, JSON.stringify(invalid));
  }
  assert.ok(matchesJsonSchema({ ticket_id: 'ticket_1', status: 'open' }, ticket.outputSchema));
  assert.ok(matchesJsonSchema({ ...ticketArgs, external_ref: 'contract:' + 'x'.repeat(128) }, ticket.inputSchema));
  assert.equal(matchesJsonSchema({ ...ticketArgs, external_ref: 'x'.repeat(161) }, ticket.inputSchema), false);
  const ticketIfNoOpen = registry.getAction('helpdesk.create_ticket_if_no_open')!;
  assert.deepEqual([ticketIfNoOpen.sideEffects, ticketIfNoOpen.defaultRisk], ['idempotent', 'standard']);
  const ticketIfNoOpenArgs = { subject_ref: 'review:review_1', subject: 'Negative review', priority: 'high', queue_id: 'review_recovery' };
  assert.ok(matchesJsonSchema(ticketIfNoOpenArgs, ticketIfNoOpen.inputSchema));
  assert.ok(matchesJsonSchema({ ...ticketIfNoOpenArgs, customer_id: 'customer_1', sla_tier: 'priority', note: 'x'.repeat(2000) }, ticketIfNoOpen.inputSchema));
  assert.ok(matchesJsonSchema({ ...ticketIfNoOpenArgs, subject_ref: 'review:' + 'x'.repeat(128) }, ticketIfNoOpen.inputSchema));
  for (const invalid of [
    { subject_ref: '' }, { subject_ref: 'x'.repeat(161) }, { priority: 'critical' }, { sla_tier: 'gold' },
    { subject: '' }, { subject: 'x'.repeat(201) }, { note: 'x'.repeat(2001) }, { extra: 1 },
  ]) {
    assert.equal(matchesJsonSchema({ ...ticketIfNoOpenArgs, ...invalid }, ticketIfNoOpen.inputSchema), false, JSON.stringify(invalid));
  }
  assert.ok(matchesJsonSchema({ ticket_id: 'ticket_1', created: true, existing_open_ticket_id: null }, ticketIfNoOpen.outputSchema));
  assert.ok(matchesJsonSchema({ ticket_id: 'ticket_1', created: false, existing_open_ticket_id: 'ticket_1' }, ticketIfNoOpen.outputSchema));
  for (const invalid of [
    { ticket_id: '', created: true, existing_open_ticket_id: null },
    { ticket_id: 'ticket_1', created: 'yes', existing_open_ticket_id: null },
    { ticket_id: 'ticket_1', created: true },
    { ticket_id: 'ticket_1', created: true, existing_open_ticket_id: null, extra: 1 },
  ]) {
    assert.equal(matchesJsonSchema(invalid, ticketIfNoOpen.outputSchema), false, JSON.stringify(invalid));
  }
  const pause = registry.getAction('campaigns.pause_profile_promotions')!;
  assert.deepEqual([pause.sideEffects, pause.defaultRisk], ['idempotent', 'standard']);
  for (const pause_days of [1, 90]) assert.ok(matchesJsonSchema({ profile_id: 'customer:c1', reason: 'churn_risk', pause_days }, pause.inputSchema));
  for (const invalid of [{ pause_days: 0 }, { pause_days: 91 }, { pause_days: 1.5 }, { reason: 'other' }, { profile_id: '' }]) {
    assert.equal(matchesJsonSchema({ profile_id: 'customer:c1', reason: 'churn_risk', pause_days: 14, ...invalid }, pause.inputSchema), false, JSON.stringify(invalid));
  }
  const suppress = registry.getAction('campaigns.add_suppression_tag')!;
  assert.deepEqual([suppress.sideEffects, suppress.defaultRisk], ['idempotent', 'standard']);
  assert.ok(matchesJsonSchema({ profile_id: 'customer:c1', tag: 'open-review-escalation', reason: 'negative_review' }, suppress.inputSchema));
  for (const invalid of [{ tag: '' }, { tag: 'x'.repeat(65) }, { reason: 'other' }]) {
    assert.equal(matchesJsonSchema({ profile_id: 'customer:c1', tag: 't', reason: 'manual', ...invalid }, suppress.inputSchema), false, JSON.stringify(invalid));
  }
  const deal = registry.getAction('crm.upsert_deal')!;
  assert.deepEqual([deal.sideEffects, deal.defaultRisk], ['idempotent', 'standard']);
  const dealArgs = { external_id: 'conv:session_1', title: 'Checkout recovery', pipeline_slug: 'wholesale', stage_slug: 'qualified', amount_cents: 480000, currency: 'USD' };
  assert.ok(matchesJsonSchema(dealArgs, deal.inputSchema));
  for (const invalid of [{ amount_cents: -1 }, { external_id: '' }, { currency: 'USDX' }, { company_id: '' }, { owner_id: '' }, { extra: 1 }]) {
    assert.equal(matchesJsonSchema({ ...dealArgs, ...invalid }, deal.inputSchema), false, JSON.stringify(invalid));
  }
  const activity = registry.getAction('crm.log_activity')!;
  const activityArgs = { external_id: 'x'.repeat(128), object_slug: 'deal', record_id: 'x'.repeat(128), activity_type: 'note', body: 'b' };
  assert.ok(matchesJsonSchema(activityArgs, activity.inputSchema));
  for (const key of ['external_id', 'record_id']) {
    assert.equal(matchesJsonSchema({ ...activityArgs, [key]: 'x'.repeat(129) }, activity.inputSchema), false, key);
  }
  assert.ok(matchesJsonSchema({ id: 'x'.repeat(128), action: 'created' }, deal.outputSchema));
  assert.equal(matchesJsonSchema({ id: '', action: 'created' }, deal.outputSchema), false);
  assert.equal(matchesJsonSchema({ id: 'x'.repeat(129), action: 'created' }, deal.outputSchema), false);
  const descriptors = registry.exportConnectToolDescriptors();
  for (const [tool, schemaHash] of [
    ['campaigns_trigger_transactional', 'sha256:7330c78c5fc91223c600ead5a27b1b8b04f5d44fa99e7b2f572be6cf495877cd'],
    ['campaigns_enroll_journey', 'sha256:e10019171eeb45c34ece512085fc362e64e5f19c812f25e1b3f86faee4453ce9'],
    ['campaigns_get_profile_state', 'sha256:ef1fa0c9a9eddef7030e3cb00c928c222a0567ac31fc84acd4de54e9021dcbeb'],
    ['crm_log_activity', 'sha256:8b2d58dd55d90d2965a7b7cca570201995b3edb7c00ff16d4a6b4da0cafef307'],
    ['crm_get_account_health', 'sha256:5c72ef7f1d4730736e4a089d6ee11b2778363fd56da876603b458c401c1b98a2'],
    ['crm_upsert_deal', 'sha256:2f11b78193a0c4473c48ac30eb8ac24ce4e484b57ef78d5dd6b4c5ac655db088'],
    ['convert_get_visitor_funnel', 'sha256:ae28b9176e69017df08afca0c35db82487fd30a1d6da8fa1d9eb6585a8204afb'],
    ['subscriptions_get_contract_health', 'sha256:260171bf148e5e110a61eed33b2a55d5a0b2faab8310a8d68240500b84ddfaeb'],
    ['subscriptions_apply_retention_offer_if_unchanged', 'sha256:bd3af50284f109cf5810b3d969b73665279d7efb1789b345578d02a5d221edf2'],
    ['helpdesk_create_ticket_if_no_open', 'sha256:8af54420f55d07479b5a4a991d9db28cd04e17dd6702e1415cce5c760b557ebf'],
    ['reviews_get_review_state', 'sha256:90cada08a762f5804c08711e8cc906b30cee81bb102a4830179b2f982f7f7865'],
  ] as const) {
    assert.equal(descriptors[tool]?.schemaHash, schemaHash, tool);
  }
  const sla = registry.getQuery('helpdesk.get_ticket_sla')!;
  assert.ok(matchesJsonSchema({ ticket_id: 'contract:' + 'x'.repeat(128) }, sla.inputSchema));
  assert.ok(matchesJsonSchema({ ticket_id: 'x'.repeat(160) }, sla.inputSchema));
  assert.equal(matchesJsonSchema({ ticket_id: 'x'.repeat(161) }, sla.inputSchema), false);
  const funnel = registry.getQuery('convert.get_visitor_funnel')!;
  const session = { visitor_id: 'x'.repeat(112), session_id: 'x'.repeat(112) };
  assert.ok(matchesJsonSchema(session, funnel.inputSchema));
  for (const invalid of [{ visitor_id: 'x'.repeat(113) }, { session_id: 'x'.repeat(113) }, { session_id: '' }, { session_id: undefined }]) {
    assert.equal(matchesJsonSchema({ ...session, ...invalid }, funnel.inputSchema), false, JSON.stringify(invalid));
  }
  assert.ok(isObject(funnel.outputSchema.properties) && Array.isArray(funnel.outputSchema.required));
  assert.deepEqual(funnel.outputSchema.properties.session_id, { type: 'string', minLength: 1, maxLength: 112 });
  assert.ok(funnel.outputSchema.required.includes('session_id'));
  assert.deepEqual(funnel.outputSchema.properties.customer_id, { type: ['string', 'null'], maxLength: 112 });
  assert.ok(funnel.outputSchema.required.includes('customer_id'));
  const cancellation = registry.getTriggerByEventName('cancellation_requested')!;
  assert.ok(isObject(cancellation.propertiesSchema.properties) && Array.isArray(cancellation.propertiesSchema.required) && isObject(cancellation.samplePayload));
  assert.match(cancellation.description, /deterministic event_id/i);
  assert.match(cancellation.description, /cancellation_request_id/);
  assert.match(cancellation.description, /org_id:flow_slug:event_id/);
  assert.deepEqual(cancellation.propertiesSchema.properties.cancellation_request_id, { type: 'string', minLength: 1, maxLength: 128 });
  assert.ok(cancellation.propertiesSchema.required.includes('cancellation_request_id'));
  for (const invalid of ['', 'x'.repeat(129), null]) {
    assert.equal(matchesJsonSchema({ ...cancellation.samplePayload, cancellation_request_id: invalid }, cancellation.propertiesSchema), false, String(invalid));
  }
  const profileState = registry.getQuery('campaigns.get_profile_state')!;
  assert.ok(isObject(profileState.outputSchema.properties) && Array.isArray(profileState.outputSchema.required));
  assert.deepEqual(profileState.outputSchema.properties.profile_id, {
    type: 'string', description: 'Canonical Campaigns profile ID.', minLength: 1, maxLength: 128,
  });
  assert.deepEqual(profileState.outputSchema.properties.linked_customer_id, {
    type: ['string', 'null'],
    description: 'Canonical customer ID linked to this marketing profile, or null when no customer is linked.',
    maxLength: 128,
  });
  assert.ok(profileState.outputSchema.required.includes('linked_customer_id'));
  const validProfile = {
    profile_id: 'prof_9012',
    linked_customer_id: 'customer_555',
    subscription_status: 'subscribed',
    suppressed: false,
    promotions_paused: false,
    suppression_tags: [],
    active_journey_count: 0,
    updated_at: '2026-01-01T13:00:03Z',
  };
  assert.ok(matchesJsonSchema(validProfile, profileState.outputSchema));
  assert.ok(matchesJsonSchema({ ...validProfile, linked_customer_id: null }, profileState.outputSchema));
  const { linked_customer_id: _missingLinked, ...withoutLinked } = validProfile;
  for (const invalid of [
    { ...validProfile, profile_id: '' },
    { ...validProfile, profile_id: 'x'.repeat(129) },
    { ...validProfile, linked_customer_id: 'x'.repeat(129) },
    withoutLinked,
  ]) {
    assert.equal(matchesJsonSchema(invalid, profileState.outputSchema), false, JSON.stringify(invalid));
  }
  const nullableId = { type: ['string', 'null'], maxLength: 128 };
  for (const [queryId, fields] of [
    ['subscriptions.get_contract_health', ['active_cancellation_request_id', 'retention_offer_applied_for_request_id']],
    ['reviews.get_review_state', ['alert_id', 'open_ticket_id']],
  ] as const) {
    const output = registry.getQuery(queryId)!.outputSchema;
    assert.ok(isObject(output.properties) && Array.isArray(output.required), queryId);
    for (const field of fields) {
      assert.deepEqual(output.properties[field], nullableId, field);
      assert.ok(output.required.includes(field), field);
      for (const value of [null, 'x', 'x'.repeat(128)]) assert.ok(matchesJsonSchema(value, output.properties[field]), field);
      for (const value of ['x'.repeat(129), 7, undefined]) assert.equal(matchesJsonSchema(value, output.properties[field]), false, field);
    }
  }
  const health = registry.getQuery('crm.get_account_health')!;
  const state = { company_id: 'c1', owner_id: 'alice', health_status: 'at_risk', health_score: 41, tier: 'strategic', lifetime_value_cents: 1, open_deal_count: 0, open_task_count: 0, updated_at: '2026-01-01T12:00:00Z' };
  assert.ok(matchesJsonSchema(state, health.outputSchema));
  for (const invalid of [{ company_id: '' }, { owner_id: '' }, { health_score: 101 }, { health_status: 'unknown' }, { tier: 'vip' }, { updated_at: 'yesterday' }, { email: 'x' }]) {
    assert.equal(matchesJsonSchema({ ...state, ...invalid }, health.outputSchema), false, JSON.stringify(invalid));
  }
  const negative = registry.getTriggerByEventName('negative_review_received')!;
  assert.ok(isObject(negative.samplePayload));
  assert.equal(matchesJsonSchema({ ...negative.samplePayload, rating: 3 }, negative.propertiesSchema), false);
});

const mainToolDigests: ReadonlyArray<readonly [string, string]> = [
  ['campaigns_enroll_journey', 'sha256:e10019171eeb45c34ece512085fc362e64e5f19c812f25e1b3f86faee4453ce9'],
  ['campaigns_get_campaign', 'sha256:f0b307b42cb44e2892b5bc02fdb8640829914a4f8be0127ad278bc6edc489bad'],
  ['campaigns_get_segment_stats', 'sha256:d61e0ce1929cd08bb808a56cb32dc3ed74ebc355911ec530727e656ce0835beb'],
  ['campaigns_pause_campaign', 'sha256:58d2f4ab92e77e31fab76f72c1d7e6636288556780ee57807220c3efa4f5cc40'],
  ['campaigns_trigger_transactional', 'sha256:7330c78c5fc91223c600ead5a27b1b8b04f5d44fa99e7b2f572be6cf495877cd'],
  ['commerce_add_order_tag', 'sha256:39927eb135b3733d58e54648792f72c52ad988bf824277a27576d38d8ea8f574'],
  ['commerce_get_locations', 'sha256:8807135fed8c955539c224871137969753229223bae957f0867910d8ba5453bc'],
  ['commerce_get_order', 'sha256:976328e0a37258ca90ed1f211a5b0a6378e97c06c97f9fd80e30c38df53f8e7d'],
  ['commerce_get_orders', 'sha256:43abbd8e515d78f8a5778d3f8f6bf0b52a6a3bd1b970bffab33e46e4e395b393'],
  ['commerce_hold_fulfillment', 'sha256:496e4f3502609ca50729dd4604a758495f13f7b4c3cb356fc513cae13adf7e37'],
  ['convert_get_experiment', 'sha256:e98ae0a16ff09f5e31fd39987708e10a41909a4e90471142a1197a140e7b0ee9'],
  ['convert_get_metrics', 'sha256:669b9e9bd9ca383b2d4c1dc57172a58218208985693afb03f4c79b8fa83b4e7b'],
  ['convert_notify_owner', 'sha256:1c3ae2c269198c8375fdc096b2ebee63b020b7a016ce6a31d99b39322409460f'],
  ['convert_pause_experiment', 'sha256:942c77d5d2e6d8d766792180e55e40490ad1d04aa9091d56f2abf1cc8c333a20'],
  ['convert_promote_winner', 'sha256:aa880e39e6ae36b8b8f43e3d7d31dc1b1f03431e9258060a0398de9972b6bd56'],
  ['crm_associate_records', 'sha256:eb6cab7ccddd03beb4a8a4857b176e23272a9212628f603888ba470dd71f4468'],
  ['crm_create_task', 'sha256:821e17fecb8ba4150f09573ae0b5adc9eb64d3f654cda78f874dde0abac178ac'],
  ['crm_get_deal', 'sha256:d923f20567168cac9757fe64aa232e024aff3c9b9d414fb4de1f958678442ea7'],
  ['crm_issue_quote', 'sha256:4aaab34ecdbfbc0f372d1309b73c82b04a89bf642a0240590c7a0eb1219e50c7'],
  ['crm_list_activities', 'sha256:412a6de0142254be22e4abbf6461ac996ac8f122750bb1fb212b98a02e997e38'],
  ['crm_list_deals', 'sha256:d6e6dc6eb9ae3a8ab8d925af57e9768b906998cd94e4df5ea065dc1992438963'],
  ['crm_list_pipelines', 'sha256:c9d26ae5350feb3c849b5fe7772e40cb9f91ea500349e35198725211ccbf226d'],
  ['crm_log_activity', 'sha256:8b2d58dd55d90d2965a7b7cca570201995b3edb7c00ff16d4a6b4da0cafef307'],
  ['crm_move_deal_stage', 'sha256:16f3a526ea77fff46b3b15c2728eb0970d399003abe6418f855a680e215771be'],
  ['crm_route_inbound_lead', 'sha256:41da6a5f1623785505d2a88b5a8647e1aaea7f622399e92ddb5e761c6e304dd1'],
  ['crm_search_contacts', 'sha256:84319bbd095c16ee2dd8a7b9e9947b89963dd887f619f150b49c16d49ca8bbf1'],
  ['crm_upsert_company', 'sha256:db9ef20b1b1edc9fd6a968cd8a82a5aad9d5c44f9dccee97396a56f22519a498'],
  ['crm_upsert_contact', 'sha256:6cb83f38a51a593f92e6afa9dc1ed42abab346435d05764945b8afd11bf95b00'],
  ['helpdesk_add_internal_note', 'sha256:9f13c689c200f78b1d74846ea50c09b12ff3aa8caa1b96e98a73f77a9754fa13'],
  ['helpdesk_assign_queue', 'sha256:2733befd479b62e0ef366804a21484d6926aed0fdb0601db679de7dcaa083c01'],
  ['helpdesk_get_customer_history', 'sha256:fa88fa425ec8baace8625a3e5e449feb7a40baee8ededb0239ce71e537267a07'],
  ['helpdesk_get_ticket', 'sha256:bd1e7db82926e67408a5bdc80ecb3331521d3282a08bbc130c9bbeb2b9a511ff'],
  ['helpdesk_send_reply', 'sha256:b6affee57199164a08bee1ac2ecc05f7c9ad8ea558624d92ba610f5b92923f70'],
  ['helpdesk_tag_ticket', 'sha256:1c4e948be4f5313484150034c45220a807f70c3698dfd779293a10c2229a73d7'],
  ['reviews_get_pending_alerts', 'sha256:0cd844bfd8b76a55fde216a4469b6b91e8f1212dbfe48cf565f530f094020992'],
  ['reviews_get_product_summary', 'sha256:ce2b79dbb879eadc909fc9f82cf7a2fd93fe21ac82b2debab8ba04ed1e634f5a'],
  ['reviews_get_review', 'sha256:66b4790c33927eebe7f6a40fe170243826373f28642cc8ca12eabe6f69502550'],
  ['reviews_hide_review', 'sha256:d0eab87fa554e0b2c83e9037bcdb56be6b81d470f0b440d2c6e6d927b20b8fe6'],
  ['reviews_publish_review', 'sha256:73ed87cf672dbfa83dd0b9d19335f4645969918f6135b1482bf3a3625310717c'],
  ['subscriptions_apply_retention_offer', 'sha256:7f7fb3297042d1f6d936541d66a76b04d2e2af10bd57e2b12603f6cd7167b306'],
  ['subscriptions_get_contract', 'sha256:9f4ee8409ec1982619ff91737de5e6c77041a6401fa8518fbd376451a25c4d4f'],
  ['subscriptions_get_contracts', 'sha256:a763f50b2378575a4a4d5be9ccbc5813f0af43e21ca4ed5a8b571d900f31a5f8'],
  ['subscriptions_get_selling_plans', 'sha256:f36e7703c62c37e434685c20bc016d6fb4019485c488c5894828c7309d50a833'],
  ['subscriptions_retry_billing', 'sha256:f12106c26d08a600d078fb4c557aa3ff2226f2a9398c7f57d60faf9dc10c3976'],
  ['subscriptions_skip_next_charge', 'sha256:8ed25f560b7f2b391ddbc8726e004b344f197607298a4cd1096f74b9f5f80c2d'],
];

test('every tool published on main keeps its schema digest and only new tools are added', () => {
  const descriptors = createEstateExtensionRegistry().exportConnectToolDescriptors();
  assert.equal(mainToolDigests.length, 45);
  assert.equal(new Set(mainToolDigests.map(([name]) => name)).size, 45);
  for (const [name, schemaHash] of mainToolDigests) assert.equal(descriptors[name]?.schemaHash, schemaHash, name);
  const published = new Set(mainToolDigests.map(([name]) => name));
  const added = Object.keys(descriptors).filter(name => !published.has(name));
  assert.equal(added.length, 20);
  assert.ok(added.includes('subscriptions_apply_retention_offer_if_unchanged'));
  assert.ok(added.includes('subscriptions_get_contract_health'));
  assert.ok(added.includes('helpdesk_create_ticket_if_no_open'));
  assert.equal(descriptors.subscriptions_apply_retention_offer?.schemaHash, 'sha256:7f7fb3297042d1f6d936541d66a76b04d2e2af10bd57e2b12603f6cd7167b306');
});

test('the conditional retention offer requires all six atomic CAS preconditions and strict conflict reasons', () => {
  const registry = createEstateExtensionRegistry();
  const action = registry.getAction('subscriptions.apply_retention_offer_if_unchanged')!;
  assert.deepEqual([action.sideEffects, action.defaultRisk], ['non_idempotent', 'high']);
  const descriptor = registry.exportConnectToolDescriptors().subscriptions_apply_retention_offer_if_unchanged!;
  assert.equal(descriptor.kind, 'action');
  assert.equal(descriptor.annotations.readOnlyHint, false);
  assert.equal(descriptor.annotations.idempotentHint, false);
  assert.equal(descriptor.annotations.openWorldHint, true);
  const id = { type: 'string', minLength: 1, maxLength: 128 };
  assert.deepEqual(action.inputSchema, {
    type: 'object',
    properties: {
      contract_id: id,
      offer_code: { type: 'string', minLength: 1, maxLength: 64 },
      discount_percent: { type: 'integer', minimum: 1, maximum: 50 },
      expected_cancellation_request_id: id,
      expected_contract_revision: id,
      expected_customer_id: id,
      expected_amount_cents: { type: 'integer', minimum: 0 },
      expected_currency: { type: 'string', minLength: 3, maxLength: 3 },
      expected_next_billing_at: { type: ['string', 'null'], format: 'date-time' },
    },
    required: [
      'contract_id',
      'offer_code',
      'discount_percent',
      'expected_cancellation_request_id',
      'expected_contract_revision',
      'expected_customer_id',
      'expected_amount_cents',
      'expected_currency',
      'expected_next_billing_at',
    ],
    additionalProperties: false,
  });
  const args = {
    contract_id: 'contract_1',
    offer_code: 'save_15_pct',
    discount_percent: 15,
    expected_cancellation_request_id: 'cancel_req_1',
    expected_contract_revision: 'rev_1',
    expected_customer_id: 'customer_1',
    expected_amount_cents: 12000,
    expected_currency: 'USD',
    expected_next_billing_at: '2026-01-15T00:00:00Z',
  };
  assert.ok(matchesJsonSchema(args, action.inputSchema));
  assert.ok(matchesJsonSchema({ ...args, expected_next_billing_at: null }, action.inputSchema));
  for (const discount_percent of [1, 50]) assert.ok(matchesJsonSchema({ ...args, discount_percent }, action.inputSchema));
  for (const key of Object.keys(args)) {
    const missing = Object.fromEntries(Object.entries(args).filter(([name]) => name !== key));
    assert.equal(matchesJsonSchema(missing, action.inputSchema), false, key);
  }
  for (const invalid of [
    { discount_percent: 0 }, { discount_percent: 51 }, { discount_percent: 1.5 }, { expected_cancellation_request_id: '' },
    { expected_cancellation_request_id: null }, { expected_contract_revision: '' }, { expected_contract_revision: 'x'.repeat(129) },
    { expected_customer_id: '' }, { expected_customer_id: null }, { expected_amount_cents: -1 }, { expected_amount_cents: 12.5 },
    { expected_currency: 'US' }, { expected_currency: 'USDT' }, { expected_next_billing_at: 'not-a-date' },
    { offer_code: '' }, { offer_code: 'x'.repeat(65) }, { discount_cents: 1500 },
  ]) {
    assert.equal(matchesJsonSchema({ ...args, ...invalid }, action.inputSchema), false, JSON.stringify(invalid));
  }
  const conflictEnum = ['offer_already_applied_for_request', 'revision_mismatch', 'terms_changed', 'cancellation_inactive', null];
  assert.deepEqual(action.outputSchema, {
    type: 'object',
    properties: {
      applied: { type: 'boolean' },
      contract_id: id,
      cancellation_request_id: id,
      contract_revision: id,
      conflict_reason: { type: ['string', 'null'], enum: conflictEnum },
    },
    required: ['applied', 'contract_id', 'cancellation_request_id', 'contract_revision', 'conflict_reason'],
    additionalProperties: false,
  });
  assert.ok(matchesJsonSchema({ applied: true, contract_id: 'contract_1', cancellation_request_id: 'cancel_req_1', contract_revision: 'rev_2', conflict_reason: null }, action.outputSchema));
  for (const conflict_reason of conflictEnum.filter(v => v !== null)) {
    assert.ok(matchesJsonSchema({ applied: false, contract_id: 'contract_1', cancellation_request_id: 'cancel_req_1', contract_revision: 'rev_3', conflict_reason }, action.outputSchema), conflict_reason);
  }
  assert.equal(matchesJsonSchema({ applied: false, contract_id: 'contract_1', cancellation_request_id: 'cancel_req_1', contract_revision: 'rev_3', conflict_reason: 'other_reason' }, action.outputSchema), false);
  assert.equal(matchesJsonSchema({ applied: true, contract_id: 'contract_1', contract_revision: 'rev_2', conflict_reason: null }, action.outputSchema), false);
  const health = registry.getQuery('subscriptions.get_contract_health')!.outputSchema;
  assert.ok(isObject(health.properties) && Array.isArray(health.required));
  assert.deepEqual(health.properties.contract_revision, id);
  assert.deepEqual(health.properties.retention_offer_applied_for_request_id, { type: ['string', 'null'], maxLength: 128 });
  assert.ok(health.required.includes('contract_revision'));
  assert.ok(health.required.includes('retention_offer_applied_for_request_id'));
});

test('provider discovery excludes optional tools while existing authoring pins remain available', () => {
  const providers = createEstateExtensionRegistry('providers');
  const catalog = createEstateExtensionRegistry();
  for (const slug of ['crm', 'helpdesk']) {
    const base = providers.listManifests().find(m => m.appSlug === slug)!;
    const full = catalog.listManifests().find(m => m.appSlug === slug)!;
    assert.equal(base.version, '1.0.0');
    assert.equal(full.version, '1.1.0');
    for (const kind of ['queries', 'actions'] as const) {
      for (const tool of base[kind]) {
        assert.deepEqual(full[kind].find(t => t.id === tool.id), tool);
      }
    }
  }
  const provided = providers.exportConnectToolDescriptors();
  const optional = catalog.exportConnectToolDescriptors();
  for (const tool of ['crm_upsert_contact', 'crm_get_company', 'helpdesk_create_ticket', 'helpdesk_get_ticket_sla']) {
    assert.equal(provided[tool], undefined);
    assert.ok(optional[tool], tool);
  }
});
