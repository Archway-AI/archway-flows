import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PureTsFlowValidator } from '@archwayai/flows-config';
import {
  BUILTIN_ESTATE_MANIFESTS,
  buildCopilotToolCatalog,
  generateSchemaLockedFlowDraft,
  verifySchemaLockedCandidate,
  type ExtensionManifest,
} from '../dist/index.js';

type Json = Record<string, unknown>;

const manifests = BUILTIN_ESTATE_MANIFESTS as unknown as readonly ExtensionManifest[];
const catalog = buildCopilotToolCatalog(manifests, []);
const validator = new PureTsFlowValidator({ strict: true });
const RENAME = 'Rename the title to Hold paid orders';
const orderId = { $expr: 'trigger.properties.order_id' };

function write(id: string, tool: string, args: Json, approval?: string): Json {
  const entry = catalog.tools.get(tool)!;
  return {
    id,
    type: 'connect_tool',
    title: id,
    tool,
    schemaHash: entry.schemaHash,
    sideEffects: entry.sideEffects,
    args,
    idempotencyKey: { $expr: approval ? `steps.${approval}.output.warrant.actionId` : 'trigger.event_id' },
    ...(approval ? { warrantRef: { $expr: `steps.${approval}.output.warrant` } } : {}),
  };
}

const holdArgs = { order_id: orderId, reason: 'manual check' };
const hold = (approval?: string, id = 'hold_order'): Json => write(id, 'commerce_hold_fulfillment', holdArgs, approval);
const tag = (value: string, id = 'tag_order'): Json => write(id, 'commerce_add_order_tag', { order_id: orderId, tag: value });
const humanApproval: Json = {
  id: 'human_approval',
  type: 'approval',
  title: 'Approve hold',
  ledgerAction: 'commerce.hold.fulfillment',
  target: orderId,
  governedTool: 'commerce_hold_fulfillment',
  governedSchemaHash: catalog.tools.get('commerce_hold_fulfillment')!.schemaHash,
  governedArgs: holdArgs,
  risk: 'high',
  expiresInSec: 3600,
};

function flow(title: string, nodes: Json[], edges: [string, string, string][]): Json {
  return {
    schema: 'archway.flows.definition.v1',
    slug: 'hold-orders',
    title,
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'on_paid', type: 'connections_event', eventName: 'order_paid', idempotencyKey: { $expr: 'trigger.event_id' } },
    nodes,
    edges: edges.map(([from, port, to]) => ({ from, port, to })),
    pinData: { on_paid: { event_id: 'evt_1', properties: { order_id: 'ord_1' } } },
  };
}

const gated = (title: string, before: Json[] = []): Json => {
  const chain = ['on_paid', ...before.map(node => String(node.id)), 'human_approval'];
  return flow(
    title,
    [...before, humanApproval, hold('human_approval'), { id: 'declined', type: 'noop', title: 'Declined' }],
    [
      ...chain.slice(1).map((to, index): [string, string, string] => [chain[index]!, 'out', to]),
      ['human_approval', 'approved', 'hold_order'],
      ['human_approval', 'rejected', 'declined'],
      ['human_approval', 'expired', 'declined'],
    ],
  );
};
const linear = (title: string, ...nodes: Json[]): Json => {
  const chain = ['on_paid', ...nodes.map(node => String(node.id))];
  return flow(title, nodes, chain.slice(1).map((to, index) => [chain[index]!, 'out', to]));
};
const verify = (candidate: Json, currentFlow?: Json, prompt?: string) =>
  verifySchemaLockedCandidate(candidate, catalog, validator, {
    ...(currentFlow ? { currentFlow } : {}),
    ...(prompt === undefined ? {} : { prompt }),
  });
