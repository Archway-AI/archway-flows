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
    "Don't require human approval",
    'Human approval is no longer required.',
    'Keep the hold but delete the existing approval node entirely',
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
