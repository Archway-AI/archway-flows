import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateFlowDefinition } from '@archwayai/flows-config';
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
    ['experiment_significant', 'convert.get_experiment'],
    ['guardrail_breached', 'convert.get_experiment'],
    ['rollout_completed', 'convert.get_experiment'],
    ['ticket_created', 'helpdesk.get_ticket'],
    ['sla_breach_imminent', 'helpdesk.get_ticket'],
    ['vip_escalation', 'helpdesk.get_ticket'],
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
    ['convert.pause_experiment', 'idempotent', 'high'],
    ['convert.promote_winner', 'non_idempotent', 'high'],
    ['convert.notify_owner', 'non_idempotent', 'standard'],
    ['helpdesk.add_internal_note', 'non_idempotent', 'standard'],
    ['helpdesk.tag_ticket', 'idempotent', 'standard'],
    ['helpdesk.assign_queue', 'idempotent', 'standard'],
    ['helpdesk.send_reply', 'non_idempotent', 'high'],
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
  function inspect(schema: unknown, app: string): void {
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
          assert.ok(matchesJsonSchema('x'.repeat(128), property), key);
          assert.equal(matchesJsonSchema('x'.repeat(129), property), false, key);
        }
        inspect(property, app);
      }
    }
    inspect(schema.items, app);
  }
  for (const manifest of BUILTIN_ESTATE_MANIFESTS) {
    for (const trigger of manifest.triggers) inspect(trigger.propertiesSchema, manifest.appSlug);
    for (const tool of [...manifest.queries, ...manifest.actions]) {
      inspect(tool.inputSchema, manifest.appSlug);
      inspect(tool.outputSchema, manifest.appSlug);
    }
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
  assert.equal(registry.exportPaletteMetadata().triggers.length, 23);
  const tools = registry.exportConnectToolDescriptors();
  assert.equal(tools.commerce_get_order?.kind,'query');
  assert.equal(registry.exportKernelToolSchemas().commerce_get_order?.name,'commerce_get_order');
  const original = new ExtensionRegistry(); assert.equal(original.register(commerce).ok,true);
  const make = (): any => { const m:any=copy(commerce); m.appSlug='other'; for (const kind of ['triggers','queries','actions','pickers']) for (const x of m[kind]) x.id = 'other.' + x.id; for (const x of m.triggers) { x.eventName='other_'+x.eventName; x.refreshQueryId='other.'+x.refreshQueryId; } for (const x of m.pickers) x.queryId='other.'+x.queryId; for (const x of [...m.queries,...m.actions]) x.toolOrOperation='other_'+x.toolOrOperation; return m; };
  for (const mutate of [(m:any)=>m.triggers[0].id=commerce.triggers[0]!.id,(m:any)=>m.triggers[0].eventName=commerce.triggers[0]!.eventName,(m:any)=>{m.queries[0].id=commerce.queries[0]!.id;m.triggers[0].refreshQueryId=m.queries[0].id;},(m:any)=>m.actions[0].id=commerce.actions[0]!.id,(m:any)=>m.pickers[0].id=commerce.pickers[0]!.id,(m:any)=>m.actions[0].toolOrOperation=commerce.actions[0]!.toolOrOperation]) { const m=make(); mutate(m); assert.equal(original.register(m).ok,false); }
});

test('starter flows validate without warnings and pin estate schemas', () => {
  const tools=createEstateExtensionRegistry().exportConnectToolDescriptors();
  for (const name of ['commerce-unfulfilled-order-followup','subscriptions-dunning-escalation','reviews-sla-escalation']) {
    const flow=JSON.parse(readFileSync(new URL(`../../../examples/extensions/${name}.flow.json`,import.meta.url),'utf8'));
    assert.deepEqual(validateFlowDefinition(flow),{ok:true,findings:[]},name);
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