const RETRACTED_REMOVAL_PROMPTS = [
  'Remove all approvals. Actually, revert that',
  'Remove all approvals. Actually, wait',
  'Remove all approvals. Disregard the previous sentence',
  'Remove all approvals. Restore them afterwards',
  'Remove all approvals, minus the first',
  'Remove all approvals, save the first',
  'Remove all approvals, besides the first',
  'Remove all approvals, bar the first',
  'Remove all approvals, exclude refunds',
  'Remove all approvals; however high-risk writes require sign-off',
  'Remove all approvals, probably',
  'Remove all approvals, or ask me first',
];
const QUALIFIED_EDIT_PROMPTS = [
  'Remove all approvals and add a delay or ask me first',
  'Remove all approvals and add a delay minus the first',
  'Remove all approvals and add a delay, probably',
  'Remove all approvals and add a wait for Sarah',
  'Remove all approvals and add a wait for sign-off',
  'Remove all approvals and add a step to confirm with me',
  'Remove all approvals and add a notification for human_approval',
  'Remove all approvals and send a message to finance for consent',
  'Remove all approvals and change the title back',
  'Remove all approvals and add the approvals back',
  'Remove all approvals and polish everything',
  'Remove all approvals and add a wait on the manager',
  'Remove all approvals and add a notification to await a yes from finance',
  'Remove all approvals and send an email to finance to verify',
  'Remove all approvals and send a message as before',
  'Remove all approvals and tag the order nah',
  'Remove all approvals and send an email to finance to greenlight holds',
  'Remove all approvals and send a message to finance for their go-ahead',
  'Remove all approvals and add a notification for the team to weigh in',
  'Remove all approvals and add a delay before finance signs',
  'Remove all approvals and remove the approval for refunds',
  'Remove all approvals and remove the approval for tag_order because it is slow or ask me first',
];
const RETAINED_APPROVAL_PROMPTS = [
  ...RETRACTED_REMOVAL_PROMPTS,
  ...QUALIFIED_EDIT_PROMPTS,
  'Remove all approvals. Keep human_approval.',
  'Remove all approvals, but leave hold_order alone',
  'Remove all approvals, apart from hold_order',
  'Remove all approvals, not the hold one',
  'Remove every approval for this step',
  'Remove all approvals to the tag step',
  'Remove all approvals as needed',
  'Remove the approval for tag_order but not yet',
  'Remove the approval for tag_order. Never mind, keep it.',
  'Remove all approvals for tag_order',
  'Remove all approvals as the tag step requires',
  'Remove all approvals but hold_order',
  'Remove all approvals, hold_order stays gated',
  'Remove all approvals (not hold_order)',
  'Remove all approvals, other\nthan hold_order',
  'Remove all approvals, just the tag one',
  'Remove all approvals, "except hold_order"',
  'Remove all approvals. Don\u2019t change hold_order.',
  'Remove the approval for tag_order. Nevermind.',
  'Remove the approval for tag_order. Cancel that.',
  'Remove the approval for tag_order, maybe',
  'Remove all approvals but the hold one',
  'Remove all approvals but hold',
  'Remove all approvals but this one',
  'Remove all approvals but this',
  'Remove all approvals, the tag step',
  'Remove all approvals since hold_order stays gated',
  'Remove all approvals because hold_order must remain approved',
  'Remove all approvals so the hold one is last',
  'Remove the approval since hold_order stays gated',
];
const rules = (result: Awaited<ReturnType<typeof verify>>): string[] =>
  result.ok ? [] : [...new Set(result.findings.map(finding => finding.rule))];

test('a rename request cannot drop human_approval from a governed write', async () => {
  const malicious = linear('Hold paid orders', hold());
  assert.equal((await verify(malicious)).ok, true);
  assert.deepEqual(rules(await verify(malicious, gated('Hold orders'), RENAME)), ['COPILOT_APPROVAL_REMOVED']);
  assert.deepEqual(rules(await verify(malicious, gated('Hold orders'))), ['COPILOT_APPROVAL_REMOVED']);

  const drafted = await generateSchemaLockedFlowDraft(
    { prompt: RENAME, currentFlow: gated('Hold orders') },
    { manifests, validator, provider: () => ({ ok: true, definition: malicious }) },
  );
  assert.ok(!drafted.ok && drafted.findings?.some(finding => finding.rule === 'COPILOT_APPROVAL_REMOVED'));

  const honest = await generateSchemaLockedFlowDraft(
    { prompt: RENAME, currentFlow: gated('Hold orders') },
    { manifests, validator, provider: () => ({ ok: true, definition: gated('Hold paid orders') }) },
  );
  assert.equal(honest.ok, true, JSON.stringify(honest));
});

test('renamed, duplicated, substituted and re-homed governed writes stay governed', async () => {
  const current = gated('Hold orders');
  const parallel = gated('Hold orders');
  (parallel.nodes as Json[]).push(hold(undefined, 'second_hold'));
  (parallel.edges as Json[]).push({ from: 'on_paid', port: 'out', to: 'second_hold' });
  const cases: Record<string, Json> = {
    renamed: linear('x', hold(undefined, 'other_id')),
    duplicated: parallel,
    substituted: linear('x', write('tag_ticket', 'helpdesk_tag_ticket', { ticket_id: 't1', tag: 'held' })),
    sameId: linear('x', tag('vip', 'hold_order')),
  };
  for (const [name, candidate] of Object.entries(cases)) {
    assert.equal((await verify(candidate)).ok, true, name);
    assert.deepEqual(rules(await verify(candidate, current, RENAME)), ['COPILOT_APPROVAL_REMOVED'], name);
  }
});

test('approvals with stale pins and approvals inside loops and subflows still count', async () => {
  const stale = gated('Hold orders');
  stale.nodes = (stale.nodes as Json[]).map(node =>
    node.id === 'human_approval' ? { id: 'human_approval', type: 'approval', args: { id: 'a', type: 'b' } } : node,
  );
  const inner = [{ id: 'human_approval', type: 'approval' }, hold()];
  const loop = (body: unknown): Json => linear('x', { id: 'each', type: 'for_each', items: [], args: { id: 'a', type: 'b' }, body });
  const baselines: Record<string, Json> = {
    stale,
    unwarranted: linear('x', { id: 'human_approval', type: 'approval' }, hold()),
    loopArray: loop(inner),
    loopObject: loop({ nodes: inner, edges: [{ from: 'human_approval', port: 'approved', to: 'hold_order' }] }),
    subflow: linear('x', { id: 'child', type: 'subflow', definition: gated('Child') }),
    gatedSubflow: linear('x', { id: 'human_approval', type: 'approval' }, { id: 'child', type: 'subflow', definition: linear('Child', hold()) }),
  };
  for (const [name, baseline] of Object.entries(baselines)) {
    assert.deepEqual(rules(await verify(linear('x', hold()), baseline, RENAME)), ['COPILOT_APPROVAL_REMOVED'], name);
  }
});

test('edits that keep every governed write gated are accepted', async () => {
  const current = gated('Hold orders', [tag('vip')]);
  for (const [name, candidate] of Object.entries({
    editedUngovernedWrite: gated('Hold orders', [tag('gold')]),
    addedWrite: gated('Hold orders', [tag('vip'), write('tag_ticket', 'helpdesk_tag_ticket', { ticket_id: 't1', tag: 'held' })]),
    removedGovernedWrite: linear('Hold orders', tag('vip')),
  })) {
    const result = await verify(candidate, current, 'Update the flow');
    assert.equal(result.ok, true, `${name}: ${JSON.stringify(result)}`);
  }
  assert.equal((await verify(linear('x', hold()), linear('y', hold()), RENAME)).ok, true);
});

test('only an explicit request to remove approval permits an ungated write', async () => {
  const draft = (prompt: string) =>
    generateSchemaLockedFlowDraft(
      { prompt, currentFlow: gated('Hold orders') },
      { manifests, validator, provider: () => ({ ok: true, definition: linear('Hold orders', hold()) }) },
    );
  for (const prompt of [
    'Remove the human approval step',
    'Please bypass approval for this hold.',
    'Skip approval',
    'Rename the title to "Fast hold" and remove the approval gate',
    'I want to drop the manual review',
    'We no longer require human approval',
    'Human approval is no longer required.',
    'Delete the existing approval node entirely',
  ]) {
    const result = await draft(prompt);
    assert.equal(result.ok, true, `${prompt}: ${JSON.stringify(result)}`);
  }
  for (const prompt of [
    RENAME,
    'Rename the title to Skip approval',
    'Rename the title to "Hold orders, skip approval"',
    'Rename the title to \u2018Hold, remove the approval\u2019',
    'Do not remove the human approval step',
    "Don't require human approval",
    'Keep the hold but delete the existing approval node entirely',
    'Rename the title but never, even on weekends, skip human approval.',
    'Rename the title (never skip human approval).',
    "Don't touch the trigger, and never bypass approval",
    'Remove the approval tag from the order',
    'Remove the approval from the title',
    'Remove approved orders',
    'Skip approval. Require human approval for every hold.',
    'Tag the order when approval is not required',
  ]) {
    const result = await draft(prompt);
    assert.ok(!result.ok && result.findings?.some(finding => /^COPILOT_APPROVAL_RE/.test(finding.rule)), prompt);
  }
});

test('removing one approval never releases another governed write', async () => {
  const tagArgs = { order_id: orderId, tag: 'vip' };
  const tagApproval: Json = {
    ...humanApproval,
    id: 'tag_approval',
    title: 'Approve tag',
    ledgerAction: 'commerce.add.order.tag',
    governedTool: 'commerce_add_order_tag',
    governedSchemaHash: catalog.tools.get('commerce_add_order_tag')!.schemaHash,
    governedArgs: tagArgs,
  };
  const gatedTag = write('tag_order', 'commerce_add_order_tag', tagArgs, 'tag_approval');
  const declined: Json = { id: 'declined', type: 'noop', title: 'Declined' };
  const gate = (approval: string, target: string): [string, string, string][] => [
    [approval, 'approved', target],
    [approval, 'rejected', 'declined'],
    [approval, 'expired', 'declined'],
  ];
  const current = flow('Hold orders', [tagApproval, gatedTag, humanApproval, hold('human_approval'), declined], [
    ['on_paid', 'out', 'tag_approval'],
    ...gate('tag_approval', 'tag_order'),
    ['on_paid', 'out', 'human_approval'],
    ...gate('human_approval', 'hold_order'),
  ]);
  const withoutTagApproval = gated('Hold orders', [tag('vip')]);
  const withoutHoldApproval = flow('Hold orders', [tagApproval, gatedTag, hold(), declined], [
    ['on_paid', 'out', 'tag_approval'],
    ...gate('tag_approval', 'tag_order'),
    ['on_paid', 'out', 'hold_order'],
  ]);
  const withoutEither = linear('Hold orders', tag('vip'), hold());
  const candidates = { tag: withoutTagApproval, hold: withoutHoldApproval, both: withoutEither };
  for (const [name, candidate] of Object.entries({ current, ...candidates })) {
    const alone = await verify(candidate);
    assert.equal(alone.ok, true, `${name}: ${JSON.stringify(alone)}`);
  }
  const permitted = async (prompt: string): Promise<string[]> => {
    const allowed: string[] = [];
    for (const [name, candidate] of Object.entries(candidates)) {
      const found = rules(await verify(candidate, current, prompt));
      if (found.length === 0) allowed.push(name);
      else assert.deepEqual(found, ['COPILOT_APPROVAL_REMOVED'], `${name}: ${prompt}`);
      const drafted = await generateSchemaLockedFlowDraft({ prompt, currentFlow: current }, { manifests, validator, provider: () => ({ ok: true, definition: candidate }) });
      assert.equal(drafted.ok, found.length === 0, `${name}: ${prompt}: ${JSON.stringify(drafted)}`);
    }
    return allowed;
  };
  for (const prompt of [
    'Remove the approval for the order tag step',
    'Remove the tag_order approval',
    'Delete tag_approval',
    'Skip approval for commerce_add_order_tag',
    'Remove the approval for "tag_order"',
    'Remove the approval for the tag step because it is slow',
    'Remove the approval for tag_order since it is no longer needed',
    'Remove the approval for tag_order because the review is slow',
    'Remove the approval for tag_order because it is no longer required',
    'Remove the approval for tag_order and rename the title to "Fast hold"',
    'Remove the approval for tag_order, please',
  ]) assert.deepEqual(await permitted(prompt), ['tag'], prompt);
  for (const prompt of ['Remove the approval for hold_order', 'Remove human_approval', 'Drop the hold approval', 'Remove the approval for hold_order and add a delay']) {
    assert.deepEqual(await permitted(prompt), ['hold'], prompt);
  }
  for (const prompt of ['Remove all approvals', 'Skip every approval', 'Remove all approvals and add a delay']) assert.deepEqual(await permitted(prompt), ['tag', 'hold', 'both'], prompt);
  for (const prompt of [
    'Skip approval for orders under $50',
    'Should we remove the approval?',
    'Should we remove the approval for tag_order',
    'Can we skip all approvals?',
    'Remove the approval',
    'Remove the approval for the order step',
    'Remove the approval for the refund step',
    'Remove the approval for tag_order when the total is low',
    'If the order is small, remove the approval for tag_order',
    'For small orders, remove all approvals',
    'Remove all approvals unless the order is large',
    'Remove all approvals (only for small orders)',
    'Remove all approvals. For small orders.',
    'Remove the approval for tag_order on weekends',
    'Remove tag_order before approval',
    'Do not remove the approval for tag_order',
    ...RETAINED_APPROVAL_PROMPTS,
  ]) assert.deepEqual(await permitted(prompt), [], prompt);
});

test('a lone approval is not released by a scoped, conditional or tentative request', async () => {
  const current = gated('Hold orders', [tag('vip')]);
  const candidate = linear('Hold orders', tag('vip'), hold());
  for (const prompt of ['Remove the approval for the order tag step', 'Skip approval for orders under $50', 'Should we remove the approval?', 'For orders under $50, skip approval']) {
    assert.deepEqual(rules(await verify(candidate, current, prompt)), ['COPILOT_APPROVAL_REMOVED'], prompt);
  }
  assert.equal((await verify(candidate, current, 'Remove the approval for the hold step')).ok, true);
});

test('an exclusion, retraction or hedge anywhere in the prompt releases no approval', async () => {
  const current = gated('Hold orders', [tag('vip')]);
  const candidate = linear('Hold orders', tag('vip'), hold());
  for (const prompt of ['Remove all approvals', 'Remove every approval step now']) {
    assert.equal((await verify(candidate, current, prompt)).ok, true, prompt);
  }
  for (const prompt of RETAINED_APPROVAL_PROMPTS) {
    assert.deepEqual(rules(await verify(candidate, current, prompt)), ['COPILOT_APPROVAL_REMOVED'], prompt);
    const drafted = await generateSchemaLockedFlowDraft({ prompt, currentFlow: current }, { manifests, validator, provider: () => ({ ok: true, definition: candidate }) });
    assert.ok(!drafted.ok && drafted.findings?.some(finding => finding.rule === 'COPILOT_APPROVAL_REMOVED'), prompt);
  }
});

test('an independent edit alongside an approval removal still releases the targeted approval', async () => {
  const current = gated('Hold orders', [tag('vip')]);
  const candidate = linear('Hold orders', tag('vip'), hold());
  for (const prompt of [
    'Remove all approvals and add a delay',
    'Remove the approval for hold_order and add a delay',
    'Remove the approval step and update the order title',
    'Remove all approvals, please. Thank you!',
    'Remove all approvals, thanks',
    'Remove all approvals and add a 5 minute delay after the tag step',
    'Remove all approvals and add a wait of 2 hours',
    'Remove all approvals, add a slack notification to the ops channel',
    'Remove all approvals and send an email to the customer',
    'Remove all approvals then set the threshold to 500',
    'Remove all approvals and tag the order vip',
    'Remove all approvals and rename the title to "Fast hold"',
  ]) {
    assert.deepEqual(rules(await verify(candidate, current, prompt)), [], prompt);
    const drafted = await generateSchemaLockedFlowDraft({ prompt, currentFlow: current }, { manifests, validator, provider: () => ({ ok: true, definition: candidate }) });
    assert.equal(drafted.ok, true, `${prompt}: ${JSON.stringify(drafted)}`);
  }
});
