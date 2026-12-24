import { readFileSync } from 'node:fs';
import { canonicalizeJson, simulateFlowDryRun, WEBHOOK_PROVIDERS } from '@archwayai/flows-config';
import { describe, expect, it } from 'vitest';
import { computeVisibleCenterX, HOST_THEME_ATTRIBUTES, isCanvasDeleteTarget, measureSidePanelOverlap, NODE_ADD_HANDLE_EXTENT, readAncestorColorMode, resolveCanvasColorMode, resolveDeleteKeyCode, resolveEdgePathClass, resolveSelectionSync } from '../../components/FlowCanvas';
import { isCanvasKey } from '../../components/FlowNodeCard';
import { resolveWorkspaceConnectTools } from '../../components/FlowsStudioWorkspace';
import { createApiDataSource, FlowsApiClient } from '../api-client';
import { categoryName } from '../app-names';
import { computeAutoLayout, estimateNodeHeight, insertNodeIntoFlow, isValidPortConnection, listOpenOutputPorts, reactFlowToFlow, resolveNonOverlappingPosition, roundCoordinate, type StudioGraphNode } from '../graph';
import {
  createTemplateCopy,
  describeFlowTrigger,
  filterDirectoryEntries,
  filterTemplates,
  nextTemplateCopySlug,
  normalizeDirectoryTab,
  summarizeDirectory,
} from '../overview';
import {
  buildNodePalette,
  buildPaletteTaxonomy,
  classifyPaletteItem,
  describePaletteItemSource,
  filterNodePalette,
  isImeComposingKeyEvent,
  isTriggerPaletteItem,
  nextPickerIndex,
  paletteAppLabel,
  resolvePaletteAppSlug,
  resolvePickerEscape,
  resolvePickerItems,
  resolvePickerOpener,
  searchPaletteItems,
} from '../palette';
import { createHistory, pushHistory, redoHistory, undoHistory } from '../history';
import {
  adoptPersistedPinState,
  adoptSavedPinState,
  applyLocalPin,
  applyPinSyncWrites,
  commitLocalPin,
  findStaleHttpPinIds,
  listOrphanPinIds,
  planPinSync,
  pruneOrphanPins,
  readServerPinStore,
  reconcileServerPins,
  reportPinPersistence,
  writeServerPinEntry,
} from '../pin-sync';
import { createStandaloneDataSource, listAllStudioTemplates } from '../standalone-catalog';
import { nextTabIndex } from '../tabs';
import {
  buildCanvasPathView,
  buildTestPathContext,
  canPinFromSource,
  capturePinTargetIdentity,
  capturePinWriteGuard,
  computeDefinitionSignature,
  computeStepTestSignature,
  derivePersistedPinState,
  dryRunMatchesDraft,
  formatStepDuration,
  formatStepOutput,
  historicalRunMatchesDraft,
  invalidatePersistedSync,
  isDryRunStale,
  isEdgeOnPath,
  latestStepByNode,
  mutateServerThenReload,
  needsSaveBeforeDryRun,
  pinConfirmationVisible,
  pinFeedbackKey,
  pinRefusalMessage,
  pinValueKey,
  pinWriteStillValid,
  resolveNodePathState,
  planDryRun,
  planStepTest,
  recordPinIdentity,
  resolvePinnedIdentities,
  resolveSelectedStep,
  resolveStepPorts,
  resolveStepTestView,
  resolveTestResultsView,
  resolveWorkspaceShortcut,
  runStepTest,
  shouldHandleWorkspaceShortcut,
  shouldHighlightRunPath,
  shouldSaveBeforeDryRun,
  shouldSyncPinsBeforeDryRun,
  STEP_TEST_UNSAVED_VIEW_MESSAGE,
  STEP_TEST_UNSYNCED_PINS_MESSAGE,
  withPersistedPins,
  type TestPathContext,
} from '../test-path';
import type { PaletteItem, SingleStepSimulationResult, StudioDataSource, StudioFlow, StudioObservedSchemas, StudioRunStep } from '../types';
import { captureNodeObservationIdentity, isNodePinEligible, mergeLocalObservedSchemas, pruneSuppressedFlowPins } from '../upstream-schema';

const palette = buildNodePalette(undefined, resolveWorkspaceConnectTools());

function themedElement(attrs: Record<string, string>, classes: string[] = [], parent: Element | null = null): Element {
  return {
    getAttribute: (name: string) => attrs[name] ?? null,
    classList: { contains: (name: string) => classes.includes(name) },
    parentElement: parent,
  } as unknown as Element;
}
const taxonomy = buildPaletteTaxonomy(palette);
const byId = (id: string) => taxonomy.find(entry => entry.id === id)!;
const coreItem = (type: string) => palette.find(item => item.id.startsWith(`core:${type}:`))!;

function sampleFlow(): StudioFlow {
  return {
    schema: 'archway.flows.definition.v1',
    slug: 'sample',
    title: 'Sample',
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'check', type: 'branch', condition: { op: 'exists', path: 'trigger.properties', value: true } },
      { id: 'done', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'check' },
      { from: 'check', port: 'true', to: 'done' },
    ],
  };
}

describe('palette taxonomy', () => {
  it('builds exactly seven top-level categories in the drawer order', () => {
    expect(taxonomy.map(entry => entry.id)).toEqual(['ai', 'apps', 'data', 'flow', 'core', 'human', 'triggers']);
    expect(taxonomy.map(entry => entry.title)).toEqual([
      'AI',
      'Action in an app',
      'Data transformation',
      'Flow',
      'Core',
      'Human review',
      'Triggers',
    ]);
    for (const entry of taxonomy) {
      expect(entry.description.length).toBeGreaterThan(10);
      expect(entry.count).toBe(entry.items.length);
    }
  });

  it('places every palette item in exactly one category without losing any', () => {
    const total = taxonomy.reduce((sum, entry) => sum + entry.count, 0);
    expect(total).toBe(palette.length);
    const seen = new Set(taxonomy.flatMap(entry => entry.items.map(item => item.id)));
    expect(seen.size).toBe(palette.length);
  });

  it('routes core node types to the expected categories', () => {
    expect(classifyPaletteItem(coreItem('agent'))).toBe('ai');
    expect(classifyPaletteItem(coreItem('approval'))).toBe('human');
    for (const type of ['transform', 'split_out', 'aggregate', 'sort', 'limit', 'dedupe', 'compare_datasets']) {
      expect(classifyPaletteItem(coreItem(type))).toBe('data');
    }
    for (const type of ['branch', 'switch', 'merge', 'wait', 'hold_until', 'for_each', 'parallel', 'stop_and_error']) {
      expect(classifyPaletteItem(coreItem(type))).toBe('flow');
    }
    for (const type of ['code', 'http_request', 'respond_to_webhook', 'cli', 'noop']) {
      expect(classifyPaletteItem(coreItem(type))).toBe('core');
    }
    expect(byId('flow').items.some(item => item.id === 'core:subflow:Control flow')).toBe(true);
    expect(byId('triggers').items.some(item => item.id === 'core:subflow:Triggers')).toBe(true);
  });

  it('drills Action in an app into per-app groups with Archway apps first and small leaf lists', () => {
    const apps = byId('apps');
    expect(apps.items.length).toBeGreaterThan(50);
    expect(apps.groups.slice(0, 7).map(group => group.title)).toEqual([
      'Archway Commerce',
      'Archway Subscriptions',
      'Archway Reviews',
      'Archway Campaigns',
      'Archway Convert',
      'Archway Help Desk',
      'Archway CRM',
    ]);
    const shopify = apps.groups.find(group => group.appSlug === 'shopify')!;
    expect(shopify.title).toBe('Shopify');
    expect(shopify.items.map(item => item.toolName).sort()).toEqual(['shopify_add_order_tag', 'shopify_get_order', 'shopify_list_orders']);
    for (const title of ['Stripe', 'Slack', 'Gorgias', 'Zendesk', 'Klaviyo', 'HubSpot', 'Google Sheets', 'Postgres', 'Airtable']) {
      expect(apps.groups.some(group => group.title === title)).toBe(true);
    }
    for (const group of apps.groups) {
      expect(group.items.length).toBeGreaterThan(0);
      expect(group.items.length).toBeLessThanOrEqual(25);
    }
    expect(apps.groups.reduce((sum, group) => sum + group.items.length, 0)).toBe(apps.count);
  });

  it('groups discovered live Connect tools without an app slug by tool prefix', () => {
    const live: PaletteItem = {
      id: 'connect:acme_widgets_create',
      title: 'acme_widgets_create',
      category: 'Connect tools',
      type: 'connect_tool',
      toolName: 'acme_widgets_create',
    };
    expect(resolvePaletteAppSlug(live)).toBe('acme');
    expect(paletteAppLabel('acme')).toBe('Acme');
    const group = buildPaletteTaxonomy([live]).find(entry => entry.id === 'apps')!.groups[0]!;
    expect(group).toMatchObject({ id: 'app:acme', title: 'Acme', appSlug: 'acme' });
    expect(resolvePaletteAppSlug({ ...live, toolName: 'google_sheets_append_row' })).toBe('google_sheets');
  });

  it('drills Triggers into core triggers, webhook providers, and per-app event groups', () => {
    const triggers = byId('triggers');
    const [core, providers, ...events] = triggers.groups;
    expect(core!.title).toBe('Core triggers');
    expect(core!.items.map(item => item.type)).toEqual(
      expect.arrayContaining(['manual', 'webhook', 'schedule', 'poll', 'form', 'chat', 'mcp_tool']),
    );
    expect(providers!.title).toBe('Webhook providers');
    expect(providers!.items).toHaveLength(WEBHOOK_PROVIDERS.filter(provider => provider.id !== 'archway').length);
    expect(events.length).toBeGreaterThan(0);
    expect(events[0]!.title).toBe('Archway Commerce events');
    for (const group of events) {
      expect(group.items.every(item => item.type === 'connections_event')).toBe(true);
    }
    expect(triggers.groups.reduce((sum, group) => sum + group.items.length, 0)).toBe(triggers.count);
  });
});

describe('palette search', () => {
  it('returns nothing for a blank query so the drawer shows categories', () => {
    expect(searchPaletteItems(palette, '')).toEqual([]);
    expect(searchPaletteItems(palette, '   ')).toEqual([]);
  });

  it('searches across every category and tags results with app or category badges', () => {
    const shopify = searchPaletteItems(palette, 'shopify');
    expect(shopify.some(result => result.item.type === 'connect_tool' && result.badge === 'Shopify')).toBe(true);
    expect(shopify.some(result => result.item.category === 'Triggers')).toBe(true);
    const branch = searchPaletteItems(palette, 'branch');
    expect(branch.find(result => result.item.type === 'branch')?.badge).toBe('Flow');
    const commerce = searchPaletteItems(palette, 'archway commerce');
    expect(commerce.length).toBeGreaterThan(0);
    expect(commerce.every(result => result.badge === 'Archway Commerce')).toBe(true);
  });

  it('labels webhook providers and core items with readable sources', () => {
    const provider = palette.find(item => item.id.startsWith('webhook-provider:'))!;
    expect(describePaletteItemSource(provider)).toBe('Webhook');
    expect(describePaletteItemSource(coreItem('approval'))).toBe('Human review');
  });

  it('keeps filterNodePalette backward compatible', () => {
    expect(filterNodePalette(palette).length).toBe(palette.length);
    expect(filterNodePalette(palette, '', 'Triggers').every(item => item.category === 'Triggers')).toBe(true);
  });
});

describe('contextual node insertion', () => {
  it('lists only open, non-error output ports', () => {
    const flow = sampleFlow();
    expect(listOpenOutputPorts(flow, 'check', ['true', 'false', 'error'])).toEqual(['false']);
    expect(listOpenOutputPorts(flow, 'done', ['out', 'error'])).toEqual(['out']);
  });

  it('connects the new node from the pending source and positions it to the right', () => {
    const flow = sampleFlow();
    const before = computeAutoLayout(flow);
    const result = insertNodeIntoFlow(flow, { id: 'notify', type: 'noop' }, { source: { nodeId: 'done', port: 'out' } });
    expect(result.connected).toBe(true);
    expect(result.flow.edges).toContainEqual({ from: 'done', port: 'out', to: 'notify' });
    expect(result.flow.nodes.map(node => node.id)).toEqual(['check', 'done', 'notify']);
    const positions = result.flow.ui?.positions as Record<string, { x: number; y: number }>;
    expect(positions.notify).toEqual({ x: before.done!.x + 380, y: before.done!.y });
    expect(positions.done).toEqual(before.done);
  });

  it('moves the new node down when the slot to the right is taken', () => {
    const flow = sampleFlow();
    const result = insertNodeIntoFlow(flow, { id: 'other', type: 'noop' }, { source: { nodeId: 'check', port: 'false' } });
    const positions = result.flow.ui?.positions as Record<string, { x: number; y: number }>;
    expect(result.connected).toBe(true);
    expect(positions.other!.x).toBe(positions.done!.x);
    expect(positions.other!.y).toBeGreaterThanOrEqual(positions.done!.y + 120);
  });

  it('adds an unconnected node when the pending source is invalid', () => {
    const flow = sampleFlow();
    const result = insertNodeIntoFlow(flow, { id: 'x', type: 'noop' }, { source: { nodeId: 'missing', port: 'out' } });
    expect(result.connected).toBe(false);
    expect(result.flow.edges).toEqual(flow.edges);
    expect(result.flow.ui).toBeUndefined();
  });

  it('uses an explicit drop position when given', () => {
    const result = insertNodeIntoFlow(sampleFlow(), { id: 'dropped', type: 'noop' }, { position: { x: 100.6, y: 40.2 } });
    expect(result.connected).toBe(false);
    expect((result.flow.ui?.positions as Record<string, unknown>).dropped).toEqual({ x: 101, y: 40 });
  });
});

describe('overview helpers', () => {
  const entries = [
    { flow: { ...sampleFlow(), slug: 'paid-orders', title: 'Paid orders' }, status: 'active' },
    { flow: { ...sampleFlow(), slug: 'refunds', title: 'Refund triage', description: 'Stripe disputes' }, status: 'draft' },
    { flow: { ...sampleFlow(), slug: 'old', title: 'Old flow' }, status: 'inactive' },
  ];

  it('normalizes the URL tab parameter', () => {
    expect(normalizeDirectoryTab('templates')).toBe('templates');
    expect(normalizeDirectoryTab(null)).toBe('workflows');
    expect(normalizeDirectoryTab('bogus')).toBe('workflows');
  });

  it('summarizes KPI counts from flow summaries and templates', () => {
    expect(summarizeDirectory(entries, 19)).toEqual({ total: 3, active: 1, drafts: 1, templates: 19 });
    expect(summarizeDirectory([], 0)).toEqual({ total: 0, active: 0, drafts: 0, templates: 0 });
  });

  it('filters flows by text and status', () => {
    expect(filterDirectoryEntries(entries, 'stripe', '').map(entry => entry.flow.slug)).toEqual(['refunds']);
    expect(filterDirectoryEntries(entries, '', 'active').map(entry => entry.flow.slug)).toEqual(['paid-orders']);
    expect(filterDirectoryEntries(entries, '  ', '')).toHaveLength(3);
  });

  it('filters templates by category and app', () => {
    const templates = listAllStudioTemplates();
    expect(filterTemplates(templates, '', '')).toHaveLength(templates.length);
    const first = templates[0]!;
    const category = categoryName(first.category);
    const inCategory = filterTemplates(templates, category, '');
    expect(inCategory.length).toBeGreaterThan(0);
    expect(inCategory.every(template => categoryName(template.category) === category)).toBe(true);
    const app = first.apps[0]!;
    expect(filterTemplates(templates, '', app).every(template => template.apps.includes(app))).toBe(true);
  });

  it('describes triggers for flow cards', () => {
    expect(describeFlowTrigger(sampleFlow())).toBe('manual');
    expect(describeFlowTrigger({ ...sampleFlow(), trigger: { id: 'start', type: 'webhook', provider: 'stripe' } })).toBe('stripe webhook');
    expect(describeFlowTrigger({ ...sampleFlow(), trigger: { id: 'start', type: 'connections_event', eventName: 'order_paid' } })).toBe('order_paid');
  });

  it('allocates unique template copy slugs', () => {
    expect(nextTemplateCopySlug('welcome', new Set())).toBe('welcome-copy');
    expect(nextTemplateCopySlug('welcome', new Set(['welcome-copy', 'welcome-copy-2']))).toBe('welcome-copy-3');
  });
});

describe('test run path', () => {
  const steps = latestStepByNode([
    { nodeId: 'check', status: 'failed', attempt: 1 },
    { nodeId: 'check', status: 'succeeded', attempt: 2 },
    { nodeId: 'yes', status: 'skipped' },
    { nodeId: 'broken', status: 'failed' },
    { nodeId: 'later', status: 'pending' },
  ]);

  it('keeps the latest attempt per node', () => {
    expect(steps.get('check')?.status).toBe('succeeded');
  });

  it('classifies executed, failed and unreached nodes', () => {
    expect(resolveNodePathState(steps.get('yes'))).toBe('on-path');
    expect(resolveNodePathState({ nodeId: 'run', status: 'running' })).toBe('on-path');
    expect(resolveNodePathState(steps.get('broken'))).toBe('failed');
    expect(resolveNodePathState(steps.get('later'))).toBe('not-reached');
    expect(resolveNodePathState(steps.get('no'))).toBe('not-reached');
  });

  it('marks the trigger on path whenever a run has executed, even without a trigger step', () => {
    expect(resolveNodePathState(undefined, { isTrigger: true, hasRun: true })).toBe('on-path');
    expect(resolveNodePathState(undefined, { isTrigger: true, hasRun: false })).toBe('not-reached');
    expect(resolveNodePathState(undefined, { isTrigger: false, hasRun: true })).toBe('not-reached');
  });

  it('formats step output as indented JSON', () => {
    expect(formatStepOutput({ ok: true })).toBe('{\n  "ok": true\n}');
    expect(formatStepOutput(undefined)).toBe('');
  });

  it('shows a duration only when the step recorded one', () => {
    expect(formatStepDuration({ durationMs: 42 })).toBe('42 ms');
    expect(formatStepDuration({ durationMs: 0 })).toBe('0 ms');
    expect(formatStepDuration({})).toBeNull();
    expect(formatStepDuration(undefined)).toBeNull();
    expect(formatStepDuration({ durationMs: Number.NaN })).toBeNull();
  });
});

describe('test run edge routing from simulator traces', () => {
  async function simulate(flow: StudioFlow, triggerPayload: unknown = { n: 1 }): Promise<{ trace: StudioRunStep[]; context: TestPathContext }> {
    const result = await simulateFlowDryRun(
      { ...flow, tenant: { connectProfileSlug: 'default' } },
      { strictKernelExpr: true, triggerPayload },
    );
    expect(result.validation?.ok ?? true).toBe(true);
    const trace: StudioRunStep[] = result.steps.map(step => ({ ...step }));
    return {
      trace,
      context: {
        stepsByNode: latestStepByNode(trace),
        triggerId: flow.trigger.id,
        hasRun: trace.length > 0,
        nodesById: new Map(flow.nodes.map(node => [node.id, node])),
      },
    };
  }

  const convergingBranch = (): StudioFlow => ({
    schema: 'archway.flows.definition.v1',
    slug: 'converge',
    title: 'Converge',
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'check', type: 'branch', condition: { op: 'gte', path: 'trigger.n', value: 1 } },
      { id: 'done', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'check' },
      { from: 'check', port: 'true', to: 'done' },
      { from: 'check', port: 'false', to: 'done' },
    ],
  });

  it('lights the trigger and its outgoing edge without a synthetic trigger step', async () => {
    const { trace, context } = await simulate(convergingBranch());
    expect(trace.some(step => step.nodeId === 'start')).toBe(false);
    expect(resolveNodePathState(context.stepsByNode.get('start'), { isTrigger: true, hasRun: context.hasRun })).toBe('on-path');
    expect(isEdgeOnPath(context, { source: 'start', target: 'check', port: 'out' })).toBe(true);
  });

  it('lights only the taken branch port when both ports converge on the same target', async () => {
    for (const value of [true, false]) {
      const { trace, context } = await simulate(convergingBranch(), { n: value ? 1 : 0 });
      expect(trace.find(step => step.nodeId === 'check')?.output).toEqual({ result: value });
      expect(isEdgeOnPath(context, { source: 'check', target: 'done', port: 'true' })).toBe(value);
      expect(isEdgeOnPath(context, { source: 'check', target: 'done', port: 'false' })).toBe(!value);
    }
  });

  it('lights only the chosen switch case', async () => {
    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'switcher',
      title: 'Switcher',
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        { id: 'route', type: 'switch', cases: [{ port: 'big', condition: { op: 'gte', path: 'trigger.n', value: 1 } }] },
        { id: 'done', type: 'noop' },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'route' },
        { from: 'route', port: 'big', to: 'done' },
        { from: 'route', port: 'default', to: 'done' },
      ],
    };
    const { trace, context } = await simulate(flow);
    expect(trace.find(step => step.nodeId === 'route')?.output).toMatchObject({ port: 'big' });
    expect(isEdgeOnPath(context, { source: 'route', target: 'done', port: 'big' })).toBe(true);
    expect(isEdgeOnPath(context, { source: 'route', target: 'done', port: 'default' })).toBe(false);
  });

  it('lights only the error route out of a failed step', async () => {
    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'fails',
      title: 'Fails',
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        { id: 'boom', type: 'stop_and_error', message: 'nope', onError: { strategy: 'route' } },
        { id: 'next', type: 'noop' },
        { id: 'recover', type: 'noop' },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'boom' },
        { from: 'boom', port: 'out', to: 'next' },
        { from: 'boom', port: 'error', to: 'recover' },
      ],
    };
    const { trace, context } = await simulate(flow);
    expect(trace.find(step => step.nodeId === 'boom')?.status).toBe('failed');
    expect(isEdgeOnPath(context, { source: 'boom', target: 'recover', port: 'error' })).toBe(true);
    expect(isEdgeOnPath(context, { source: 'boom', target: 'next', port: 'out' })).toBe(false);
  });

  it('keeps normal outgoing edges dark when a failed step routed to error even if their target ran', () => {
    const context: TestPathContext = {
      stepsByNode: latestStepByNode([
        { nodeId: 'boom', status: 'failed' },
        { nodeId: 'shared', status: 'succeeded' },
      ]),
      triggerId: 'start',
      hasRun: true,
      nodesById: new Map([['boom', { id: 'boom', type: 'code', onError: { strategy: 'route' } }]]),
    };
    expect(isEdgeOnPath(context, { source: 'boom', target: 'shared', port: 'out' })).toBe(false);
    expect(isEdgeOnPath(context, { source: 'boom', target: 'shared', port: 'error' })).toBe(true);
  });

  it('lights non-error edges into reached targets for ordinary steps', () => {
    const context: TestPathContext = {
      stepsByNode: latestStepByNode([
        { nodeId: 'a', status: 'succeeded', output: { port: 'ignored' } },
        { nodeId: 'b', status: 'skipped' },
      ]),
      triggerId: 'start',
      hasRun: true,
      nodesById: new Map([['a', { id: 'a', type: 'http_request' }]]),
    };
    expect(isEdgeOnPath(context, { source: 'a', target: 'b', port: 'out' })).toBe(true);
    expect(isEdgeOnPath(context, { source: 'a', target: 'b', port: 'error' })).toBe(false);
    expect(isEdgeOnPath(context, { source: 'a', target: 'missing', port: 'out' })).toBe(false);
    expect(isEdgeOnPath({ ...context, hasRun: false }, { source: 'start', target: 'a', port: 'out' })).toBe(false);
  });
});

describe('contextual picker excludes triggers', () => {
  const contextual = resolvePickerItems(palette, true);

  it('drops the Triggers category from the category view', () => {
    expect(contextual.some(isTriggerPaletteItem)).toBe(false);
    expect(buildPaletteTaxonomy(contextual).find(entry => entry.id === 'triggers')?.count ?? 0).toBe(0);
    expect(buildPaletteTaxonomy(contextual).find(entry => entry.id === 'flow')?.count).toBe(byId('flow').count);
    expect(resolvePickerItems(palette, false)).toBe(palette);
  });

  it('drops triggers from search results', () => {
    expect(searchPaletteItems(palette, 'shopify').some(result => isTriggerPaletteItem(result.item))).toBe(true);
    expect(searchPaletteItems(contextual, 'shopify').some(result => isTriggerPaletteItem(result.item))).toBe(false);
    expect(searchPaletteItems(contextual, 'webhook').some(result => isTriggerPaletteItem(result.item))).toBe(false);
    expect(searchPaletteItems(contextual, 'shopify').length).toBeGreaterThan(0);
  });
});

describe('picker keyboard navigation', () => {
  it('moves down from the search box into rows and wraps', () => {
    expect(nextPickerIndex(-1, 1, 3)).toBe(0);
    expect(nextPickerIndex(0, 1, 3)).toBe(1);
    expect(nextPickerIndex(2, 1, 3)).toBe(0);
  });

  it('moves up from the first row back to the search box and from the search box to the last row', () => {
    expect(nextPickerIndex(0, -1, 3)).toBe(-1);
    expect(nextPickerIndex(2, -1, 3)).toBe(1);
    expect(nextPickerIndex(-1, -1, 3)).toBe(2);
  });

  it('stays on the search box when there are no rows', () => {
    expect(nextPickerIndex(-1, 1, 0)).toBe(-1);
    expect(nextPickerIndex(4, -1, 0)).toBe(-1);
  });

  it('clears search, steps back a level, then closes on Escape', () => {
    expect(resolvePickerEscape({ searching: true, depth: 2 })).toBe('clear-search');
    expect(resolvePickerEscape({ searching: false, depth: 2 })).toBe('back');
    expect(resolvePickerEscape({ searching: false, depth: 1 })).toBe('back');
    expect(resolvePickerEscape({ searching: false, depth: 0 })).toBe('close');
  });
});

describe('collision resolution at extreme coordinates', () => {
  it('terminates with finite coordinates for y = 1e20', () => {
    const result = resolveNonOverlappingPosition({ x: 0, y: 1e20 }, [{ x: 0, y: 1e20 }]);
    expect(Number.isFinite(result.x)).toBe(true);
    expect(Number.isFinite(result.y)).toBe(true);
  });

  it('falls back to a finite position for non-finite input', () => {
    const result = resolveNonOverlappingPosition({ x: Number.NaN, y: Number.POSITIVE_INFINITY }, []);
    expect(result).toEqual({ x: 0, y: 0 });
  });

  it('bounds the search when every slot below is taken', () => {
    const taken = Array.from({ length: 500 }, (_, index) => ({ x: 0, y: index * 140 }));
    const result = resolveNonOverlappingPosition({ x: 0, y: 0 }, taken);
    expect(Number.isFinite(result.y)).toBe(true);
    expect(result.y).toBeLessThanOrEqual(64 * 2 * (180 + 40));
    expect(result.y).toBeLessThan(499 * 140);
  });

  it('inserts after a node imported at y = 1e20 without hanging', () => {
    const flow: StudioFlow = {
      ...sampleFlow(),
      ui: { positions: { start: { x: 0, y: 1e20 }, check: { x: 380, y: 1e20 }, done: { x: 760, y: 1e20 } } },
    };
    const result = insertNodeIntoFlow(flow, { id: 'next', type: 'noop' }, { source: { nodeId: 'done', port: 'out' } });
    const position = (result.flow.ui?.positions as Record<string, { x: number; y: number }>).next!;
    expect(Number.isFinite(position.x)).toBe(true);
    expect(Number.isFinite(position.y)).toBe(true);
  });
});

describe('template copies never reuse an existing flow', () => {
  it('retries with a fresh slug on 409 and never writes a version to the conflicting slug', async () => {
    const calls: { method: string; path: string; body?: unknown }[] = [];
    const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path: url.pathname, body });
      const json = (status: number, payload: unknown) =>
        new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
      if (method === 'GET' && url.pathname === '/v1/flows') return json(200, { flows: [] });
      if (method === 'POST' && url.pathname === '/v1/flows') {
        return (body as { slug: string }).slug === `${templateSlug}-copy`
          ? json(409, { code: 'FLOW_EXISTS', message: 'Flow already exists' })
          : json(201, { slug: (body as { slug: string }).slug });
      }
      if (method === 'POST' && url.pathname.endsWith('/versions')) return json(201, { id: 'ver_1' });
      return json(404, { error: 'not found' });
    };
    const templateSlug = listAllStudioTemplates()[0]!.slug;
    const ds = createApiDataSource(new FlowsApiClient({ baseUrl: 'http://127.0.0.1:4101', fetch: fetcher }));
    const created = await createTemplateCopy(templateSlug, [], newSlug => ds.createFlowFromTemplate!(templateSlug, newSlug, 'Copy'));
    expect(created.slug).toBe(`${templateSlug}-copy-2`);
    const versionWrites = calls.filter(call => call.method === 'POST' && call.path.endsWith('/versions'));
    expect(versionWrites.map(call => call.path)).toEqual([`/v1/flows/${templateSlug}-copy-2/versions`]);
    expect(calls.filter(call => call.method === 'POST' && call.path === '/v1/flows').map(call => (call.body as { slug: string }).slug)).toEqual([
      `${templateSlug}-copy`,
      `${templateSlug}-copy-2`,
    ]);
  });

  it('reports a 409 from the standalone source instead of overwriting', async () => {
    const ds = createStandaloneDataSource();
    const templateSlug = (await ds.listTemplates!())[0]!.slug;
    await ds.createFlowFromTemplate!(templateSlug, 'taken-slug', 'First');
    await expect(ds.createFlowFromTemplate!(templateSlug, 'taken-slug', 'Second')).rejects.toMatchObject({ status: 409 });
    const copy = await createTemplateCopy('taken', ['taken-copy'], newSlug => ds.createFlowFromTemplate!(templateSlug, newSlug, 'Third'));
    expect(copy.slug).toBe('taken-copy-2');
  });

  it('gives up after a bounded number of conflicts', async () => {
    let attempts = 0;
    const conflict = () => {
      attempts += 1;
      return Promise.reject(Object.assign(new Error('exists'), { status: 409 }));
    };
    await expect(createTemplateCopy('loop', [], conflict, 3)).rejects.toThrow('Unable to allocate a unique slug');
    expect(attempts).toBe(3);
  });

  it('rethrows non-conflict errors immediately', async () => {
    await expect(createTemplateCopy('loop', [], () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
  });
});

describe('editor layout and canvas theme CSS', () => {
  const css = readFileSync(new URL('../../studio.css', import.meta.url), 'utf8');

  it('locks the editor to the viewport so only panels scroll', () => {
    expect(css).toMatch(/^\.studio-workspace \{[^}]*height: calc\(100dvh - 3\.5rem\);[^}]*max-height: calc\(100dvh - 3\.5rem\);[^}]*overflow: hidden;/m);
    expect(css).toMatch(/\.studio-workbench \{[^}]*flex: 1;[^}]*min-height: 0;[^}]*overflow: hidden;/);
    expect(css).toMatch(/\.studio-picker-body \{[^}]*min-height: 0;[^}]*overflow-y: auto;/);
    expect(css).toMatch(/\.aui-frame:has\(\.studio-frame-body > \.studio-workspace\) \{[^}]*overflow: hidden;/);
  });

  it('binds React Flow colors to Archway tokens instead of light-dark defaults', () => {
    for (const binding of [
      '--xy-background-color: var(--studio-canvas-bg);',
      '--xy-background-pattern-color: var(--studio-canvas-dot);',
      '--xy-background-pattern-dots-color-default: var(--studio-canvas-dot);',
      '--xy-node-background-color: var(--studio-node-bg);',
      '--xy-node-color: var(--ds-foreground);',
      '--xy-controls-button-background-color: var(--studio-panel);',
      '--xy-controls-button-color: var(--ds-foreground);',
      '--xy-controls-button-border-color: var(--ds-line);',
    ]) {
      expect(css).toContain(binding);
    }
  });

  it('styles the floating inspector, path highlight and branch pills', () => {
    expect(css).toMatch(/\.studio-inspector\.is-floating \{[^}]*border-radius: var\(--ds-radius-lg\);[^}]*overflow: hidden;/);
    expect(css).toMatch(/\.studio-inspector-body \{[^}]*min-height: 0;[^}]*overflow-y: auto;/);
    expect(css).toMatch(/\.studio-flow-node\.is-on-path \{[^}]*border-color: var\(--studio-accent\);/);
    expect(css).toMatch(/\.studio-flow-node\.is-path-failed \{[^}]*border-color: var\(--studio-status-error\);/);
    expect(css).toContain('.studio-branch-pill.is-true');
    expect(css).toContain('.studio-branch-pill.is-false');
  });

  it('keeps the inspector close button visible next to long node ids', () => {
    expect(css).toMatch(/\.studio-inspector-title \{[^}]*min-width: 0;/);
    expect(css).toMatch(/\.studio-inspector-node-id \{[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;/);
    expect(css).toMatch(/\.studio-inspector-close \{[^}]*flex-shrink: 0;/);
  });

  it('docks side panels below the stage on narrow screens instead of covering it', () => {
    const narrow = css.slice(css.indexOf('@media (max-width: 48rem)'));
    expect(narrow).toMatch(/\.studio-workbench \{[^}]*flex-direction: column;/);
    expect(narrow).toMatch(/\.studio-workbench > \.studio-inspector\.is-floating \{[^}]*position: static;[^}]*max-height: 55%;/);
  });

  it('anchors the Test workflow button inside the canvas so it rides above the dry-run dock', () => {
    expect(css).toMatch(/\.studio-canvas \{[^}]*position: relative;/);
    const canvas = readFileSync(new URL('../../components/FlowCanvas.tsx', import.meta.url), 'utf8');
    expect(canvas).toContain('color="var(--studio-canvas-dot)"');
    expect(canvas).toMatch(/<\/ReactFlow>\s*\{overlay\}\s*<\/div>/);
  });
});

describe('round 2 review regressions', () => {
  const loopFlow = (): StudioFlow => ({
    schema: 'archway.flows.definition.v1',
    slug: 'loop-branch',
    title: 'Loop branch',
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'each', type: 'for_each', items: [{ n: 0 }, { n: 1 }] },
      { id: 'check', type: 'branch', condition: { op: 'gte', path: 'loop.item.n', value: 1 } },
      { id: 'yes', type: 'noop' },
      { id: 'no', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'each' },
      { from: 'each', port: 'item', to: 'check' },
      { from: 'check', port: 'true', to: 'yes' },
      { from: 'check', port: 'false', to: 'no' },
    ],
  });

  async function simulateLoop(): Promise<StudioRunStep[]> {
    const flow = loopFlow();
    const result = await simulateFlowDryRun(
      { ...flow, tenant: { connectProfileSlug: 'default' } },
      { strictKernelExpr: true, triggerPayload: {} },
    );
    expect(result.error).toBeUndefined();
    return result.steps.map(step => ({ ...step }));
  }

  it('resolves the selected loop iteration instead of the final one', async () => {
    const trace = await simulateLoop();
    const checks = trace.map((step, index) => ({ step, index })).filter(entry => entry.step.nodeId === 'check');
    expect(checks.map(entry => entry.step.output)).toEqual([{ result: false }, { result: true }]);
    expect(resolveSelectedStep(trace, 'check', checks[0]!.index)?.output).toEqual({ result: false });
    expect(resolveSelectedStep(trace, 'check', null)?.output).toEqual({ result: true });
    expect(resolveSelectedStep(trace, 'yes', checks[0]!.index)?.nodeId).toBe('yes');
    expect(resolveSelectedStep(trace, '', checks[0]!.index)).toBeUndefined();
  });

  it('lights every branch port a loop took across iterations', async () => {
    const flow = loopFlow();
    const trace = await simulateLoop();
    const context = buildTestPathContext({
      steps: trace,
      triggerId: flow.trigger.id,
      nodesById: new Map(flow.nodes.map(node => [node.id, node])),
    });
    expect(isEdgeOnPath(context, { source: 'check', target: 'no', port: 'false' })).toBe(true);
    expect(isEdgeOnPath(context, { source: 'check', target: 'yes', port: 'true' })).toBe(true);
    expect(isEdgeOnPath(context, { source: 'each', target: 'check', port: 'item' })).toBe(true);
  });

  it('only lights simulator continuation ports out of a failed step with onError continue', () => {
    const nodesById = new Map([
      ['check', { id: 'check', type: 'branch', onError: { strategy: 'continue' } }],
      ['each', { id: 'each', type: 'for_each', onError: { strategy: 'continue' } }],
    ]);
    const context = buildTestPathContext({
      steps: [
        { nodeId: 'check', status: 'failed' },
        { nodeId: 'yes', status: 'succeeded' },
        { nodeId: 'next', status: 'succeeded' },
        { nodeId: 'each', status: 'failed' },
        { nodeId: 'after', status: 'succeeded' },
      ],
      triggerId: 'start',
      nodesById,
    });
    expect(isEdgeOnPath(context, { source: 'check', target: 'yes', port: 'true' })).toBe(false);
    expect(isEdgeOnPath(context, { source: 'check', target: 'yes', port: 'false' })).toBe(false);
    expect(isEdgeOnPath(context, { source: 'check', target: 'next', port: 'out' })).toBe(true);
    expect(isEdgeOnPath(context, { source: 'check', target: 'next', port: 'error' })).toBe(false);
    expect(isEdgeOnPath(context, { source: 'each', target: 'after', port: 'after_loop' })).toBe(true);
    expect(isEdgeOnPath(context, { source: 'each', target: 'after', port: 'done' })).toBe(true);
    expect(isEdgeOnPath(context, { source: 'each', target: 'body', port: 'item' })).toBe(false);
  });

  it('suppresses path highlighting for historical runs on a different or dirty draft', () => {
    const base = { historical: true, dirty: false, runStepsSource: 'recorded', runVersionId: 'v1', currentVersionId: 'v1', dryRunMatchesDraft: false };
    expect(shouldHighlightRunPath(base)).toBe(true);
    expect(shouldHighlightRunPath({ ...base, dirty: true })).toBe(false);
    expect(shouldHighlightRunPath({ ...base, currentVersionId: 'v2' })).toBe(false);
    expect(shouldHighlightRunPath({ ...base, runVersionId: undefined })).toBe(false);
    expect(shouldHighlightRunPath({ ...base, historical: false, dirty: true, runVersionId: undefined, dryRunMatchesDraft: true })).toBe(true);
    expect(shouldHighlightRunPath({ ...base, historical: false, dryRunMatchesDraft: false })).toBe(false);
  });

  it('styles path edges with classes so selection and focus strokes stay visible', () => {
    expect(resolveEdgePathClass(true)).toBe('studio-edge-on-path');
    expect(resolveEdgePathClass(false)).toBe('studio-edge-dimmed');
    const canvas = readFileSync(new URL('../../components/FlowCanvas.tsx', import.meta.url), 'utf8');
    expect(canvas).not.toMatch(/stroke:\s*'var\(/);
    expect(canvas).toContain('setCenter(');
    expect(canvas).toContain('focusNodeRequest');
    const css = readFileSync(new URL('../../studio.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.react-flow__edge\.studio-edge-on-path:not\(\.selected\):not\(:focus-visible\) \.react-flow__edge-path \{/);
    expect(css).toMatch(/\.react-flow__edge\.selected \.react-flow__edge-path,\s*\.studio-canvas \.react-flow__edge:focus-visible \.react-flow__edge-path \{[^}]*stroke: var\(--studio-node-selected\);[^}]*stroke-width: 3;/);
  });

  it('keeps the shared mobile action bar clearance under the editor', () => {
    const css = readFileSync(new URL('../../studio.css', import.meta.url), 'utf8');
    const desktop = css.slice(css.indexOf('@media (min-width: 48.0625rem) {'));
    expect(desktop).toMatch(/^@media \(min-width: 48\.0625rem\) \{\s*\.aui-frame:has\(\.studio-frame-body > \.studio-workspace\) \.aui-frame__main \{\s*padding: 0;/);
    const mobile = css.slice(css.indexOf('@media (max-width: 48rem) {'));
    expect(mobile).toMatch(/\.aui-frame__main \{\s*padding-top: 0;\s*padding-right: 0;\s*padding-left: 0;\s*\}/);
    expect(mobile).toMatch(/\.aui-frame\[data-page='detail'\]:has\(\.aui-frame__actions\):has\(\.studio-frame-body > \.studio-workspace\) \.aui-frame__main \{\s*padding-bottom: 10rem;/);
    expect(mobile).toMatch(/\.studio-frame-body > \.studio-workspace \{\s*overflow-y: auto;/);
    const unscoped = css.match(/\.aui-frame:has\(\.studio-frame-body > \.studio-workspace\) \.aui-frame__main \{[^}]*\}/)![0];
    expect(unscoped).not.toContain('padding');
  });

  it('omits the empty Triggers category from the contextual picker', () => {
    const contextualTaxonomy = buildPaletteTaxonomy(resolvePickerItems(palette, true), { excludeTriggers: true });
    expect(contextualTaxonomy.some(entry => entry.id === 'triggers')).toBe(false);
    expect(contextualTaxonomy.every(entry => entry.count > 0)).toBe(true);
    expect(buildPaletteTaxonomy(palette, { excludeTriggers: true }).some(entry => entry.id === 'triggers')).toBe(false);
    expect(buildPaletteTaxonomy(palette).some(entry => entry.id === 'triggers')).toBe(true);
  });

  it('scopes picker Escape handling to the picker container', () => {
    const source = readFileSync(new URL('../../components/NodePalette.tsx', import.meta.url), 'utf8');
    expect(source).not.toContain("window.addEventListener('keydown'");
    expect(source).toMatch(/onKeyDown=\{handleKeyDown\}/);
    expect(source).toMatch(/event\.key === 'Escape'[\s\S]*event\.defaultPrevented/);
  });

  it('moves tab selection with arrow, Home and End keys', () => {
    expect(nextTabIndex(0, 'ArrowRight', 2)).toBe(1);
    expect(nextTabIndex(1, 'ArrowRight', 2)).toBe(0);
    expect(nextTabIndex(0, 'ArrowLeft', 2)).toBe(1);
    expect(nextTabIndex(1, 'Home', 2)).toBe(0);
    expect(nextTabIndex(0, 'End', 2)).toBe(1);
    expect(nextTabIndex(0, 'Enter', 2)).toBeNull();
    expect(nextTabIndex(0, 'ArrowRight', 0)).toBeNull();
    for (const file of ['../../components/NodeInspector.tsx', '../../app/_components/AutomationsPage.tsx']) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8');
      expect(source).toContain('handleTablistKeyDown(');
      expect(source).toMatch(/tabIndex=\{[^}]*\? 0 : -1\}/);
      expect(source).toMatch(/role="tabpanel"[\s\S]*aria-labelledby=/);
      expect(source).toMatch(/aria-controls=/);
    }
  });
});

describe('round 3 review regressions', () => {
  const switchCases = Array.from({ length: 10 }, (_, index) => ({ port: `case_${index}`, condition: { op: 'eq', path: 'trigger.n', value: index } }));

  const branchFlow = (): StudioFlow => ({
    schema: 'archway.flows.definition.v1',
    slug: 'converge',
    title: 'Converge',
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'check', type: 'branch', condition: { op: 'gte', path: 'trigger.n', value: 1 } },
      { id: 'done', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'check' },
      { from: 'check', port: 'true', to: 'done' },
      { from: 'check', port: 'false', to: 'done' },
    ],
  });

  it('stamps test results with the simulated definition and blocks highlighting and pinning once the draft differs', () => {
    const simulated = branchFlow();
    const simulatedSignature = computeDefinitionSignature(simulated);
    expect(dryRunMatchesDraft(simulatedSignature, computeDefinitionSignature(structuredClone(simulated)))).toBe(true);
    expect(dryRunMatchesDraft(simulatedSignature, computeDefinitionSignature({ ...simulated, ui: { positions: { done: { x: 9, y: 9 } } }, pinData: { done: { ok: true } } }))).toBe(true);
    const edited: StudioFlow = {
      ...simulated,
      nodes: [{ id: 'check', type: 'branch', condition: { op: 'gte', path: 'trigger.n', value: 5 } }, simulated.nodes[1]!],
    };
    const editedSignature = computeDefinitionSignature(edited);
    expect(dryRunMatchesDraft(simulatedSignature, editedSignature)).toBe(false);
    expect(dryRunMatchesDraft(undefined, editedSignature)).toBe(false);
    expect(shouldHighlightRunPath({ historical: false, dirty: true, runStepsSource: 'recorded', runVersionId: undefined, currentVersionId: undefined, dryRunMatchesDraft: false })).toBe(false);
    const steps: StudioRunStep[] = [
      { nodeId: 'check', type: 'branch', status: 'succeeded', output: { result: true } },
      { nodeId: 'done', type: 'noop', status: 'succeeded', output: {} },
    ];
    const stale = buildCanvasPathView({ steps, flow: edited, highlightPath: dryRunMatchesDraft(simulatedSignature, editedSignature) });
    expect(stale.active).toBe(false);
    expect(stale.nodeDecoration('done')).toEqual({ step: undefined, pathState: undefined });
    expect(stale.edgeOnPath({ source: 'check', target: 'done', port: 'true' })).toBeUndefined();
    const workspace = readFileSync(new URL('../../components/FlowsStudioWorkspace.tsx', import.meta.url), 'utf8');
    expect(workspace).toContain('setDryRunDefinitionSig(simulatedDefinitionSignature)');
    expect(workspace).toContain('testSteps={dryRunMatchesDraft ? (dryRun?.steps ?? []) : []}');
    expect(workspace).toContain('testRunActive={dryRunMatchesDraft}');
    expect(workspace).toContain('testRunStale={isDryRunStale(Boolean(dryRun), dryRunMatchesDraft)}');
    expect(workspace).toContain('onPinOutput={editable && dryRunMatchesDraft ? pinDryRunStepOutput : undefined}');
    const inspector = readFileSync(new URL('../../components/NodeInspector.tsx', import.meta.url), 'utf8');
    expect(inspector).toContain('Workflow changed since last test');
  });

  it('never saves a new draft version when testing an unchanged workflow', () => {
    expect(shouldSaveBeforeDryRun(false, true)).toBe(false);
    expect(shouldSaveBeforeDryRun(false, false)).toBe(false);
    expect(shouldSaveBeforeDryRun(true, true)).toBe(true);
    expect(shouldSaveBeforeDryRun(true, false)).toBe(false);
    expect(planDryRun(false, true)).toBe('simulate-persisted');
    expect(planDryRun(false, false)).toBe('simulate-persisted');
    expect(planDryRun(true, true)).toBe('save-then-simulate');
    expect(planDryRun(true, false)).toBe('blocked-unsaved-view');
    const workspace = readFileSync(new URL('../../components/FlowsStudioWorkspace.tsx', import.meta.url), 'utf8');
    expect(workspace).toMatch(/if \(plan === 'save-then-simulate'\) \{\s*const savedForDryRun = await dataSource\.saveDraft/);
    expect(workspace.match(/dataSource\.saveDraft\(flowForDryRun\)/g)).toHaveLength(1);
    const directory = readFileSync(new URL('../../app/_components/AutomationsPage.tsx', import.meta.url), 'utf8');
    expect(directory).toContain('className="studio-flow-card" href={`/flows/${encodeURIComponent(flow.slug)}`}');
  });

  it('keeps the selected node and inspector drafts mounted while the picker is open', () => {
    const workspace = readFileSync(new URL('../../components/FlowsStudioWorkspace.tsx', import.meta.url), 'utf8');
    const openPicker = workspace.slice(workspace.indexOf('const openPicker = useCallback('), workspace.indexOf('const tabRef = useRef(tab);'));
    expect(openPicker).toContain('setPickerOpen(true)');
    expect(openPicker).not.toContain('updateSelectedNode');
    expect(openPicker).not.toContain('setSelectedNodeId');
    const closePicker = workspace.slice(workspace.indexOf('const closePicker = useCallback('), workspace.indexOf('const openPicker = useCallback('));
    expect(closePicker).not.toContain('updateSelectedNode');
    expect(workspace).toMatch(/<NodeInspector\s+hidden=\{showPicker\}/);
    const inspector = readFileSync(new URL('../../components/NodeInspector.tsx', import.meta.url), 'utf8');
    expect(inspector).toContain('aria-label="Node inspector" hidden={hidden}');
    const css = readFileSync(new URL('../../studio.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.studio-workbench > \.studio-panel\[hidden\] \{\s*display: none;/);
  });

  it('leaves both converging branch edges dark when the branch output is missing or truncated', () => {
    const flow = branchFlow();
    const nodesById = new Map(flow.nodes.map(node => [node.id, node]));
    for (const output of [undefined, null, {}, { truncated: true, preview: '{"res' }]) {
      const context = buildTestPathContext({
        steps: [
          { nodeId: 'check', type: 'branch', status: 'succeeded', output, ...(output && 'truncated' in output ? { outputTruncated: true } : {}) },
          { nodeId: 'done', type: 'noop', status: 'succeeded', output: {} },
        ],
        triggerId: 'start',
        nodesById,
      });
      expect(isEdgeOnPath(context, { source: 'check', target: 'done', port: 'true' })).toBe(false);
      expect(isEdgeOnPath(context, { source: 'check', target: 'done', port: 'false' })).toBe(false);
      expect(isEdgeOnPath(context, { source: 'start', target: 'check', port: 'out' })).toBe(true);
    }
    const switchFlow: StudioFlow = {
      ...flow,
      nodes: [{ id: 'route', type: 'switch', cases: switchCases.slice(0, 2) }, { id: 'done', type: 'noop' }],
      edges: [
        { from: 'route', port: 'case_0', to: 'done' },
        { from: 'route', port: 'default', to: 'done' },
      ],
    };
    const switchContext = buildTestPathContext({
      steps: [
        { nodeId: 'route', type: 'switch', status: 'succeeded', output: { truncated: true } },
        { nodeId: 'done', type: 'noop', status: 'succeeded', output: {} },
      ],
      triggerId: 'start',
      nodesById: new Map(switchFlow.nodes.map(node => [node.id, node])),
    });
    expect(isEdgeOnPath(switchContext, { source: 'route', target: 'done', port: 'case_0' })).toBe(false);
    expect(isEdgeOnPath(switchContext, { source: 'route', target: 'done', port: 'default' })).toBe(false);
  });

  it('suppresses both node and edge highlights for an incompatible historical run', () => {
    const flow = branchFlow();
    const steps: StudioRunStep[] = [
      { nodeId: 'check', type: 'branch', status: 'failed', output: null },
      { nodeId: 'done', type: 'noop', status: 'succeeded', output: {} },
    ];
    const highlightPath = shouldHighlightRunPath({ historical: true, dirty: false, runStepsSource: 'recorded', runVersionId: 'v1', currentVersionId: 'v2', dryRunMatchesDraft: false });
    expect(highlightPath).toBe(false);
    const view = buildCanvasPathView({ steps, flow, highlightPath });
    expect(view.active).toBe(false);
    for (const nodeId of ['start', 'check', 'done']) {
      expect(view.nodeDecoration(nodeId)).toEqual({ step: undefined, pathState: undefined });
    }
    for (const port of ['true', 'false']) {
      expect(view.edgeOnPath({ source: 'check', target: 'done', port })).toBeUndefined();
    }
    expect(view.edgeOnPath({ source: 'start', target: 'check', port: 'out' })).toBeUndefined();
    const compatible = buildCanvasPathView({ steps, flow, highlightPath: true });
    expect(compatible.nodeDecoration('start').pathState).toBe('on-path');
    expect(compatible.nodeDecoration('check').pathState).toBe('failed');
    expect(compatible.edgeOnPath({ source: 'start', target: 'check', port: 'out' })).toBe(true);
    const canvas = readFileSync(new URL('../../components/FlowCanvas.tsx', import.meta.url), 'utf8');
    expect(canvas).toContain('buildCanvasPathView({ steps, flow, highlightPath, runStatus, errorSummary: runErrorSummary })');
    expect(canvas).toContain('pathState: decoration.pathState');
    expect(canvas).toContain('runStatus: step?.status');
  });

  it('places a contextual insert below a tall 10-case switch without overlap', () => {
    const tall = { id: 'route', type: 'switch', cases: switchCases };
    const height = estimateNodeHeight(tall);
    expect(height).toBe(391);
    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'tall',
      title: 'Tall',
      trigger: { id: 'start', type: 'manual' },
      nodes: [{ id: 'prep', type: 'noop' }, tall],
      edges: [{ from: 'start', port: 'out', to: 'prep' }],
      ui: { positions: { start: { x: 0, y: 0 }, prep: { x: 380, y: 0 }, route: { x: 760, y: 0 } } },
    };
    const result = insertNodeIntoFlow(flow, { id: 'next', type: 'noop' }, { source: { nodeId: 'prep', port: 'out' } });
    const position = (result.flow.ui?.positions as Record<string, { x: number; y: number }>).next!;
    expect(result.connected).toBe(true);
    expect(position.x).toBe(760);
    expect(position.y).toBeGreaterThanOrEqual(391 + 40);
    expect(position.y).toBeGreaterThanOrEqual(height + 40);
  });

  it('docks the picker on narrow screens and resets the rail and Test CTA offsets', () => {
    const css = readFileSync(new URL('../../studio.css', import.meta.url), 'utf8');
    const narrow = css.slice(css.indexOf('@media (max-width: 48rem)'));
    expect(narrow).toMatch(/\.studio-stage\.has-drawer > \.studio-picker \{[^}]*position: static;[^}]*width: 100%;[^}]*max-height: 60dvh;[^}]*box-shadow: none;/);
    expect(narrow).toMatch(/\.studio-stage\.has-drawer \.studio-tool-rail \{\s*right: 1rem;/);
    expect(narrow).toMatch(/\.studio-stage\.has-drawer \.studio-stage-cta \{\s*left: 50%;\s*transform: translateX\(-50%\);/);
  });

  it('follows the host color scheme when no Flows frame provides one', () => {
    const host = { frameMode: undefined, hostTheme: undefined, hostClassDark: false, prefersDark: false };
    expect(resolveCanvasColorMode(host)).toBe('light');
    expect(resolveCanvasColorMode({ ...host, prefersDark: true })).toBe('dark');
    expect(resolveCanvasColorMode({ ...host, hostTheme: 'dark' })).toBe('dark');
    expect(resolveCanvasColorMode({ ...host, hostTheme: 'light', prefersDark: true })).toBe('light');
    expect(resolveCanvasColorMode({ ...host, hostClassDark: true })).toBe('dark');
    expect(resolveCanvasColorMode({ ...host, frameMode: 'light', hostTheme: 'dark' })).toBe('light');
    const canvas = readFileSync(new URL('../../components/FlowCanvas.tsx', import.meta.url), 'utf8');
    expect(canvas).toContain('forceColorMode={frame?.mode ?? colorMode}');
    expect(canvas).not.toContain("frame?.mode ?? 'light'");
  });

  it('returns focus to the picker search after Clear search', () => {
    const source = readFileSync(new URL('../../components/NodePalette.tsx', import.meta.url), 'utf8');
    expect(source).toMatch(/setQuery\(''\);\s*searchRef\.current\?\.focus\(\);\s*\}\}\s*>\s*Clear search/);
  });
});

describe('round 4 review regressions', () => {
  const workspace = readFileSync(new URL('../../components/FlowsStudioWorkspace.tsx', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../../studio.css', import.meta.url), 'utf8');

  function sliceBetween(source: string, start: string, end: string): string {
    const from = source.indexOf(start);
    return source.slice(from, source.indexOf(end, from + start.length));
  }

  it('syncs pins before a dry run whenever local pins differ from the server, even with no draft to save', () => {
    const serverPins = { check: { ok: true, n: 1 } };
    expect(planDryRun(false, true)).toBe('simulate-persisted');
    expect(shouldSyncPinsBeforeDryRun({}, serverPins)).toBe(true);
    expect(shouldSyncPinsBeforeDryRun(undefined, serverPins)).toBe(true);
    expect(shouldSyncPinsBeforeDryRun({ check: { n: 1, ok: true } }, serverPins)).toBe(false);
    expect(shouldSyncPinsBeforeDryRun(undefined, {})).toBe(false);
    const dryRunBody = sliceBetween(workspace, 'const handleDryRun = useCallback(', 'function handleApplyJson()');
    expect(dryRunBody).toMatch(
      /const pinsNeedSync = shouldSyncPinsBeforeDryRun\(flowForDryRun\.pinData, serverPinsRef\.current\);/,
    );
    expect(dryRunBody).toMatch(/\} else if \(pinsNeedSync\) \{\s*await syncPinsToServer\(flowForDryRun, suppressedNodeIds\);/);
    expect(dryRunBody.indexOf('shouldSyncPinsBeforeDryRun')).toBeLessThan(dryRunBody.indexOf('dataSource.simulateFlow'));
  });

  it('refuses to pin output from a historical run of a different workflow version', () => {
    const mismatched = historicalRunMatchesDraft({ dirty: false, runStepsSource: 'recorded', runVersionId: 'v1', currentVersionId: 'v2' });
    expect(mismatched).toBe(false);
    expect(historicalRunMatchesDraft({ dirty: true, runStepsSource: 'recorded', runVersionId: 'v2', currentVersionId: 'v2' })).toBe(false);
    expect(historicalRunMatchesDraft({ dirty: false, runStepsSource: 'recorded', runVersionId: undefined, currentVersionId: undefined })).toBe(false);
    expect(historicalRunMatchesDraft({ dirty: false, runStepsSource: 'recorded', runVersionId: 'v2', currentVersionId: 'v2' })).toBe(true);
    expect(canPinFromSource('historicalRun', { dryRunMatchesDraft: true, historicalRunMatchesDraft: mismatched })).toBe(false);
    expect(canPinFromSource('dryRun', { dryRunMatchesDraft: false, historicalRunMatchesDraft: true })).toBe(false);
    expect(canPinFromSource('dryRun', { dryRunMatchesDraft: true, historicalRunMatchesDraft: false })).toBe(true);
    expect(pinRefusalMessage('historicalRun')).toMatch(/different version/);
    const pinBody = sliceBetween(workspace, 'const handlePinStepOutput = useCallback(', 'const pinDryRunStepOutput');
    expect(pinBody.indexOf('canPinFromSource(source, pinCompatibilityRef.current)')).toBeGreaterThan(-1);
    expect(pinBody.indexOf('throw new Error(message)')).toBeLessThan(pinBody.indexOf('handleCommitPinData('));
    expect(workspace).toContain('onPinOutput={editable && historicalRunMatchesDraft ? pinHistoricalStepOutput : undefined}');
    expect(workspace).toContain('onPinOutput={editable && dryRunMatchesDraft ? pinDryRunStepOutput : undefined}');
    expect(workspace).not.toMatch(/onPinOutput=\{editable \? handlePinStepOutput/);
  });

  it('keeps a dry run active through layout and pin edits and makes it stale after a structural edit', () => {
    const flow = sampleFlow();
    const simulated = computeDefinitionSignature(flow);
    const dragged: StudioFlow = { ...flow, ui: { positions: { check: { x: 400, y: 120 } } } };
    const pinned: StudioFlow = { ...flow, pinData: { check: { ok: true } } };
    const edited: StudioFlow = {
      ...flow,
      nodes: flow.nodes.map(node =>
        node.id === 'check' ? { ...node, condition: { op: 'exists', path: 'trigger.other', value: true } } : node,
      ),
    };
    expect(dryRunMatchesDraft(simulated, computeDefinitionSignature(dragged))).toBe(true);
    expect(dryRunMatchesDraft(simulated, computeDefinitionSignature(pinned))).toBe(true);
    const editedMatches = dryRunMatchesDraft(simulated, computeDefinitionSignature(edited));
    expect(editedMatches).toBe(false);
    expect(isDryRunStale(true, editedMatches)).toBe(true);
    expect(isDryRunStale(true, true)).toBe(false);
    for (const marker of ['const commitFlow = useCallback(', 'const handleUndo = useCallback(', 'const handleRedo = useCallback(']) {
      expect(sliceBetween(workspace, marker, '}, [')).not.toContain('setDryRun(null)');
    }
    expect(sliceBetween(workspace, 'const handleCommitPinData', 'const handlePinStepOutput')).not.toContain('setDryRun(null)');
    expect(workspace).toContain('testRunStale={isDryRunStale(Boolean(dryRun), dryRunMatchesDraft)}');
  });

  it('records the saved version before simulating so a failed simulation leaves it current', () => {
    const dryRunBody = sliceBetween(workspace, 'const handleDryRun = useCallback(', 'function handleApplyJson()');
    const saved = dryRunBody.indexOf('await dataSource.saveDraft(flowForDryRun)');
    const versionUpdate = dryRunBody.indexOf('syncCurrentFlowVersionId(dataSource.getLoadedVersionId?.(cleanSavedForDryRun.slug))');
    expect(saved).toBeGreaterThan(-1);
    expect(versionUpdate).toBeGreaterThan(saved);
    expect(versionUpdate).toBeLessThan(dryRunBody.indexOf('await syncPinsToServer(flowForDryRun'));
    expect(versionUpdate).toBeLessThan(dryRunBody.indexOf('dataSource.simulateFlow'));
  });

  it('allows the picker shortcut from the page body but keeps undo and redo inside the workspace', () => {
    const body = { isBody: true, insideWorkspace: false, editable: false };
    const outside = { isBody: false, insideWorkspace: false, editable: false };
    const inside = { isBody: false, insideWorkspace: true, editable: false };
    const cmd = { metaKey: true, ctrlKey: false, shiftKey: false };
    expect(resolveWorkspaceShortcut({ ...cmd, key: 'K' })).toBe('picker');
    expect(resolveWorkspaceShortcut({ ...cmd, key: 'z' })).toBe('undo');
    expect(resolveWorkspaceShortcut({ ...cmd, key: 'z', shiftKey: true })).toBe('redo');
    expect(resolveWorkspaceShortcut({ ...cmd, metaKey: false, ctrlKey: true, key: 'y' })).toBe('redo');
    expect(resolveWorkspaceShortcut({ ...cmd, metaKey: false, key: 'z' })).toBeNull();
    expect(shouldHandleWorkspaceShortcut('picker', body)).toBe(true);
    expect(shouldHandleWorkspaceShortcut('undo', body)).toBe(false);
    expect(shouldHandleWorkspaceShortcut('redo', body)).toBe(false);
    expect(shouldHandleWorkspaceShortcut('picker', outside)).toBe(false);
    expect(shouldHandleWorkspaceShortcut('undo', inside)).toBe(true);
    expect(shouldHandleWorkspaceShortcut('undo', { ...inside, editable: true })).toBe(false);
    expect(workspace).not.toContain('target !== document.body && !rootRef.current?.contains(target)');
  });

  it('reads data-ds-mode before data-theme, the dark class and the OS preference', () => {
    const host = { frameMode: undefined, hostTheme: undefined, hostClassDark: false, prefersDark: false };
    expect(resolveCanvasColorMode({ ...host, hostDsMode: 'dark' })).toBe('dark');
    expect(resolveCanvasColorMode({ ...host, hostDsMode: 'dark', hostTheme: 'light' })).toBe('dark');
    expect(resolveCanvasColorMode({ ...host, hostDsMode: 'light', hostClassDark: true, prefersDark: true })).toBe('light');
    expect(resolveCanvasColorMode({ ...host, hostDsMode: 'auto', hostTheme: 'dark' })).toBe('dark');
    const root = themedElement({ 'data-ds-mode': 'light' });
    expect(readAncestorColorMode(themedElement({}, [], themedElement({ 'data-ds-mode': 'dark' }, [], root)), root)).toBe('dark');
    expect(readAncestorColorMode(themedElement({}, [], root), root)).toBe('light');
    expect(readAncestorColorMode(null, themedElement({}))).toBeNull();
    expect(HOST_THEME_ATTRIBUTES).toEqual(['data-ds-mode', 'data-theme', 'class']);
    const canvas = readFileSync(new URL('../../components/FlowCanvas.tsx', import.meta.url), 'utf8');
    expect(canvas).toContain('attributeFilter: HOST_THEME_ATTRIBUTES');
  });

  it('marks an active wait step and its incoming edge on path', () => {
    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'waiting',
      title: 'Waiting',
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        { id: 'prep', type: 'noop' },
        { id: 'pause', type: 'wait', durationSec: 3600 },
        { id: 'hold', type: 'hold_until', condition: { op: 'exists', path: 'trigger.ok', value: true } },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'prep' },
        { from: 'prep', port: 'out', to: 'pause' },
        { from: 'pause', port: 'out', to: 'hold' },
      ],
    };
    const steps: StudioRunStep[] = [
      { nodeId: 'prep', status: 'succeeded', output: {} },
      { nodeId: 'pause', status: 'waiting' },
    ];
    const context = buildTestPathContext({
      steps,
      triggerId: flow.trigger.id,
      nodesById: new Map(flow.nodes.map(node => [node.id, node])),
    });
    expect(resolveNodePathState(context.stepsByNode.get('pause'))).toBe('on-path');
    expect(isEdgeOnPath(context, { source: 'prep', target: 'pause', port: 'out' })).toBe(true);
    expect(isEdgeOnPath(context, { source: 'pause', target: 'hold', port: 'out' })).toBe(false);
    expect(resolveNodePathState({ nodeId: 'hold', status: 'waiting' })).toBe('on-path');
    const view = buildCanvasPathView({ steps, flow, highlightPath: true });
    expect(view.nodeDecoration('pause').pathState).toBe('on-path');
    expect(view.edgeOnPath({ source: 'prep', target: 'pause', port: 'out' })).toBe(true);
  });

  it('offsets the tool rail past the overlaid inspector at tablet widths', () => {
    const tablet = sliceBetween(css, '@media (min-width: 48.0625rem) and (max-width: 64rem) {', '@media (max-width: 48rem)');
    expect(tablet).toMatch(/\.studio-workbench\.has-side-panel \{\s*--panel-width: [^;]+;/);
    expect(tablet).toMatch(/\.studio-workbench\.has-side-panel \.studio-tool-rail \{\s*right: calc\(var\(--panel-width\) \+ 16px\);/);
    expect(workspace).toContain("studio-workbench${showSidePanel && !showPicker ? ' has-side-panel' : ''}");
  });

  it('reports a dry run that failed before any step ran instead of a started trigger', () => {
    const flow = sampleFlow();
    const failed = { steps: [] as StudioRunStep[], runStatus: 'failed', errorSummary: 'Invalid condition' };
    const context = buildTestPathContext({ ...failed, triggerId: flow.trigger.id });
    expect(context.failedBeforeExecution).toBe(true);
    expect(context.hasRun).toBe(false);
    expect(buildCanvasPathView({ steps: [], flow, highlightPath: true }).nodeDecoration('start').pathState).toBeUndefined();
    const triggerView = resolveTestResultsView({ ...failed, active: true, stale: false, step: undefined, isTrigger: true });
    expect(triggerView.kind).toBe('failed-before-execution');
    expect(triggerView.pathState).toBe('failed');
    expect(triggerView.pathState).not.toBe('on-path');
    expect(triggerView.kind === 'failed-before-execution' && triggerView.errorSummary).toBe('Invalid condition');
    const nodeView = resolveTestResultsView({ ...failed, active: true, stale: false, step: undefined, isTrigger: false });
    expect(nodeView.kind).toBe('failed-before-execution');
    const unsummarized = resolveTestResultsView({ steps: [], runStatus: 'failed', active: true, stale: false, step: undefined, isTrigger: true });
    expect(unsummarized.kind === 'failed-before-execution' && unsummarized.errorSummary).toBe('The test run failed before any step ran.');
    expect(resolveTestResultsView({ steps: [], runStatus: 'succeeded', active: true, stale: false, step: undefined, isTrigger: true }).kind).toBe('trigger-start');
    const inspector = readFileSync(new URL('../../components/NodeInspector.tsx', import.meta.url), 'utf8');
    expect(inspector).toContain("view.kind === 'failed-before-execution'");
    expect(inspector).toContain('<span>{view.errorSummary}</span>');
    expect(workspace).toContain('testRunStatus={dryRun?.status}');
    expect(workspace).toContain('testRunErrorSummary={dryRun?.errorSummary}');
  });

  it('keeps the selection stroke on executed and failed condition hexagons', () => {
    const selected = css.indexOf(
      '.studio-flow-node.is-shape-check.is-selected .studio-check-outline polygon,\n.studio-flow-node.is-shape-check.is-selected.is-on-path',
    );
    expect(selected).toBeGreaterThan(css.indexOf('.studio-flow-node.is-shape-check.is-on-path .studio-check-outline polygon {'));
    expect(selected).toBeGreaterThan(css.indexOf('.studio-flow-node.is-shape-check.is-path-failed .studio-check-outline polygon {'));
    const rule = css.slice(selected, css.indexOf('}', selected));
    expect(rule).toContain('.studio-flow-node.is-shape-check.is-selected.is-path-failed .studio-check-outline polygon');
    expect(rule).toMatch(/stroke: var\(--studio-node-selected\);\s*stroke-width: 3;\s*filter: drop-shadow/);
  });

  it('keeps both overview tab panels in the DOM so aria-controls always resolves', () => {
    const directory = readFileSync(new URL('../../app/_components/AutomationsPage.tsx', import.meta.url), 'utf8');
    for (const panel of ['workflows', 'templates']) {
      expect(directory).toContain(`aria-controls="studio-overview-panel-${panel}"`);
      expect(directory).toMatch(
        new RegExp(`id="studio-overview-panel-${panel}"\\s+aria-labelledby="studio-overview-tab-${panel}"\\s+hidden=\\{tab !== '${panel}'\\}`),
      );
    }
    expect(directory).not.toContain("tab === 'templates' ? (");
  });
});

describe('round 5 review regressions', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

  it('marks the picker, inspector and dry-run drawer as nokey so canvas Backspace and Delete stay out', () => {
    expect(read('../../components/NodePalette.tsx')).toContain('className="studio-picker nokey"');
    expect(read('../../components/NodeInspector.tsx')).toContain('className="studio-inspector studio-panel is-floating nokey"');
    expect(read('../../components/DryRunDrawer.tsx')).toContain('className="studio-inspector-section nokey"');
  });

  it('refuses historical highlighting and pinning for runs whose steps were not recorded for this flow', () => {
    const matching = { dirty: false, runVersionId: 'v1', currentVersionId: 'v1' };
    expect(historicalRunMatchesDraft({ ...matching, runStepsSource: 'recorded' })).toBe(true);
    for (const runStepsSource of ['simulated', 'child', 'derived', 'unavailable', undefined]) {
      expect(historicalRunMatchesDraft({ ...matching, runStepsSource })).toBe(false);
      expect(shouldHighlightRunPath({ ...matching, historical: true, runStepsSource, dryRunMatchesDraft: false })).toBe(false);
      expect(canPinFromSource('historicalRun', { dryRunMatchesDraft: true, historicalRunMatchesDraft: historicalRunMatchesDraft({ ...matching, runStepsSource }) })).toBe(false);
    }
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toMatch(/matchesHistoricalRun\(\{[^}]*runStepsSource,/);
    expect(workspace).toMatch(/shouldHighlightRunPath\(\{[^}]*runStepsSource,/);
  });

  it('blocks testing from View mode when local pins differ from the server even with a clean draft', () => {
    expect(planDryRun(false, false, true)).toBe('blocked-unsaved-view');
    expect(planDryRun(false, false, false)).toBe('simulate-persisted');
    expect(planDryRun(false, true, true)).toBe('simulate-persisted');
    expect(planDryRun(true, true, true)).toBe('save-then-simulate');
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    const body = workspace.slice(workspace.indexOf('const handleDryRun = useCallback('), workspace.indexOf('function handleApplyJson()'));
    const plan = body.indexOf('planDryRun(definitionOutOfSyncWithServer, editable, pinsNeedSync)');
    expect(plan).toBeGreaterThan(-1);
    expect(plan).toBeLessThan(body.indexOf('await syncPinsToServer('));
    expect(body.indexOf("if (plan === 'blocked-unsaved-view')")).toBeLessThan(body.indexOf('await syncPinsToServer('));
  });

  it('switches Studio tokens to dark on a frameless canvas by setting data-ds-mode on its wrapper', () => {
    const canvas = read('../../components/FlowCanvas.tsx');
    expect(canvas).toContain('data-ds-mode={frame ? undefined : colorMode}');
    expect(canvas).toContain('readAncestorColorMode(host?.parentElement ?? null, root)');
    const css = read('../../studio.css');
    expect(css).toMatch(/\.studio-shell,\n\.studio-canvas\[data-ds-mode\] \{\n {2}--studio-ground/);
  });

  it('keeps edges out of a waiting step dark until it finishes while the edge into it lights up', () => {
    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'waiting',
      title: 'Waiting',
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        { id: 'prep', type: 'noop' },
        { id: 'pause', type: 'noop' },
        { id: 'done', type: 'noop' },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'prep' },
        { from: 'prep', port: 'out', to: 'pause' },
        { from: 'pause', port: 'out', to: 'done' },
        { from: 'prep', port: 'out', to: 'done' },
      ],
    };
    for (const status of ['waiting', 'running'] as const) {
      const steps: StudioRunStep[] = [
        { nodeId: 'prep', status: 'succeeded', output: {} },
        { nodeId: 'pause', status },
        { nodeId: 'done', status: 'succeeded', output: {} },
      ];
      const view = buildCanvasPathView({ steps, flow, highlightPath: true });
      expect(view.nodeDecoration('pause').pathState).toBe('on-path');
      expect(view.edgeOnPath({ source: 'prep', target: 'pause', port: 'out' })).toBe(true);
      expect(view.edgeOnPath({ source: 'prep', target: 'done', port: 'out' })).toBe(true);
      expect(view.edgeOnPath({ source: 'pause', target: 'done', port: 'out' })).toBe(false);
    }
  });

  it('lets Cmd or Ctrl+K toggle the picker from workspace inputs while undo and redo stay blocked there', () => {
    const insideInput = { isBody: false, insideWorkspace: true, editable: true };
    const outsideInput = { isBody: false, insideWorkspace: false, editable: true };
    expect(resolveWorkspaceShortcut({ key: 'k', metaKey: true, ctrlKey: false, shiftKey: false })).toBe('picker');
    expect(resolveWorkspaceShortcut({ key: 'k', metaKey: false, ctrlKey: true, shiftKey: false })).toBe('picker');
    expect(shouldHandleWorkspaceShortcut('picker', insideInput)).toBe(true);
    expect(shouldHandleWorkspaceShortcut('undo', insideInput)).toBe(false);
    expect(shouldHandleWorkspaceShortcut('redo', insideInput)).toBe(false);
    expect(shouldHandleWorkspaceShortcut('picker', outsideInput)).toBe(false);
  });

  it('scopes pin feedback to the run, step occurrence and node so it clears on a new iteration or run', () => {
    const first = pinFeedbackKey({ runKey: 'run-1', stepIndex: 2, nodeId: 'each_body' });
    expect(first).toBe('run-1:2:each_body');
    expect(pinFeedbackKey({ runKey: 'run-1', stepIndex: 4, nodeId: 'each_body' })).not.toBe(first);
    expect(pinFeedbackKey({ runKey: 'run-2', stepIndex: 2, nodeId: 'each_body' })).not.toBe(first);
    expect(pinFeedbackKey({ runKey: 'run-1', stepIndex: 2, nodeId: 'other' })).not.toBe(first);
    expect(pinFeedbackKey({ runKey: 'run-1', stepIndex: null, nodeId: 'each_body' })).toBe('run-1:latest:each_body');
    const inspector = read('../../components/NodeInspector.tsx');
    expect(inspector).toContain('const visiblePinState = pinState?.key === feedbackKey ? pinState : null;');
    expect(inspector).toContain('feedbackKey={testFeedbackKey}');
    expect(read('../../components/FlowsStudioWorkspace.tsx')).toContain('testRunId={dryRun?.id}');
  });

  it('puts the trigger on path after a successful trigger-only test run', () => {
    const flow = sampleFlow();
    const succeeded = { steps: [] as StudioRunStep[], runStatus: 'succeeded' };
    const view = resolveTestResultsView({ ...succeeded, active: true, stale: false, step: undefined, isTrigger: true });
    expect(view.kind).toBe('trigger-start');
    expect(view.pathState).toBe('on-path');
    expect(resolveTestResultsView({ steps: [], runStatus: 'completed', active: true, stale: false, step: undefined, isTrigger: true }).pathState).toBe('on-path');
    const canvas = buildCanvasPathView({ steps: [], flow, highlightPath: true, runStatus: 'succeeded' });
    expect(canvas.active).toBe(true);
    expect(canvas.nodeDecoration('start').pathState).toBe('on-path');
    expect(canvas.nodeDecoration('check').pathState).toBe('not-reached');
    expect(canvas.edgeOnPath({ source: 'start', target: 'check', port: 'out' })).toBe(false);
    expect(buildCanvasPathView({ steps: [], flow, highlightPath: true, runStatus: 'succeeded', errorSummary: 'boom' }).active).toBe(false);
    expect(buildTestPathContext({ ...succeeded, triggerId: 'start' }).hasRun).toBe(true);
  });
});

describe('Codex round 6 regressions', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const flowWith = (nodes: StudioFlow['nodes'], edges: StudioFlow['edges']): StudioFlow => ({
    schema: 'archway.flows.definition.v1',
    slug: 'round6',
    title: 'Round 6',
    trigger: { id: 'start', type: 'manual' },
    nodes,
    edges,
  });
  const step = (nodeId: string, type: string, extra: Partial<StudioRunStep> = {}): StudioRunStep =>
    ({ nodeId, type, status: 'succeeded', attempt: 1, ...extra }) as StudioRunStep;
  const contextFor = (flow: StudioFlow, steps: StudioRunStep[]) =>
    buildTestPathContext({ steps, triggerId: 'start', nodesById: new Map(flow.nodes.map(node => [node.id, node])), runStatus: 'succeeded' });

  it('still saves before testing after a failed publish left the server on a different definition', () => {
    const a = flowWith([{ id: 'n1', type: 'noop' }], [{ from: 'start', port: 'out', to: 'n1' }]);
    const b = flowWith([{ id: 'n1', type: 'noop' }, { id: 'n2', type: 'noop' }], [{ from: 'start', port: 'out', to: 'n1' }, { from: 'n1', port: 'out', to: 'n2' }]);
    const baselineSignature = computeDefinitionSignature(a);
    const persistedAfterSaveB = computeDefinitionSignature(b);
    const undoneToA = computeDefinitionSignature(a);
    const dirty = undoneToA !== baselineSignature;
    expect(dirty).toBe(false);
    const needsSave = needsSaveBeforeDryRun({ dirty, definitionSignature: undoneToA, persistedDefinitionSignature: persistedAfterSaveB });
    expect(needsSave).toBe(true);
    expect(planDryRun(needsSave, true)).toBe('save-then-simulate');
    expect(planDryRun(needsSave, false)).toBe('blocked-unsaved-view');
    expect(needsSaveBeforeDryRun({ dirty: false, definitionSignature: undoneToA, persistedDefinitionSignature: undoneToA })).toBe(false);
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    const publish = workspace.slice(workspace.indexOf('async function handlePublish()'), workspace.indexOf('const handleCommitPinData'));
    expect(publish.indexOf('persistedDefinitionSigRef.current = computeDefinitionSignature(savedResult.flow)')).toBeGreaterThan(-1);
    expect(publish.indexOf('persistedDefinitionSigRef.current = computeDefinitionSignature(savedResult.flow)')).toBeLessThan(publish.indexOf('await dataSource.publishFlow('));
    expect(workspace).toContain('persistedDefinitionSigRef.current = computeDefinitionSignature(saved);');
    expect(workspace).toContain('persistedDefinitionSigRef.current = computeDefinitionSignature(savedForDryRun);');
    expect(workspace).toContain('persistedDefinitionSigRef.current = computeDefinitionSignature(initialFlow);');
  });

  it('never persists negative zero coordinates', () => {
    expect(Object.is(roundCoordinate(-0.2), 0)).toBe(true);
    expect(Object.is(roundCoordinate(-0.4), 0)).toBe(true);
    expect(roundCoordinate(-0.6)).toBe(-1);
    const flow = flowWith([{ id: 'n1', type: 'noop' }], []);
    const inserted = insertNodeIntoFlow(flow, { id: 'n2', type: 'noop' }, { position: { x: -0.2, y: -0.4 } });
    const pos = inserted.flow.ui!.positions!.n2!;
    expect(Object.is(pos.x, 0)).toBe(true);
    expect(Object.is(pos.y, 0)).toBe(true);
    expect(() => canonicalizeJson(inserted.flow)).not.toThrow();
    const graphNode = (id: string, kind: 'trigger' | 'node', node: StudioFlow['trigger']): StudioGraphNode => ({
      id,
      type: 'flow',
      position: { x: -0.2, y: -0.4 },
      data: { node, definition: node, kind, ports: ['out'] },
    });
    const persisted = reactFlowToFlow([graphNode('start', 'trigger', flow.trigger), graphNode('n1', 'node', flow.nodes[0]!)], [], flow, { persistPositions: true });
    expect(Object.is(persisted.ui!.positions!.n1!.x, 0)).toBe(true);
    expect(Object.is(persisted.ui!.positions!.n1!.y, 0)).toBe(true);
    expect(() => canonicalizeJson(persisted)).not.toThrow();
  });

  it('keeps canvas keyboard shortcuts away from add-next buttons, the tool rail and the Test CTA', () => {
    const card = read('../../components/FlowNodeCard.tsx');
    expect(card).toContain('className="studio-node-add nodrag nopan nokey"');
    expect(card).toMatch(/onKeyDown=\{event => \{\s*if \(isCanvasKey\(event\.key\)\) event\.stopPropagation\(\);/);
    for (const key of ['Enter', ' ', 'ArrowLeft', 'ArrowDown', 'Backspace', 'Delete']) expect(isCanvasKey(key)).toBe(true);
    for (const key of ['Tab', 'Escape', 'a']) expect(isCanvasKey(key)).toBe(false);
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain('<div className="studio-tool-rail nokey" role="toolbar"');
    expect(workspace).toContain('<div className="studio-stage-cta nokey">');
  });

  it('offers no contextual next step from a stop_and_error node unless its error strategy continues or routes', () => {
    const flow = flowWith(
      [
        { id: 'halt', type: 'stop_and_error' },
        { id: 'soft', type: 'stop_and_error', onError: { strategy: 'continue' } },
        { id: 'routed', type: 'stop_and_error', onError: { strategy: 'route' } },
      ],
      [],
    );
    expect(listOpenOutputPorts(flow, 'halt', ['out'])).toEqual([]);
    expect(listOpenOutputPorts(flow, 'soft', ['out'])).toEqual(['out']);
    expect(listOpenOutputPorts(flow, 'routed', ['out', 'error'])).toEqual(['error']);
  });

  it('lights only the switch case literally named * and never the converging default edge', () => {
    const flow = flowWith(
      [{ id: 'pick', type: 'switch', cases: [{ port: '*', condition: true }] }, { id: 'end', type: 'noop' }],
      [
        { from: 'start', port: 'out', to: 'pick' },
        { from: 'pick', port: '*', to: 'end' },
        { from: 'pick', port: 'default', to: 'end' },
      ],
    );
    const context = contextFor(flow, [step('pick', 'switch', { output: { port: '*', matched: true } }), step('end', 'noop', { output: {} })]);
    expect(isEdgeOnPath(context, { source: 'pick', target: 'end', port: '*' })).toBe(true);
    expect(isEdgeOnPath(context, { source: 'pick', target: 'end', port: 'default' })).toBe(false);
  });

  it('mirrors the simulator default approval and hold_until ports when the output is an empty object', () => {
    const approvalFlow = flowWith(
      [{ id: 'review', type: 'approval' }, { id: 'end', type: 'noop' }],
      [
        { from: 'start', port: 'out', to: 'review' },
        { from: 'review', port: 'approved', to: 'end' },
        { from: 'review', port: 'rejected', to: 'end' },
      ],
    );
    const approval = contextFor(approvalFlow, [step('review', 'approval', { output: {} }), step('end', 'noop', { output: {} })]);
    expect(isEdgeOnPath(approval, { source: 'review', target: 'end', port: 'approved' })).toBe(true);
    expect(isEdgeOnPath(approval, { source: 'review', target: 'end', port: 'rejected' })).toBe(false);
    const holdFlow = flowWith(
      [{ id: 'hold', type: 'hold_until' }, { id: 'end', type: 'noop' }],
      [
        { from: 'start', port: 'out', to: 'hold' },
        { from: 'hold', port: 'matched', to: 'end' },
        { from: 'hold', port: 'timeout', to: 'end' },
      ],
    );
    const hold = contextFor(holdFlow, [step('hold', 'hold_until', { output: {} }), step('end', 'noop', { output: {} })]);
    expect(isEdgeOnPath(hold, { source: 'hold', target: 'end', port: 'matched' })).toBe(true);
    expect(isEdgeOnPath(hold, { source: 'hold', target: 'end', port: 'timeout' })).toBe(false);
  });

  it('keeps at least 240px of canvas on narrow screens and hides the dry-run dock while the picker is open', () => {
    const css = read('../../studio.css');
    const narrow = css.slice(css.indexOf('@media (max-width: 48rem)'));
    expect(narrow).toMatch(/\.studio-stage > \.studio-canvas \{\s*flex: 1 0 240px;\s*min-height: 240px;/);
    expect(narrow).toMatch(/\.studio-stage\.has-drawer > \.studio-dryrun-dock \{\s*display: none;/);
  });

  it('lets the nearest explicit ancestor theme win on a frameless canvas', () => {
    const root = themedElement({});
    const darkOuter = themedElement({ 'data-theme': 'dark' }, [], root);
    expect(readAncestorColorMode(themedElement({}, [], darkOuter), root)).toBe('dark');
    const lightInner = themedElement({ 'data-theme': 'light' }, [], darkOuter);
    expect(readAncestorColorMode(themedElement({}, [], lightInner), root)).toBe('light');
    const lightClassInner = themedElement({}, ['light'], themedElement({}, ['dark'], root));
    expect(readAncestorColorMode(lightClassInner, root)).toBe('light');
    const dsModeWins = themedElement({ 'data-ds-mode': 'dark', 'data-theme': 'light' }, ['light'], root);
    expect(readAncestorColorMode(dsModeWins, root)).toBe('dark');
    expect(readAncestorColorMode(themedElement({}, [], root), themedElement({}, ['dark']))).toBeNull();
    expect(readAncestorColorMode(themedElement({}, [], root), root)).toBeNull();
    expect(readAncestorColorMode(null, themedElement({}, ['dark']))).toBe('dark');
  });

  it('keeps Flow settings mounted but hidden while the picker is open so Escape can restore focus', () => {
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain('<aside className="studio-inspector studio-panel nokey" aria-label="Flow settings" hidden={showPicker}>');
    const openPicker = workspace.slice(workspace.indexOf('const openPicker = useCallback('), workspace.indexOf('const tabRef = useRef(tab);'));
    expect(openPicker).not.toContain('setSettingsOpen(false)');
  });

  it('treats routing as unknown when a routing step output was truncated', () => {
    const flow = flowWith(
      [{ id: 'check', type: 'branch', condition: true }, { id: 'end', type: 'noop' }],
      [
        { from: 'start', port: 'out', to: 'check' },
        { from: 'check', port: 'true', to: 'end' },
        { from: 'check', port: 'false', to: 'end' },
      ],
    );
    const context = contextFor(flow, [step('check', 'branch', { outputTruncated: true, output: { result: true } }), step('end', 'noop', { output: {} })]);
    expect(isEdgeOnPath(context, { source: 'check', target: 'end', port: 'true' })).toBe(false);
    expect(isEdgeOnPath(context, { source: 'check', target: 'end', port: 'false' })).toBe(false);
    for (const type of ['switch', 'approval', 'hold_until']) {
      const truncated = step('x', type, { outputTruncated: true, output: { port: 'a', decision: 'approved', matched: true } });
      expect(resolveStepPorts(truncated, { id: 'x', type })).toEqual([]);
    }
  });
});

describe('Codex round 7 regressions', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const flowWith = (nodes: StudioFlow['nodes'], edges: StudioFlow['edges']): StudioFlow => ({
    schema: 'archway.flows.definition.v1',
    slug: 'round7',
    title: 'Round 7',
    trigger: { id: 'start', type: 'manual' },
    nodes,
    edges,
  });
  const step = (nodeId: string, type: string, extra: Partial<StudioRunStep> = {}): StudioRunStep =>
    ({ nodeId, type, status: 'succeeded', attempt: 1, ...extra }) as StudioRunStep;
  const contextFor = (flow: StudioFlow, steps: StudioRunStep[]) =>
    buildTestPathContext({ steps, triggerId: 'start', nodesById: new Map(flow.nodes.map(node => [node.id, node])), runStatus: 'succeeded' });

  it('invalidates persisted sync state when a rollback publishes but the reload fails', async () => {
    const current = flowWith([{ id: 'n1', type: 'noop' }], [{ from: 'start', port: 'out', to: 'n1' }]);
    const signature = computeDefinitionSignature(current);
    const refs = { definitionSignature: { current: signature as string | null }, versionId: { current: 'v2' as string | null | undefined } };
    expect(needsSaveBeforeDryRun({ dirty: false, definitionSignature: signature, persistedDefinitionSignature: refs.definitionSignature.current, versionId: 'v2', persistedVersionId: refs.versionId.current })).toBe(false);
    const calls: string[] = [];
    await expect(
      mutateServerThenReload({
        mutate: async () => { calls.push('publish'); },
        invalidate: () => { calls.push('invalidate'); invalidatePersistedSync(refs); },
        reload: async () => { calls.push('reload'); throw new Error('network down'); },
      }),
    ).rejects.toThrow('network down');
    expect(calls).toEqual(['publish', 'invalidate', 'reload']);
    expect(refs.definitionSignature.current).toBeNull();
    expect(refs.versionId.current).toBeNull();
    const needsSave = needsSaveBeforeDryRun({ dirty: false, definitionSignature: signature, persistedDefinitionSignature: refs.definitionSignature.current, versionId: 'v2', persistedVersionId: refs.versionId.current });
    expect(needsSave).toBe(true);
    expect(planDryRun(needsSave, true)).toBe('save-then-simulate');
    expect(planDryRun(needsSave, false)).toBe('blocked-unsaved-view');
  });

  it('does not invalidate persisted sync state when the rollback publish itself fails', async () => {
    const refs = { definitionSignature: { current: 'sig' as string | null }, versionId: { current: 'v2' as string | null | undefined } };
    await expect(
      mutateServerThenReload({ mutate: async () => { throw new Error('forbidden'); }, invalidate: () => invalidatePersistedSync(refs), reload: async () => 'never' }),
    ).rejects.toThrow('forbidden');
    expect(refs.definitionSignature.current).toBe('sig');
    expect(refs.versionId.current).toBe('v2');
  });

  it('requires a save when the workspace version differs from the persisted version', () => {
    expect(needsSaveBeforeDryRun({ dirty: false, definitionSignature: 'a', persistedDefinitionSignature: 'a', versionId: 'v3', persistedVersionId: 'v2' })).toBe(true);
    expect(needsSaveBeforeDryRun({ dirty: false, definitionSignature: 'a', persistedDefinitionSignature: 'a', versionId: undefined, persistedVersionId: undefined })).toBe(false);
  });

  it('wires rollback invalidation through GitOpsPanel before reloading the flow', () => {
    const panel = read('../../components/GitOpsPanel.tsx');
    expect(panel).toMatch(/mutateServerThenReload\(\{ mutate: \(\) => dataSource\.publishFlow\(flow\.slug, id\), invalidate: \(\) => onServerMutated\?\.\(\), reload: \(\) => dataSource\.getFlow\(flow\.slug\) \}\)/);
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain('onServerMutated={() => invalidatePersistedSync({ definitionSignature: persistedDefinitionSigRef, versionId: persistedVersionIdRef, serverPins: serverPinsRef })}');
    expect(workspace).toContain('persistedVersionId: persistedVersionIdRef.current');
    expect(workspace).not.toMatch(/[^.]\bsetCurrentFlowVersionId\((?!versionId\))/);
  });

  it('hides the external item port on for_each nodes with an inline body', () => {
    const inline = flowWith(
      [{ id: 'loop', type: 'for_each', items: '{{ trigger.rows }}', body: [{ id: 'inner', type: 'noop' }] }, { id: 'next', type: 'noop' }],
      [{ from: 'start', port: 'out', to: 'loop' }],
    );
    expect(listOpenOutputPorts(inline, 'loop', ['item', 'done', 'after_loop', 'error'])).toEqual(['done', 'after_loop']);
    expect(isValidPortConnection({ source: 'loop', sourceHandle: 'item', target: 'next', targetHandle: null }, inline)).toBe(false);
    expect(isValidPortConnection({ source: 'loop', sourceHandle: 'done', target: 'next', targetHandle: null }, inline)).toBe(true);
    const graphBody = flowWith(
      [{ id: 'loop', type: 'for_each', items: '{{ trigger.rows }}', body: { nodes: [{ id: 'inner', type: 'noop' }] } }, { id: 'next', type: 'noop' }],
      [{ from: 'start', port: 'out', to: 'loop' }],
    );
    expect(listOpenOutputPorts(graphBody, 'loop', ['item', 'done', 'after_loop'])).not.toContain('item');
    const edgeBased = flowWith(
      [{ id: 'loop', type: 'for_each', items: '{{ trigger.rows }}' }, { id: 'next', type: 'noop' }],
      [{ from: 'start', port: 'out', to: 'loop' }],
    );
    expect(listOpenOutputPorts(edgeBased, 'loop', ['item', 'done', 'after_loop'])).toEqual(['item', 'done', 'after_loop']);
    expect(isValidPortConnection({ source: 'loop', sourceHandle: 'item', target: 'next', targetHandle: null }, edgeBased)).toBe(true);
  });

  it('keeps Backspace and Delete inside the sticky note and Flow settings panels', () => {
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain('<aside className="studio-inspector studio-panel nokey" aria-label="Sticky note settings" hidden={showPicker}>');
    expect(workspace).toContain('<aside className="studio-inspector studio-panel nokey" aria-label="Flow settings" hidden={showPicker}>');
    expect(workspace).not.toMatch(/className="studio-inspector studio-panel" aria-label=/);
  });

  it('keeps .studio-workspace at low specificity so the mobile overflow rule wins', () => {
    const css = read('../../studio.css');
    expect(css).not.toMatch(/&\.studio-workspace/);
    expect(css).not.toMatch(/&\.studio-shell/);
    expect(css).not.toMatch(/^& \{/m);
    const tokenBlock = css.match(/^\.studio-workspace,\n\.studio-frame-body,\n\.studio-shell,\n\.studio-canvas\[data-ds-mode\] \{\n  --studio-ground[^}]*\}/m);
    expect(tokenBlock).not.toBeNull();
    expect(css).toMatch(/^\.studio-workspace \{[^}]*overflow: hidden;[^}]*\}/m);
    const mobile = css.slice(css.indexOf('@media (max-width: 48rem) {'));
    expect(mobile).toMatch(/\.studio-frame-body > \.studio-workspace \{\s*overflow-y: auto;/);
    expect(css.indexOf('@media (max-width: 48rem) {')).toBeGreaterThan(css.search(/^\.studio-workspace \{/m));
  });

  it('pins a frameless canvas to Archway light or dark tokens regardless of the host', () => {
    const canvas = read('../../components/FlowCanvas.tsx');
    expect(canvas).toContain("data-ds-theme={frame ? undefined : 'archway'}");
    expect(canvas).toContain('data-ds-mode={frame ? undefined : colorMode}');
    const css = read('../../studio.css');
    for (const mode of ['light', 'dark']) {
      const block = css.match(new RegExp(`\\.studio-canvas\\[data-ds-mode='${mode}'\\] \\{[^}]*\\}`))?.[0] ?? '';
      expect(block).toContain(`color-scheme: ${mode};`);
      for (const token of ['color: var(--ds-foreground);', '--studio-ground: var(--ds-ground);', '--studio-panel: var(--ds-card);', '--studio-canvas-bg: var(--ds-subtle);', '--studio-canvas-dot: var(--ds-line-strong);', '--studio-node-bg: var(--ds-card);', '--studio-node-border: var(--ds-line);']) {
        expect(block).toContain(token);
      }
    }
  });

  it('routes primitive approval and hold_until outputs through the simulator defaults', () => {
    const approvalFlow = flowWith(
      [{ id: 'ask', type: 'approval' }, { id: 'end', type: 'noop' }],
      [
        { from: 'start', port: 'out', to: 'ask' },
        { from: 'ask', port: 'approved', to: 'end' },
        { from: 'ask', port: 'rejected', to: 'end' },
      ],
    );
    const context = contextFor(approvalFlow, [step('ask', 'approval', { output: true }), step('end', 'noop', { output: {} })]);
    expect(isEdgeOnPath(context, { source: 'ask', target: 'end', port: 'approved' })).toBe(true);
    expect(isEdgeOnPath(context, { source: 'ask', target: 'end', port: 'rejected' })).toBe(false);
    for (const output of [true, false, 123, 'ok', null, [1, 2]]) {
      expect(resolveStepPorts(step('ask', 'approval', { output }), { id: 'ask', type: 'approval' })).toEqual(['approved']);
      expect(resolveStepPorts(step('hold', 'hold_until', { output }), { id: 'hold', type: 'hold_until' })).toEqual(['matched']);
    }
    expect(resolveStepPorts(step('ask', 'approval', { output: true, outputTruncated: true }), { id: 'ask', type: 'approval' })).toEqual([]);
  });

  it('ignores picker keys while an IME composition is active', () => {
    expect(isImeComposingKeyEvent({ nativeEvent: { isComposing: true }, keyCode: 13 })).toBe(true);
    expect(isImeComposingKeyEvent({ nativeEvent: { isComposing: false }, keyCode: 229 })).toBe(true);
    expect(isImeComposingKeyEvent({ nativeEvent: { isComposing: false }, keyCode: 13 })).toBe(false);
    for (const key of ['Enter', 'ArrowDown', 'Escape']) {
      expect(isImeComposingKeyEvent({ nativeEvent: { isComposing: true }, keyCode: key === 'Enter' ? 13 : 0 })).toBe(true);
    }
    const palette = read('../../components/NodePalette.tsx');
    expect(palette).toMatch(/function handleKeyDown\(event: ReactKeyboardEvent<HTMLElement>\) \{\s*if \(isImeComposingKeyEvent\(event\)\) return;\s*if \(event\.key === 'Escape'\)/);
  });

  it('moves to the next column when 65 stacked nodes fill the vertical scan', () => {
    const taken = Array.from({ length: 65 }, (_, index) => ({ x: 0, y: index * 220 }));
    const result = resolveNonOverlappingPosition({ x: 0, y: 0 }, taken);
    expect(result.x).toBeGreaterThan(0);
    expect(result.y).toBe(0);
    const overlaps = taken.some(box => result.x < box.x + 280 && result.x + 280 > box.x && result.y < box.y + 180 && result.y + 180 > box.y);
    expect(overlaps).toBe(false);
  });
});

describe('Codex round 8 regressions', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const compatible = { dryRunMatchesDraft: true, historicalRunMatchesDraft: true };
  const httpFlow = (url: string, pinData?: Record<string, unknown>): StudioFlow => ({
    schema: 'archway.flows.definition.v1',
    slug: 'round8',
    title: 'Round 8',
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'fetch', type: 'http_request', method: 'GET', url },
      { id: 'crm', type: 'connect_tool', tool: 'hubspot.create_contact', input: { email: '{{ trigger.email }}' } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fetch' },
      { from: 'fetch', port: 'out', to: 'crm' },
    ],
    ...(pinData ? { pinData } : {}),
  });

  it('refreshes server pins and pinned node identities from the flow a GitOps rollback reloads', () => {
    const before = httpFlow('https://api.example.com/v2', { fetch: { version: 2 } });
    const rolledBack = httpFlow('https://api.example.com/v1', { fetch: { version: 1 }, crm: { id: 'c1' } });
    const serverPins = { current: derivePersistedPinState(before).serverPins };
    const pinnedIdentities = { current: derivePersistedPinState(before).pinnedIdentities };
    const reloaded = derivePersistedPinState(rolledBack);
    serverPins.current = reloaded.serverPins;
    pinnedIdentities.current = reloaded.pinnedIdentities;
    expect(serverPins.current).toEqual(rolledBack.pinData);
    expect(serverPins.current).not.toBe(rolledBack.pinData);
    expect(pinnedIdentities.current.get('fetch')?.url).toEqual(derivePersistedPinState(rolledBack).pinnedIdentities.get('fetch')?.url);
    expect(pinnedIdentities.current.get('fetch')).not.toEqual(derivePersistedPinState(before).pinnedIdentities.get('fetch'));
    expect([...pinnedIdentities.current.keys()]).toEqual(['fetch']);
    const pinsNeedSync = shouldSyncPinsBeforeDryRun(rolledBack.pinData, serverPins.current);
    expect(pinsNeedSync).toBe(false);
    expect(planDryRun(false, false, pinsNeedSync)).toBe('simulate-persisted');
    expect(planDryRun(false, true, pinsNeedSync)).toBe('simulate-persisted');
    const refs = { definitionSignature: { current: 'sig' as string | null }, versionId: { current: 'v1' as string | null | undefined }, serverPins };
    invalidatePersistedSync(refs);
    expect(refs.serverPins.current).toBeNull();
    expect(shouldSyncPinsBeforeDryRun(rolledBack.pinData, refs.serverPins.current)).toBe(true);
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain('onReplaceFlow={(next, expectedRevision, replaceOptions) => { adoptPersistedFlow(next, replaceOptions);');
    expect(workspace).toMatch(/const adoptPersistedFlow = useCallback\(\(next: StudioFlow, options: \{ pinsAuthoritative: boolean \}\) => \{\s*persistedDefinitionSigRef\.current = computeDefinitionSignature\(next\);\s*const adopted = adoptPersistedPinState\(\s*next,\s*serverPinsRef\.current,\s*\{ \.\.\.options, embeddedPins: dataSource\.getLoadedVersionPinData\?\.\(next\.slug\) \},\s*pinIdentityLedgerRef\.current,\s*\);\s*serverPinsRef\.current = adopted\.serverPins;\s*pinIdentityLedgerRef\.current = adopted\.ledger;\s*setBaselineFlow\(adopted\.baselineFlow\);/);
    expect(read('../../components/GitOpsPanel.tsx')).toContain('onReplaceFlow(reloaded, startRev, { pinsAuthoritative: true });');
    const adopted = adoptPersistedPinState(rolledBack, derivePersistedPinState(before).serverPins, { pinsAuthoritative: true });
    expect(adopted.serverPins).toEqual(rolledBack.pinData);
    expect(adopted.baselineFlow).toBe(rolledBack);
  });

  it('aborts a queued pin when the target Connect tool changes before or during the write', () => {
    const start = httpFlow('https://api.example.com/v1');
    const guard = capturePinWriteGuard(start, 'crm', 'dryRun');
    expect(pinWriteStillValid(guard, { flow: start, startSlug: 'round8' }, compatible)).toBe(true);
    const moved: StudioFlow = { ...start, nodes: start.nodes.map(node => (node.id === 'crm' ? { ...node, position: { x: 400, y: 120 } } : node)) };
    expect(capturePinTargetIdentity(moved, 'crm')).toBe(capturePinTargetIdentity(start, 'crm'));
    const swapped: StudioFlow = { ...start, nodes: start.nodes.map(node => (node.id === 'crm' ? { ...node, tool: 'salesforce.create_lead' } : node)) };
    expect(pinWriteStillValid(guard, { flow: swapped, startSlug: 'round8' }, compatible)).toBe(false);
    expect(pinWriteStillValid(guard, { flow: start, startSlug: 'round8' }, { ...compatible, dryRunMatchesDraft: false })).toBe(false);
    const upstreamEdit: StudioFlow = { ...start, nodes: start.nodes.map(node => (node.id === 'fetch' ? { ...node, url: 'https://other.example.com' } : node)) };
    expect(pinWriteStillValid(guard, { flow: upstreamEdit, startSlug: 'round8' }, compatible)).toBe(false);
    const manualGuard = capturePinWriteGuard(start, 'crm');
    expect(pinWriteStillValid(manualGuard, { flow: upstreamEdit, startSlug: 'round8' }, compatible)).toBe(true);
    expect(pinWriteStillValid(manualGuard, { flow: swapped, startSlug: 'round8' }, compatible)).toBe(false);
    const retriggered: StudioFlow = { ...start, trigger: { id: 'start', type: 'webhook', provider: 'stripe' } };
    expect(pinWriteStillValid(capturePinWriteGuard(start, 'start'), { flow: retriggered, startSlug: 'round8' }, compatible)).toBe(false);
    const removed: StudioFlow = { ...start, nodes: start.nodes.filter(node => node.id !== 'crm') };
    expect(pinWriteStillValid(manualGuard, { flow: removed, startSlug: 'round8' }, compatible)).toBe(false);

    let current = start;
    const writes: unknown[] = [];
    const pinData: Record<string, unknown> = {};
    const queuedGuard = capturePinWriteGuard(current, 'crm');
    const runQueued = () => {
      if (!pinWriteStillValid(queuedGuard, { flow: current, startSlug: 'round8' }, compatible)) return 'aborted';
      writes.push({ crm: 'stale' });
      pinData.crm = 'stale';
      return 'written';
    };
    current = swapped;
    expect(runQueued()).toBe('aborted');
    expect(writes).toEqual([]);
    expect(pinData).toEqual({});
    expect(current.nodes.find(node => node.id === 'crm')?.tool).toBe('salesforce.create_lead');

    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).not.toContain('commitPinWrite');
    expect(workspace).toContain('await handleCommitPinData(nodeId, output);');
  });

  it('keeps a clean workflow clean after persisting or clearing a fixture', () => {
    const hash = (value: StudioFlow) => canonicalizeJson(value);
    const baseline = httpFlow('https://api.example.com/v1');
    const pinned: StudioFlow = { ...baseline, pinData: { fetch: { ok: true } } };
    const serverPins = { fetch: { ok: true } };
    const nextBaseline = withPersistedPins(baseline, serverPins);
    expect(hash(pinned)).toBe(hash(nextBaseline));
    expect(nextBaseline.pinData).not.toBe(serverPins);
    expect(computeDefinitionSignature(nextBaseline)).toBe(computeDefinitionSignature(baseline));
    const edited: StudioFlow = { ...pinned, title: 'Renamed' };
    expect(hash(edited)).not.toBe(hash(nextBaseline));
    const cleared = withPersistedPins(nextBaseline, {});
    expect(Object.hasOwn(cleared, 'pinData')).toBe(false);
    expect(hash(cleared)).toBe(hash(baseline));
    const dirty = false;
    expect(needsSaveBeforeDryRun({ dirty, definitionSignature: computeDefinitionSignature(pinned), persistedDefinitionSignature: computeDefinitionSignature(nextBaseline) })).toBe(false);
    expect(planDryRun(hash(pinned) !== hash(nextBaseline), false, shouldSyncPinsBeforeDryRun(pinned.pinData, serverPins))).toBe('simulate-persisted');
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toMatch(/const syncBaselinePinsToServer = useCallback\(\(\) => \{\s*if \(serverPinsRef\.current === null\) return;\s*const persisted = structuredClone\(serverPinsRef\.current\);\s*setBaselineFlow\(prev => withPersistedPins\(prev, persisted\)\);/);
    expect(workspace).toMatch(/if \(applied > 0 && isActive\(\)\) \{\s*syncBaselinePinsToServer\(\);/);
  });

  it('keeps the item edge into an executed body step lit when for_each fails', () => {
    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'loop',
      title: 'Loop',
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        { id: 'each', type: 'for_each', items: '{{ trigger.rows }}' },
        { id: 'body', type: 'http_request' },
        { id: 'idle', type: 'noop' },
        { id: 'after', type: 'noop' },
      ],
      edges: [],
    };
    const context = buildTestPathContext({
      steps: [
        { nodeId: 'each', type: 'for_each', status: 'failed', attempt: 1 },
        { nodeId: 'body', type: 'http_request', status: 'failed', attempt: 1 },
      ] as StudioRunStep[],
      triggerId: 'start',
      nodesById: new Map(flow.nodes.map(node => [node.id, node])),
      runStatus: 'failed',
    });
    expect(isEdgeOnPath(context, { source: 'each', target: 'body', port: 'item' })).toBe(true);
    expect(isEdgeOnPath(context, { source: 'each', target: 'idle', port: 'item' })).toBe(false);
    expect(isEdgeOnPath(context, { source: 'each', target: 'after', port: 'done' })).toBe(false);
    const view = buildCanvasPathView({ steps: [...context.stepsByNode.values()], flow, highlightPath: true, runStatus: 'failed' });
    expect(view.edgeOnPath({ source: 'each', target: 'body', port: 'item' })).toBe(true);
  });

  it('keeps the docked mobile picker at least 220px tall and lets the stage scroll', () => {
    const css = read('../../studio.css');
    const narrow = css.slice(css.indexOf('@media (max-width: 48rem)'), css.indexOf('@media (prefers-reduced-motion: reduce)'));
    const picker = narrow.match(/\.studio-stage\.has-drawer > \.studio-picker \{[^}]*\}/)?.[0] ?? '';
    expect(picker).toContain('flex: 0 0 auto;');
    expect(picker).toContain('min-height: 220px;');
    expect(picker).toContain('max-height: 60dvh;');
    expect(picker).not.toMatch(/flex: 0 1/);
    expect(picker).not.toContain('min-height: 0');
    expect(narrow).toMatch(/\.studio-stage\.has-drawer \{\s*overflow-y: auto;/);
    expect(narrow).toMatch(/\.studio-stage > \.studio-canvas \{\s*flex: 1 0 240px;\s*min-height: 240px;/);
    const mobile = css.slice(css.indexOf('@media (max-width: 48rem) {'));
    expect(mobile).toMatch(/ {2}\.studio-workspace,\n {2}\.studio-frame-body > \.studio-workspace \{\s*overflow-y: auto;/);
  });

  it('keeps Backspace and Delete away from canvas nodes on the Run trace tab', () => {
    const inspector = read('../../components/RunInspector.tsx');
    expect(inspector).toContain('<aside className="studio-inspector studio-panel nokey" aria-label="Run trace inspector">');
    expect(inspector).not.toMatch(/className="studio-inspector studio-panel" aria-/);
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain("interactiveDelete={tab === 'editor'}");
    const canvas = read('../../components/FlowCanvas.tsx');
    expect(canvas).toContain('const deleteEnabled = editable && interactiveDelete;');
    expect(canvas).toContain('deleteKeyCode={resolveDeleteKeyCode({ editable, interactiveDelete, canvasFocused })}');
    expect(resolveDeleteKeyCode({ editable: true, interactiveDelete: false, canvasFocused: true })).toBeNull();
    expect(canvas).toMatch(/onDelete=\{\(\{ nodes: deletedNodes, edges: deletedEdges \}\) => \{\s*if \(!deleteEnabled\) return;/);
  });

  it('themes the whole frameless workspace so the rail, picker, inspector and dock match the canvas', () => {
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain('const hostColorMode = useHostColorMode(!frame, rootRef);');
    expect(workspace).toMatch(/className="studio-workspace"\s*data-ds-theme=\{frame \? undefined : 'archway'\}\s*data-ds-mode=\{frame \? undefined : hostColorMode\}/);
    expect(workspace).toContain('colorMode={hostColorMode}');
    const canvas = read('../../components/FlowCanvas.tsx');
    expect(canvas).not.toContain('useHostColorMode(!frame');
    const css = read('../../studio.css');
    const baseTokens = (css.match(/^\.studio-workspace,\n\.studio-frame-body,\n\.studio-shell,\n\.studio-canvas\[data-ds-mode\] \{\n([^}]*)\}/m)?.[1] ?? '')
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.startsWith('--studio-'));
    expect(baseTokens.length).toBeGreaterThan(10);
    for (const mode of ['light', 'dark']) {
      const block = css.match(new RegExp(`\\.studio-workspace:where\\(\\[data-ds-mode='${mode}'\\]\\),\\n\\.studio-canvas\\[data-ds-mode='${mode}'\\] \\{[^}]*\\}`))?.[0] ?? '';
      expect(block).toContain(`color-scheme: ${mode};`);
      for (const token of baseTokens) expect(block).toContain(token);
    }
    expect(css).not.toMatch(/\.studio-workspace\[data-ds-mode/);
  });

  it('uses the installed pill radius token instead of the undefined full radius', () => {
    const css = read('../../studio.css');
    expect(css.match(/--ds-radius-full/g) ?? []).toHaveLength(0);
    expect(css).toContain('var(--ds-radius-pill)');
    const installed = readFileSync(new URL('../../../node_modules/@archwayai/ui/dist/styles.css', import.meta.url), 'utf8');
    expect(installed).toContain('--ds-radius-pill:');
    expect(installed).not.toContain('--ds-radius-full:');
  });
});

describe('Codex round 9 regressions', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const compatible = { dryRunMatchesDraft: true, historicalRunMatchesDraft: true };
  const savedNodeIds = new Set(['start', 'fetch', 'crm']);
  const httpFlow = (url: string, pinData?: Record<string, unknown>): StudioFlow => ({
    schema: 'archway.flows.definition.v1',
    slug: 'round9',
    title: 'Round 9',
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'fetch', type: 'http_request', method: 'GET', url },
      { id: 'crm', type: 'connect_tool', tool: 'hubspot.create_contact', input: { email: '{{ trigger.email }}' } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fetch' },
      { from: 'fetch', port: 'out', to: 'crm' },
    ],
    ...(pinData ? { pinData } : {}),
  });
  const withUrl = (flow: StudioFlow, url: string): StudioFlow => ({
    ...flow,
    nodes: flow.nodes.map(node => (node.id === 'fetch' ? { ...node, url } : node)),
  });
  const recordingDataSource = (server: Record<string, unknown>, onWrite?: (count: number) => void) => {
    const writes: unknown[] = [];
    const setPinData = async (_slug: string, nodeId: string, payload: unknown | null) => {
      writes.push(payload);
      if (payload === null) delete server[nodeId];
      else server[nodeId] = structuredClone(payload);
      onWrite?.(writes.length);
    };
    return { writes, setPinData };
  };

  it('keeps a fixture saved after an HTTP URL edit through Save and Test, then drops it after the next URL edit', () => {
    const loaded = httpFlow('https://api.example.com/v1', { fetch: { v: 1 } });
    const identities = new Map(derivePersistedPinState(loaded).pinnedIdentities);
    const serverObserved: StudioObservedSchemas = {
      byNodeId: {},
      byToolName: {},
      nodeMetadata: { fetch: captureNodeObservationIdentity(loaded.nodes[0]!) },
    };
    let baseline = loaded;
    const edited = withUrl(loaded, 'https://api.example.com/v2');
    expect(findStaleHttpPinIds(edited, identities, baseline)).toEqual(['fetch']);
    expect(mergeLocalObservedSchemas(edited, [], serverObserved, { baselineFlow: baseline, pinnedIdentities: identities }).suppressedPinNodeIds).toEqual(['fetch']);

    identities.set('fetch', captureNodeObservationIdentity(edited.nodes[0]!));
    const serverPins: Record<string, unknown> = { fetch: { v: 2 } };
    baseline = withPersistedPins(baseline, serverPins);
    expect(baseline.nodes[0]?.url).toBe('https://api.example.com/v1');
    const fresh: StudioFlow = { ...edited, pinData: { fetch: { v: 2 } } };
    expect(mergeLocalObservedSchemas(fresh, [], serverObserved, { baselineFlow: baseline }).suppressedPinNodeIds).toEqual(['fetch']);
    const merged = mergeLocalObservedSchemas(fresh, [], serverObserved, { baselineFlow: baseline, pinnedIdentities: identities });
    expect(merged.suppressedPinNodeIds).toBeUndefined();
    expect(merged.byNodeId.fetch?.sources).toEqual(['pinned']);
    const freshStale = findStaleHttpPinIds(fresh, identities, baseline);
    expect(freshStale).toEqual([]);
    expect(planPinSync({ latestPins: fresh.pinData, serverPins, savedNodeIds, suppressedNodeIds: new Set(freshStale) })).toEqual([]);
    expect(shouldSyncPinsBeforeDryRun(fresh.pinData, serverPins)).toBe(false);

    const reEdited = withUrl(fresh, 'https://api.example.com/v3');
    const stale = findStaleHttpPinIds(reEdited, identities, baseline);
    expect(stale).toEqual(['fetch']);
    expect(mergeLocalObservedSchemas(reEdited, [], serverObserved, { baselineFlow: baseline, pinnedIdentities: identities }).suppressedPinNodeIds).toEqual(['fetch']);
    expect(planPinSync({ latestPins: reEdited.pinData, serverPins, savedNodeIds, suppressedNodeIds: new Set(stale) })).toEqual([{ nodeId: 'fetch', payload: null }]);

    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace.match(/baselineFlow,\s*pinnedIdentities: resolvePinnedIdentities\(pinIdentityLedgerRef\.current, (flow|afterLocalPrune)\),/g) ?? []).toHaveLength(2);
    expect(workspace).toContain('const prunedIds = findStaleHttpPinIds(candidate, resolvePinnedIdentities(pinIdentityLedgerRef.current, candidate), baselineFlow);');
  });

  it('commits a fixture to the local draft only, with no server write or compensating rollback', async () => {
    const start = httpFlow('https://api.example.com/v1', { fetch: { v: 1 } });
    const server: Record<string, unknown> = { fetch: { v: 1 } };
    const { writes } = recordingDataSource(server);
    const ledger = derivePersistedPinState(start).ledger;
    const pinned = commitLocalPin({ flow: start, nodeId: 'fetch', payload: { v: 2 }, ledger });
    expect(pinned.pinData).toEqual({ fetch: { v: 2 } });
    expect(start.pinData).toEqual({ fetch: { v: 1 } });
    const edited = withUrl(pinned, 'https://api.example.com/v2');
    expect(findStaleHttpPinIds(edited, resolvePinnedIdentities(ledger, edited), start)).toEqual(['fetch']);
    expect(writes).toEqual([]);
    expect(server).toEqual({ fetch: { v: 1 } });

    const pinSync = read('../pin-sync.ts');
    expect(pinSync).not.toContain('commitPinWrite');
    expect(pinSync).not.toContain('rolledBack');
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).not.toContain('pinQueueByNodeRef');
    expect(workspace).not.toContain('enqueueServerPinWrite');
    expect(workspace).not.toContain('awaitPendingPinWrites');
    const panel = read('../../components/PinDataPanel.tsx');
    expect(panel).not.toContain('setPinData');
  });
  it('reconciles a fixture a GitOps import removed on the next Test or Save', () => {
    const loaded = httpFlow('https://api.example.com/v1', { fetch: { v: 1 }, crm: { id: 'c1' } });
    const priorServerPins = derivePersistedPinState(loaded).serverPins;
    const imported = httpFlow('https://api.example.com/v1', { crm: { id: 'c1' } });
    const trusted = adoptPersistedPinState(imported, priorServerPins, { pinsAuthoritative: true });
    expect(shouldSyncPinsBeforeDryRun(imported.pinData, trusted.serverPins)).toBe(false);
    expect(planPinSync({ latestPins: imported.pinData, serverPins: trusted.serverPins ?? {}, savedNodeIds })).toEqual([]);

    const adopted = adoptPersistedPinState(imported, priorServerPins, { pinsAuthoritative: false });
    expect(adopted.serverPins).toEqual({ fetch: { v: 1 }, crm: { id: 'c1' } });
    expect(adopted.serverPins).not.toBe(priorServerPins);
    expect([...adopted.pinnedIdentities.keys()]).toEqual([]);
    const pinsNeedSync = shouldSyncPinsBeforeDryRun(imported.pinData, adopted.serverPins);
    expect(pinsNeedSync).toBe(true);
    const dirty = canonicalizeJson(imported) !== canonicalizeJson(adopted.baselineFlow);
    expect(dirty).toBe(true);
    expect(computeDefinitionSignature(adopted.baselineFlow)).toBe(computeDefinitionSignature(imported));
    expect(planDryRun(dirty, true, pinsNeedSync)).toBe('save-then-simulate');
    expect(planDryRun(false, true, pinsNeedSync)).toBe('simulate-persisted');
    expect(planPinSync({ latestPins: imported.pinData, serverPins: adopted.serverPins ?? {}, savedNodeIds })).toEqual([{ nodeId: 'fetch', payload: null }]);

    const panel = read('../../components/GitOpsPanel.tsx');
    expect(panel).toContain('if (saved.slug === flow.slug) onReplaceFlow(saved, startRev, { pinsAuthoritative: false });');
    expect(panel).toContain('onReplaceFlow(reloaded, startRev, { pinsAuthoritative: true });');
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toMatch(/\} else if \(pinsNeedSync\) \{\s*await syncPinsToServer\(flowForDryRun, suppressedNodeIds\);/);
    expect(workspace).toMatch(/const reconciled = await reconcileServerPins\(\{\s*serverPins: serverPinsRef\.current,/);
  });

  it('keeps the workflow dirty after a fixture edit until Save persists it', () => {
    const baseline = httpFlow('https://api.example.com/v1', { fetch: { v: 1 } });
    const serverPins = derivePersistedPinState(baseline).serverPins;
    const ledger = derivePersistedPinState(baseline).ledger;
    const pinnedLocally = commitLocalPin({ flow: baseline, nodeId: 'fetch', payload: { v: 2 }, ledger });
    expect(canonicalizeJson(pinnedLocally)).not.toBe(canonicalizeJson(baseline));
    expect(serverPins).toEqual({ fetch: { v: 1 } });
    const clearedLocally = commitLocalPin({ flow: baseline, nodeId: 'fetch', payload: null, ledger });
    expect(Object.hasOwn(clearedLocally, 'pinData')).toBe(false);
    expect(canonicalizeJson(clearedLocally)).not.toBe(canonicalizeJson(baseline));
    expect(shouldSyncPinsBeforeDryRun(clearedLocally.pinData, serverPins)).toBe(true);
    expect(planDryRun(true, false, true)).toBe('blocked-unsaved-view');

    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    const commitBody = workspace.slice(workspace.indexOf('const handleCommitPinData = useCallback('), workspace.indexOf('const handlePinStepOutput = useCallback('));
    expect(commitBody).not.toContain('dataSource');
    expect(commitBody).toContain('commitLocalPin({ flow: latestFlowRef.current, nodeId, payload, ledger: pinIdentityLedgerRef.current })');
    expect(commitBody).toContain('setHistory(prev => pushHistory(prev, nextFlow));');
    expect(commitBody).toContain('Save the workflow to keep this fixture.');
  });
  it('surfaces refused fixture commits as errors instead of pinned notices', async () => {
    const flow = httpFlow('https://api.example.com/v1');
    const ledger = derivePersistedPinState(flow).ledger;
    expect(() => commitLocalPin({ flow, nodeId: '__proto__', payload: {}, ledger })).toThrow('Reserved node ID');
    expect(() => commitLocalPin({ flow, nodeId: 'missing', payload: {}, ledger })).toThrow('Node missing is not part of this flow.');
    expect(() => commitLocalPin({ flow, nodeId: 'fetch', payload: { token: ['Bearer', 'abcdefghijklmnopqrstuvwxyz123456'].join(' ') }, ledger })).toThrow('Raw secrets are forbidden in fixture data.');
    expect(ledger.size).toBe(0);
    const notice = async (pin: () => Promise<void>) => {
      try {
        await pin();
        return 'Pinned output for fetch.';
      } catch (reason) {
        return reason instanceof Error ? reason.message : 'Unable to pin output';
      }
    };
    expect(await notice(async () => { commitLocalPin({ flow, nodeId: '__proto__', payload: {}, ledger }); })).toBe('Reserved node ID');

    expect(read('../../components/DryRunDrawer.tsx')).toMatch(/try \{\s*await onPinOutput\(detail\.nodeId, detail\.output\);\s*setPinNotice\(`Pinned output for \$\{detail\.nodeId\}\.`\);\s*\} catch \(reason\) \{\s*setPinNotice\(reason instanceof Error \? reason\.message/);
    expect(read('../../components/NodeInspector.tsx')).toMatch(/try \{\s*await onPinOutput\(node\.id, step\.output\);\s*setPinState\(\{ key, status: 'saved', valueKey: pinValueKey\(step\.output\) \}\);\s*\} catch \(reason\) \{\s*setPinState\(\{\s*key,\s*status: 'error',/);
    expect(read('../../components/RunInspector.tsx')).toMatch(/try \{\s*await onPinOutput\(step\.nodeId, step\.output\);\s*setPinNotice\(`Pinned output for \$\{step\.nodeId\}\.`\);\s*\} catch \(reason\) \{\s*setError\(/);
    expect(read('../../components/PinDataPanel.tsx')).toMatch(/if \(onCommitPin\) \{\s*await onCommitPin\(node\.id, parsed\);/);
    expect(read('../../components/NodeInspector.tsx')).not.toMatch(/onCommitPin\([^)]*\)\.catch\(/);
  });
  it('lets the workspace scroll on short phones so the workbench never collapses', () => {
    const css = read('../../studio.css');
    const base = css.match(/^\.studio-workbench \{[^}]*\}/m)?.[0] ?? '';
    expect(base).toContain('min-height: 0;');
    expect(base).toContain('overflow: hidden;');
    const desktopWorkspace = css.match(/^\.studio-workspace \{[^}]*\}/m)?.[0] ?? '';
    expect(desktopWorkspace).toContain('overflow: hidden;');
    const mobile = css.slice(css.indexOf('@media (max-width: 48rem) {'), css.indexOf('@keyframes studio-spin'));
    expect(mobile).toMatch(/ {2}\.studio-workspace,\n {2}\.studio-frame-body > \.studio-workspace \{\s*overflow-y: auto;/);
    expect(mobile).toMatch(/ {2}\.studio-workbench \{\s*flex: 1 0 auto;\s*min-height: 440px;\s*overflow: visible;\s*\}/);
    expect(css.indexOf('min-height: 440px;')).toBeGreaterThan(css.indexOf('@media (max-width: 48rem) {'));
  });

  it('returns focus to the most recent + button after retargeting the open picker', () => {
    const nodeA = { id: 'add-after-a' };
    const nodeB = { id: 'add-after-b' };
    const search = { id: 'picker-search' };
    const body = { id: 'body' };
    let opener = resolvePickerOpener<{ id: string }>(null, nodeA, { isBody: false, insidePicker: false });
    expect(opener).toBe(nodeA);
    opener = resolvePickerOpener(opener, search, { isBody: false, insidePicker: true });
    expect(opener).toBe(nodeA);
    opener = resolvePickerOpener(opener, nodeB, { isBody: false, insidePicker: false });
    expect(opener).toBe(nodeB);
    opener = resolvePickerOpener(opener, body, { isBody: true, insidePicker: false });
    expect(opener).toBe(nodeB);
    expect(resolvePickerEscape({ searching: false, depth: 0 })).toBe('close');

    const palette = read('../../components/NodePalette.tsx');
    expect(palette).toMatch(/useEffect\(\(\) => \{\s*const active = document\.activeElement;\s*previousFocusRef\.current = resolvePickerOpener\([\s\S]*?searchRef\.current\?\.focus\(\);\s*\}, \[focusToken\]\);/);
    expect(palette).toMatch(/const previous = previousFocusRef\.current;[\s\S]*?if \(previous\?\.isConnected && focusLost\) previous\.focus\(\);/);
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toMatch(/const openPicker = useCallback\(\s*\(options: \{ source\?: PendingNodeSource \} = \{\}\) => \{\s*setPendingSource\(options\.source \?\? null\);\s*setPickerOpen\(true\);\s*setCopilotOpen\(false\);\s*setPickerFocusToken\(token => token \+ 1\);/);
    expect(workspace).toContain('onAddNext={tab === \'editor\' ? (nodeId, port) => openPicker({ source: { nodeId, port } }) : undefined}');
  });

  it('gives dimmed edges at least 3:1 contrast against the canvas in light and dark themes', () => {
    const installed = readFileSync(new URL('../../../node_modules/@archwayai/ui/dist/styles.css', import.meta.url), 'utf8');
    const tokenBlock = (selector: string) => {
      const startIndex = installed.indexOf(selector);
      return installed.slice(startIndex, installed.indexOf('}', startIndex));
    };
    const token = (block: string, name: string) => block.match(new RegExp(`--${name}: (#[0-9a-f]{6});`))?.[1] ?? '';
    const luminance = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map(index => {
        const channel = parseInt(hex.slice(index, index + 2), 16) / 255;
        return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const contrast = (a: string, b: string) => {
      const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (high! + 0.05) / (low! + 0.05);
    };
    const css = read('../../studio.css');
    for (const [mode, selector] of [['light', ":root,\n[data-ds-theme='archway'] {"], ['dark', "[data-ds-mode='dark'] {"]] as const) {
      const block = tokenBlock(selector);
      const canvas = token(block, 'ds-subtle');
      const stroke = token(block, 'ds-line-strong');
      const label = token(block, 'ds-muted');
      expect(canvas).toMatch(/^#/);
      expect(contrast(stroke, canvas)).toBeGreaterThanOrEqual(3);
      expect(contrast(label, canvas)).toBeGreaterThanOrEqual(4.5);
      const studioBlock = css.match(new RegExp(`\\.studio-workspace:where\\(\\[data-ds-mode='${mode}'\\]\\),\\n\\.studio-canvas\\[data-ds-mode='${mode}'\\] \\{[^}]*\\}`))?.[0] ?? '';
      expect(studioBlock).toContain('--studio-canvas-bg: var(--ds-subtle);');
      expect(studioBlock).toContain('--studio-edge-dimmed: var(--ds-line-strong);');
      expect(studioBlock).toContain('--studio-edge-dimmed-label: var(--ds-muted);');
    }
    expect(contrast('#78716c', '#f5f4f1')).toBeCloseTo(4.36, 2);
    expect(contrast('#70707a', '#1c1c21')).toBeCloseTo(3.46, 2);
    const dimmed = css.match(/\.studio-edge-dimmed:not\(\.selected\):not\(:focus-visible\) \.react-flow__edge-path \{[^}]*\}/)?.[0] ?? '';
    expect(dimmed).toContain('stroke: var(--studio-edge-dimmed);');
    expect(dimmed).toContain('stroke-width: 1;');
    expect(dimmed).toContain('stroke-dasharray: 4 3;');
    expect(dimmed).toContain('opacity: 1;');
    expect(dimmed).not.toContain('opacity: 0.45');
    const dimmedLabel = css.match(/\.studio-edge-dimmed \.react-flow__edge-text \{[^}]*\}/)?.[0] ?? '';
    expect(dimmedLabel).toContain('fill: var(--studio-edge-dimmed-label);');
    expect(dimmedLabel).toContain('opacity: 1;');
    const onPath = css.match(/\.studio-edge-on-path:not\(\.selected\):not\(:focus-visible\) \.react-flow__edge-path \{[^}]*\}/)?.[0] ?? '';
    expect(onPath).toContain('stroke: var(--studio-accent);');
    expect(onPath).toContain('stroke-width: 2;');
  });
});

describe('Codex round 10 regressions', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const compatible = { dryRunMatchesDraft: true, historicalRunMatchesDraft: true };
  const savedNodeIds = new Set(['start', 'fetch', 'crm']);
  const urlA = 'https://api.example.com/a';
  const urlB = 'https://api.example.com/b';
  const urlC = 'https://api.example.com/c';
  const httpFlow = (url: string, pinData?: Record<string, unknown>): StudioFlow => ({
    schema: 'archway.flows.definition.v1',
    slug: 'round10',
    title: 'Round 10',
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'fetch', type: 'http_request', method: 'GET', url },
      { id: 'crm', type: 'connect_tool', tool: 'hubspot.create_contact', input: { email: '{{ trigger.email }}' } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fetch' },
      { from: 'fetch', port: 'out', to: 'crm' },
    ],
    ...(pinData ? { pinData } : {}),
  });
  const withUrl = (flow: StudioFlow, url: string): StudioFlow => ({
    ...flow,
    nodes: flow.nodes.map(node => (node.id === 'fetch' ? { ...node, url } : node)),
  });
  const fetchNode = (flow: StudioFlow) => flow.nodes.find(node => node.id === 'fetch')!;
  const recordingDataSource = (server: Record<string, unknown>, onWrite?: (count: number) => void) => {
    const writes: unknown[] = [];
    const setPinData = async (_slug: string, nodeId: string, payload: unknown | null) => {
      writes.push(payload);
      if (payload === null) delete server[nodeId];
      else server[nodeId] = structuredClone(payload);
      onWrite?.(writes.length);
    };
    return { writes, setPinData };
  };

  it('never blesses the newer URL fixture for the URL a GitOps rollback restores', () => {
    const fixtureA = { v: 'a' };
    const fixtureB = { v: 'b' };
    const loaded = httpFlow(urlA, { fetch: fixtureA });
    const ledger = derivePersistedPinState(loaded).ledger;
    const atB = withUrl(loaded, urlB);
    recordPinIdentity(ledger, 'fetch', fixtureB, captureNodeObservationIdentity(fetchNode(atB)));
    const refs = {
      definitionSignature: { current: 'sig' as string | null },
      versionId: { current: 'v2' as string | null | undefined },
      serverPins: { current: { fetch: fixtureB } as Record<string, unknown> | null },
    };
    invalidatePersistedSync(refs);
    const rolledBack = httpFlow(urlA, { fetch: fixtureB });
    const adopted = adoptPersistedPinState(rolledBack, refs.serverPins.current, { pinsAuthoritative: true }, ledger);
    expect(adopted.serverPins).toEqual({ fetch: fixtureB });
    expect(adopted.pinnedIdentities.get('fetch')?.url).toBe(urlB);
    expect(isNodePinEligible(fetchNode(rolledBack), rolledBack, { baselineFlow: adopted.baselineFlow, pinnedIdentities: adopted.pinnedIdentities })).toBe(false);
    const stale = findStaleHttpPinIds(rolledBack, adopted.pinnedIdentities, adopted.baselineFlow);
    expect(stale).toEqual(['fetch']);
    const sanitized = pruneSuppressedFlowPins(rolledBack, stale);
    expect(planPinSync({ latestPins: sanitized.pinData, serverPins: adopted.serverPins ?? {}, savedNodeIds, suppressedNodeIds: new Set(stale) })).toEqual([{ nodeId: 'fetch', payload: null }]);

    const direct = derivePersistedPinState(httpFlow(urlB, { fetch: fixtureB }));
    const directAdopted = adoptPersistedPinState(rolledBack, direct.serverPins, { pinsAuthoritative: true }, direct.ledger);
    expect(directAdopted.pinnedIdentities.get('fetch')?.url).toBe(urlB);
    expect(isNodePinEligible(fetchNode(rolledBack), rolledBack, { baselineFlow: directAdopted.baselineFlow, pinnedIdentities: directAdopted.pinnedIdentities })).toBe(false);

    const genuine = httpFlow(urlA, { fetch: fixtureA });
    const genuineAdopted = adoptPersistedPinState(genuine, null, { pinsAuthoritative: true }, ledger);
    expect(isNodePinEligible(fetchNode(genuine), genuine, { baselineFlow: genuineAdopted.baselineFlow, pinnedIdentities: genuineAdopted.pinnedIdentities })).toBe(true);
    expect(derivePersistedPinState(rolledBack).pinnedIdentities.get('fetch')?.url).toBe(urlA);

    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain('{ ...options, embeddedPins: dataSource.getLoadedVersionPinData?.(next.slug) },');
    expect(workspace).not.toContain('pinnedNodeIdentityRef');
  });

  it('keeps the fixture saved for URL B through an edit to C and Undo, locally and on the server', async () => {
    const fixtureB = { v: 'b' };
    const loaded = httpFlow(urlA);
    const ledger = derivePersistedPinState(loaded).ledger;
    const server: Record<string, unknown> = {};
    const { writes, setPinData } = recordingDataSource(server);
    let history = createHistory(loaded);
    history = pushHistory(history, withUrl(history.present, urlB));
    history = pushHistory(history, commitLocalPin({ flow: history.present, nodeId: 'fetch', payload: fixtureB, ledger }));
    history = pushHistory(history, withUrl(history.present, urlC));
    const atC = history.present;
    expect(findStaleHttpPinIds(atC, resolvePinnedIdentities(ledger, atC), loaded)).toEqual(['fetch']);
    expect(writes).toEqual([]);

    history = undoHistory(history);
    const restored = history.present;
    expect(fetchNode(restored).url).toBe(urlB);
    const identities = resolvePinnedIdentities(ledger, restored);
    expect(identities.get('fetch')?.url).toBe(urlB);
    expect(isNodePinEligible(fetchNode(restored), restored, { baselineFlow: loaded, pinnedIdentities: identities })).toBe(true);
    const stale = findStaleHttpPinIds(restored, identities, loaded);
    expect(stale).toEqual([]);
    const sanitized = pruneSuppressedFlowPins(restored, stale);
    expect(sanitized.pinData).toEqual({ fetch: fixtureB });
    expect(writes).toEqual([]);

    const serverPins: Record<string, unknown> = {};
    const reconciled = await reconcileServerPins({
      serverPins,
      refreshServerPins: async () => {
        throw new Error('known server pins must not be refreshed');
      },
      readLatestPins: () => sanitized.pinData,
      savedNodeIds,
      suppressedNodeIds: new Set(stale),
    });
    expect(reconciled.writes).toEqual([{ nodeId: 'fetch', payload: fixtureB }]);
    expect(await applyPinSyncWrites({ slug: 'round10', writes: reconciled.writes, setPinData, serverPins, isActive: () => true })).toBe(1);
    expect(writes.filter(write => write === null)).toHaveLength(0);
    expect(server).toEqual({ fetch: fixtureB });
    expect(serverPins).toEqual({ fetch: fixtureB });

    history = redoHistory(history);
    expect(findStaleHttpPinIds(history.present, resolvePinnedIdentities(ledger, history.present), loaded)).toEqual(['fetch']);
    history = undoHistory(history);
    expect(findStaleHttpPinIds(history.present, resolvePinnedIdentities(ledger, history.present), loaded)).toEqual([]);

    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    const prune = workspace.slice(workspace.indexOf('const pruneStaleHttpPins = useCallback('), workspace.indexOf('const sanitizeFlowPinsForPersistence = useCallback('));
    expect(prune).not.toMatch(/\.delete\(/);
    expect(workspace).not.toMatch(/pinIdentityLedgerRef\.current\.delete\(/);
  });
  it('refreshes unknown server pins before syncing after a rollback whose reload failed, and fails closed', async () => {
    const loaded = httpFlow(urlA, { fetch: { v: 1 }, crm: { id: 'c1' } });
    const refs = {
      definitionSignature: { current: 'sig' as string | null },
      versionId: { current: 'v1' as string | null | undefined },
      serverPins: { current: derivePersistedPinState(loaded).serverPins as Record<string, unknown> | null },
    };
    await expect(
      mutateServerThenReload({
        mutate: async () => undefined,
        invalidate: () => invalidatePersistedSync(refs),
        reload: async () => {
          throw new Error('reload failed');
        },
      }),
    ).rejects.toThrow('reload failed');
    expect(refs.serverPins.current).toBeNull();
    writeServerPinEntry(refs.serverPins.current, 'fetch', { v: 9 });
    expect(refs.serverPins.current).toBeNull();

    const local = httpFlow(urlA, { crm: { id: 'c1' } });
    const pinsNeedSync = shouldSyncPinsBeforeDryRun(local.pinData, refs.serverPins.current);
    expect(pinsNeedSync).toBe(true);
    expect(shouldSyncPinsBeforeDryRun(undefined, null)).toBe(true);
    expect(planDryRun(false, false, pinsNeedSync)).toBe('blocked-unsaved-view');

    const server: Record<string, unknown> = { fetch: { v: 1 }, crm: { id: 'c1' } };
    const { writes, setPinData } = recordingDataSource(server);
    let refreshes = 0;
    const reconciled = await reconcileServerPins({
      serverPins: refs.serverPins.current,
      refreshServerPins: async () => {
        refreshes += 1;
        return structuredClone(server);
      },
      readLatestPins: () => local.pinData,
      savedNodeIds,
    });
    expect(refreshes).toBe(1);
    expect(reconciled.refreshed).toBe(true);
    expect(reconciled.serverPins).toEqual({ fetch: { v: 1 }, crm: { id: 'c1' } });
    expect(reconciled.writes).toEqual([{ nodeId: 'fetch', payload: null }]);
    for (const write of reconciled.writes) await setPinData('round10', write.nodeId, write.payload);
    expect(writes).toEqual([null]);
    expect(server).toEqual({ crm: { id: 'c1' } });

    let simulated = false;
    await expect(
      (async () => {
        await reconcileServerPins({
          serverPins: null,
          refreshServerPins: async () => {
            throw new Error('offline');
          },
          readLatestPins: () => local.pinData,
          savedNodeIds,
        });
        simulated = true;
      })(),
    ).rejects.toThrow('offline');
    expect(simulated).toBe(false);

    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain('const refreshed = await readServerPinStore(dataSource, slug);');
    expect(workspace).toContain('refreshServerPins: () => readServerPinStore(dataSource, targetFlow.slug),');
    expect(workspace).toContain('if (reconciled.refreshed) serverPinsRef.current = reconciled.serverPins;');
    expect(read('../test-path.ts')).toContain('if (refs.serverPins) refs.serverPins.current = null;');
  });

  it('defers a fixture clear to the next Save, Publish or Test and never rolls back another write', async () => {
    const start = httpFlow(urlA, { fetch: { v: 1 } });
    const server: Record<string, unknown> = { fetch: { v: 1 } };
    const { writes, setPinData } = recordingDataSource(server);
    const ledger = derivePersistedPinState(start).ledger;
    const cleared = commitLocalPin({ flow: start, nodeId: 'fetch', payload: null, ledger });
    expect(cleared.pinData).toBeUndefined();
    expect(writes).toEqual([]);
    expect(server).toEqual({ fetch: { v: 1 } });

    const replaced: StudioFlow = {
      ...cleared,
      nodes: cleared.nodes.map(node => (node.id === 'fetch' ? { id: 'fetch', type: 'connect_tool', tool: 'hubspot.get_contact' } : node)),
    };
    const serverPins = { fetch: { v: 1 } } as Record<string, unknown>;
    const plan = planPinSync({ latestPins: replaced.pinData, serverPins, savedNodeIds });
    expect(plan).toEqual([{ nodeId: 'fetch', payload: null }]);
    await applyPinSyncWrites({ slug: 'round10', writes: plan, setPinData, serverPins, isActive: () => true });
    expect(writes).toEqual([null]);
    expect(server).toEqual({});
    expect(serverPins).toEqual({});

    const inactive = recordingDataSource({ fetch: { v: 1 } });
    expect(await applyPinSyncWrites({ slug: 'round10', writes: plan, setPinData: inactive.setPinData, serverPins: {}, isActive: () => false })).toBe(0);
    expect(inactive.writes).toEqual([]);
  });
  it('adopts saved fixtures when the data source has no setPinData so View mode can test', async () => {
    const loaded = httpFlow(urlA, { fetch: { v: 1 } });
    const dataSource: Pick<StudioDataSource, 'saveDraft' | 'setPinData'> = {
      saveDraft: async (next: StudioFlow) => structuredClone(next),
    };
    const persistsSeparately = typeof dataSource.setPinData === 'function';
    expect(persistsSeparately).toBe(false);
    const initial = derivePersistedPinState(loaded);
    const prior = { serverPins: initial.serverPins as Record<string, unknown> | null, ledger: initial.ledger };
    const edited: StudioFlow = { ...loaded, pinData: { fetch: { v: 2 } } };
    recordPinIdentity(prior.ledger, 'fetch', { v: 2 }, captureNodeObservationIdentity(fetchNode(edited)));
    expect(shouldSyncPinsBeforeDryRun(edited.pinData, prior.serverPins)).toBe(true);
    const saved = await dataSource.saveDraft(edited);
    expect(shouldSyncPinsBeforeDryRun(saved.pinData, adoptSavedPinState(saved, prior, true).serverPins)).toBe(true);
    const adopted = adoptSavedPinState(saved, prior, persistsSeparately);
    expect(adopted.serverPins).toEqual({ fetch: { v: 2 } });
    expect(adopted.serverPins).not.toBe(saved.pinData);
    const pinsNeedSync = shouldSyncPinsBeforeDryRun(saved.pinData, adopted.serverPins);
    expect(pinsNeedSync).toBe(false);
    expect(planDryRun(false, false, pinsNeedSync)).toBe('simulate-persisted');
    expect(resolvePinnedIdentities(adopted.ledger, saved).get('fetch')?.url).toBe(urlA);

    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toMatch(/const adoptSavedPins = useCallback\(\(saved: StudioFlow\) => \{\s*const adopted = adoptSavedPinState\(\s*saved,\s*\{ serverPins: serverPinsRef\.current, ledger: pinIdentityLedgerRef\.current \},\s*typeof dataSource\.setPinData === 'function',\s*\);\s*serverPinsRef\.current = adopted\.serverPins;\s*pinIdentityLedgerRef\.current = adopted\.ledger;/);
    expect(workspace).toContain('const cleanSaved = pruneSuppressedFlowPins(saved, [...suppressedNodeIds]);\n      adoptSavedPins(cleanSaved);');
    expect(workspace).toContain('const cleanPublished = pruneSuppressedFlowPins(savedResult.flow, [...suppressedNodeIds]);\n      adoptSavedPins(cleanPublished);');
    expect(workspace).toContain('adoptSavedPins(cleanSavedForDryRun);');
  });

  it('gives the mobile workbench rule at least the specificity of the nested desktop rule', () => {
    const css = read('../../studio.css').replace(/\/\*[\s\S]*?\*\//g, '');
    type Specificity = [number, number, number];
    const rules: { chain: string[]; selector: string; start: number }[] = [];
    const stack: string[] = [];
    let buffer = '';
    for (let index = 0; index < css.length; index += 1) {
      const char = css[index]!;
      if (char === '{') {
        const selector = buffer.trim();
        rules.push({ chain: [...stack], selector, start: index });
        stack.push(selector);
        buffer = '';
      } else if (char === '}') {
        stack.pop();
        buffer = '';
      } else if (char === ';') {
        buffer = '';
      } else {
        buffer += char;
      }
    }
    const selectorSpecificity = (selector: string): Specificity => {
      const plain = selector.replace(/::[\w-]+/g, '').replace(/:where\([^)]*\)/g, '');
      const ids = (plain.match(/#[\w-]+/g) ?? []).length;
      const classes = (plain.match(/\.[\w-]+|\[[^\]]*\]|:[\w-]+/g) ?? []).length;
      const types = (plain.replace(/\[[^\]]*\]/g, '').match(/(^|[\s>+~(])[a-z][\w-]*/gi) ?? []).length;
      return [ids, classes, types];
    };
    const compare = (left: Specificity, right: Specificity) => left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
    const listSpecificity = (list: string): Specificity =>
      list.split(',').map(entry => selectorSpecificity(entry.trim())).reduce((best, next) => (compare(next, best) > 0 ? next : best), [0, 0, 0] as Specificity);
    const resolved = (rule: { chain: string[]; selector: string }): Specificity =>
      [...rule.chain.filter(entry => !entry.startsWith('@')), rule.selector]
        .map(listSpecificity)
        .reduce((sum, next) => [sum[0] + next[0], sum[1] + next[1], sum[2] + next[2]] as Specificity, [0, 0, 0] as Specificity);
    const bodyOf = (rule: { start: number }) => css.slice(rule.start + 1, css.indexOf('}', rule.start));
    const workbench = rules.filter(rule => rule.selector === '.studio-workbench');
    const desktop = workbench.filter(rule => !rule.chain.some(entry => entry.startsWith('@')));
    expect(desktop).toHaveLength(1);
    expect(bodyOf(desktop[0]!)).toContain('overflow: hidden;');
    const mobile = workbench.filter(rule => rule.chain.includes('@media (max-width: 48rem)') && /min-height: 440px;/.test(bodyOf(rule)));
    expect(mobile).toHaveLength(1);
    expect(bodyOf(mobile[0]!)).toMatch(/flex: 1 0 auto;\s*min-height: 440px;\s*overflow: visible;/);
    expect(resolved(desktop[0]!)).toEqual([0, 3, 0]);
    expect(compare(resolved(mobile[0]!), resolved(desktop[0]!))).toBeGreaterThanOrEqual(0);
    expect(mobile[0]!.start).toBeGreaterThan(desktop[0]!.start);
    expect(compare(resolved({ chain: ['@media (max-width: 48rem)'], selector: '.studio-workbench' }), resolved(desktop[0]!))).toBeLessThan(0);
  });

  it('keeps Backspace and Delete inside the Copilot panel and every side panel away from the canvas', () => {
    expect(isCanvasKey('Backspace')).toBe(true);
    expect(isCanvasKey('Delete')).toBe(true);
    const copilot = read('../../components/CopilotPanel.tsx');
    expect(copilot).toContain('<aside className="studio-inspector studio-panel nokey" aria-label="Schema-locked flow copilot">');
    for (const file of ['FlowsStudioWorkspace', 'CopilotPanel', 'RunInspector', 'NodeInspector', 'NodePalette']) {
      const source = read(`../../components/${file}.tsx`);
      const asides = [...source.matchAll(/<aside\b[^>]*className="([^"]*)"/g)].map(match => match[1]!);
      expect(asides.length).toBeGreaterThan(0);
      for (const className of asides) expect(className.split(/\s+/)).toContain('nokey');
    }
  });

  it('surfaces fixture persistence failures from single-step pinning and webhook samples', async () => {
    const reported: string[] = [];
    expect(await reportPinPersistence(async () => {
      throw new Error('Discarded fixture for fetch because the node changed while saving.');
    }, message => reported.push(message), 'Unable to pin this output.')).toBe(false);
    expect(await reportPinPersistence(async () => {
      throw 'offline';
    }, message => reported.push(message), 'Unable to load the sample fixture.')).toBe(false);
    expect(await reportPinPersistence(async () => undefined, message => reported.push(message), 'unused')).toBe(true);
    expect(reported).toEqual(['Discarded fixture for fetch because the node changed while saving.', 'Unable to load the sample fixture.']);

    const inspector = read('../../components/NodeInspector.tsx');
    expect(inspector).not.toMatch(/\.catch\(\(\) => (undefined|\{\})\)/);
    expect(inspector).toMatch(/void reportPinPersistence\(\s*\(\) => onCommitPin\(node\.id, out\),\s*message => setStepTestState\(prev => \(prev\.key === key \? \{ \.\.\.prev, error: message \} : prev\)\),\s*'Unable to pin this output\.',\s*\);/);
    expect(inspector).toMatch(/void reportPinPersistence\(\s*\(\) => onCommitPin\(node\.id, sampleEnvelope\),\s*message => setSamplePinError\(\{ key, message \}\),\s*'Unable to load the sample fixture\.',\s*\);/);
    expect(inspector).toMatch(/\{samplePinError\?\.key === currentStepKey && \(\s*<p className="studio-error" role="alert">\s*\{samplePinError\.message\}/);
    expect(inspector).toMatch(/\{stepTestView === 'current' && visibleStepTest\?\.error && \(\s*<p className="studio-error" role="alert">/);
  });

  it('shows a cancelled step as reached and cancelled, lighting its incoming edge but not its outgoing edges', () => {
    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'cancelled',
      title: 'Cancelled',
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        { id: 'prep', type: 'noop' },
        { id: 'crm', type: 'connect_tool', tool: 'hubspot.create_contact', input: {} },
        { id: 'notify', type: 'noop' },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'prep' },
        { from: 'prep', port: 'out', to: 'crm' },
        { from: 'crm', port: 'out', to: 'notify' },
        { from: 'crm', port: 'error', to: 'notify' },
      ],
    };
    const steps: StudioRunStep[] = [
      { nodeId: 'prep', status: 'succeeded', output: {} },
      { nodeId: 'crm', status: 'cancelled' },
    ];
    expect(resolveNodePathState(steps[1])).toBe('cancelled');
    expect(resolveNodePathState(steps[1])).not.toBe('not-reached');
    expect(resolveStepPorts(steps[1]!, flow.nodes[1])).toEqual([]);
    const view = buildCanvasPathView({ steps, flow, highlightPath: true, runStatus: 'cancelled' });
    expect(view.nodeDecoration('crm').pathState).toBe('cancelled');
    expect(view.nodeDecoration('notify').pathState).toBe('not-reached');
    expect(view.edgeOnPath({ source: 'prep', target: 'crm', port: 'out' })).toBe(true);
    expect(view.edgeOnPath({ source: 'crm', target: 'notify', port: 'out' })).toBe(false);
    expect(view.edgeOnPath({ source: 'crm', target: 'notify', port: 'error' })).toBe(false);
    const results = resolveTestResultsView({ active: true, stale: false, step: steps[1], isTrigger: false, steps, runStatus: 'cancelled' });
    expect(results).toMatchObject({ kind: 'step', pathState: 'cancelled' });

    expect(read('../../components/NodeInspector.tsx')).toContain("{pathState === 'cancelled' && <span className=\"studio-path-badge is-cancelled\">Cancelled</span>}");
    expect(read('../../components/FlowNodeCard.tsx')).toMatch(/data\.pathState === 'cancelled'\s*\?\s*' is-path-cancelled'/);
    const css = read('../../studio.css');
    expect(css).toMatch(/\.studio-flow-node\.is-path-cancelled \{[^}]*border-style: dashed;/);
    expect(css).toMatch(/\.studio-path-badge\.is-cancelled \{[^}]*color: var\(--studio-status-warn\);/);
    expect(css).toMatch(/\.studio-node-status\.is-cancelled \{/);
    expect(read('../../../../../DESIGN.md')).toContain('`Cancelled`');
  });
});

describe('Codex round 11 regressions', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const savedNodeIds = new Set(['start', 'fetch', 'crm']);
  const urlA = 'https://api.example.com/a';
  const urlB = 'https://api.example.com/b';
  const httpFlow = (url: string, pinData?: Record<string, unknown>, slug = 'round11'): StudioFlow => ({
    schema: 'archway.flows.definition.v1',
    slug,
    title: 'Round 11',
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'fetch', type: 'http_request', method: 'GET', url },
      { id: 'crm', type: 'connect_tool', tool: 'hubspot.create_contact', input: { email: '{{ trigger.email }}' } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fetch' },
      { from: 'fetch', port: 'out', to: 'crm' },
    ],
    ...(pinData ? { pinData } : {}),
  });
  const withUrl = (flow: StudioFlow, url: string): StudioFlow => ({
    ...flow,
    nodes: flow.nodes.map(node => (node.id === 'fetch' ? { ...node, url } : node)),
  });
  const fetchNode = (flow: StudioFlow) => flow.nodes.find(node => node.id === 'fetch')!;
  const fakeServer = (definition: StudioFlow, pinStore: Record<string, unknown>) => {
    const log: string[] = [];
    let failReads = false;
    let stored = structuredClone(definition);
    const client = new FlowsApiClient({
      baseUrl: '/api',
      fetch: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        log.push(`${method} ${url}`);
        if (url.endsWith('/v1/flows') && method === 'GET') return Response.json({ flows: [{ slug: definition.slug }] });
        if (url.endsWith('/versions') && method === 'POST') {
          stored = (JSON.parse(String(init?.body ?? '{}')) as { definition: StudioFlow }).definition;
          return Response.json({ id: `v${log.length}` });
        }
        const pinMatch = url.match(/\/pin-data\/([^/]+)$/);
        if (pinMatch && method === 'PUT') {
          pinStore[pinMatch[1]!] = JSON.parse(String(init?.body ?? 'null'));
          return Response.json({ ok: true });
        }
        if (pinMatch && method === 'DELETE') {
          delete pinStore[pinMatch[1]!];
          return Response.json({ ok: true });
        }
        if (url.endsWith(`/v1/flows/${definition.slug}`) && method === 'GET') {
          if (failReads) return Response.json({ error: 'offline' }, { status: 503 });
          return Response.json({ definition: stored, pin_data: structuredClone(pinStore), loaded_version_id: 'v1' });
        }
        return Response.json({});
      },
    });
    return { client, log, stored: () => stored, failReads: (value: boolean) => { failReads = value; } };
  };

  it('keeps unsaved URL and fixture edits local so a reload before Save never pairs the new fixture with the old URL', async () => {
    const ds = createStandaloneDataSource();
    const created = await ds.createNewFlow!(httpFlow(urlA, undefined, 'round11-defer'));
    const ledger = derivePersistedPinState(created).ledger;
    const atB = withUrl(created, urlB);
    const pinned = commitLocalPin({ flow: atB, nodeId: 'fetch', payload: { v: 'b' }, ledger });
    expect(pinned.pinData).toEqual({ fetch: { v: 'b' } });

    const reloaded = await ds.getFlow('round11-defer');
    expect(fetchNode(reloaded).url).toBe(urlA);
    expect(reloaded.pinData).toBeUndefined();
    expect(await readServerPinStore(ds, 'round11-defer')).toEqual({});

    const saved = await ds.saveDraft(pinned);
    const serverPins = await readServerPinStore(ds, 'round11-defer');
    const plan = planPinSync({ latestPins: pinned.pinData, serverPins, savedNodeIds });
    await applyPinSyncWrites({ slug: 'round11-defer', writes: plan, setPinData: ds.setPinData!, serverPins, isActive: () => true });
    const afterSave = await ds.getFlow('round11-defer');
    expect(fetchNode(saved).url).toBe(urlB);
    expect(fetchNode(afterSave).url).toBe(urlB);
    expect(afterSave.pinData).toEqual({ fetch: { v: 'b' } });

    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    const commitBody = workspace.slice(workspace.indexOf('const handleCommitPinData = useCallback('), workspace.indexOf('const handlePinStepOutput = useCallback('));
    expect(commitBody).not.toMatch(/setPinData|syncPinsToServer|serverPinsRef/);
    for (const action of ['async function handleSaveDraft()', 'async function handlePublish()', 'const handleDryRun = useCallback(']) {
      const body = workspace.slice(workspace.indexOf(action));
      expect(body.indexOf('acquireMutationLock(')).toBeLessThan(body.indexOf('await ensureServerPinsKnown(initiatingSlug);'));
      expect(body.indexOf('await ensureServerPinsKnown(initiatingSlug);')).toBeLessThan(body.indexOf('await syncPinsToServer('));
    }
    expect(workspace.match(/await syncPinsToServer\(/g) ?? []).toHaveLength(4);
    expect(read('../../../../../DESIGN.md')).toContain('Fixture edits stay in the local draft');
  });

  it('computes pinsNeedSync from sanitized pins so a rollback to URL A drops the stale URL B fixture', async () => {
    const fixtureB = { v: 'b' };
    const ledger = derivePersistedPinState(httpFlow(urlA)).ledger;
    recordPinIdentity(ledger, 'fetch', fixtureB, captureNodeObservationIdentity(fetchNode(httpFlow(urlB))));
    const rolledBack = httpFlow(urlA, { fetch: fixtureB });
    const adopted = adoptPersistedPinState(rolledBack, null, { pinsAuthoritative: true }, ledger);
    const serverPins = adopted.serverPins!;
    expect(serverPins).toEqual({ fetch: fixtureB });
    expect(shouldSyncPinsBeforeDryRun(rolledBack.pinData, serverPins)).toBe(false);

    const stale = findStaleHttpPinIds(rolledBack, adopted.pinnedIdentities, adopted.baselineFlow);
    expect(stale).toEqual(['fetch']);
    const sanitized = pruneSuppressedFlowPins(rolledBack, stale);
    expect(sanitized.pinData).toBeUndefined();
    const pinsNeedSync = shouldSyncPinsBeforeDryRun(sanitized.pinData, serverPins);
    expect(pinsNeedSync).toBe(true);
    expect(planDryRun(false, false, pinsNeedSync)).toBe('blocked-unsaved-view');
    expect(planDryRun(false, true, pinsNeedSync)).toBe('simulate-persisted');

    const order: string[] = [];
    const server: Record<string, unknown> = { fetch: fixtureB };
    const reconciled = await reconcileServerPins({
      serverPins,
      refreshServerPins: async () => ({}),
      readLatestPins: () => sanitized.pinData,
      savedNodeIds,
      suppressedNodeIds: new Set(stale),
    });
    await applyPinSyncWrites({
      slug: 'round11',
      writes: reconciled.writes,
      setPinData: async (_slug, nodeId, payload) => {
        order.push(`pin:${nodeId}:${payload === null ? 'delete' : 'put'}`);
        if (payload === null) delete server[nodeId];
      },
      serverPins: reconciled.serverPins,
      isActive: () => true,
    });
    order.push('simulate');
    expect(order).toEqual(['pin:fetch:delete', 'simulate']);
    expect(server).toEqual({});

    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    const dryRunBody = workspace.slice(workspace.indexOf('const handleDryRun = useCallback('), workspace.indexOf('function handleApplyJson()'));
    expect(dryRunBody).toMatch(/const \{ flow: flowForDryRun, suppressedNodeIds \} = sanitizeFlowPinsForPersistence\(latestFlowRef\.current\);\s*const pinsNeedSync = shouldSyncPinsBeforeDryRun\(flowForDryRun\.pinData, serverPinsRef\.current\);/);
    expect(dryRunBody.indexOf("plan === 'blocked-unsaved-view'")).toBeLessThan(dryRunBody.indexOf('await syncPinsToServer('));
    expect(dryRunBody.indexOf('await syncPinsToServer(')).toBeLessThan(dryRunBody.indexOf('dataSource.simulateFlow'));
  });

  it('reads unknown server pins uncached so a removed fixture is deleted even after saveDraft filled the session cache', async () => {
    const saved = httpFlow(urlA, { fetch: { v: 1 }, crm: { id: 'c1' } });
    const pinStore: Record<string, unknown> = { fetch: { v: 1 }, crm: { id: 'c1' } };
    const server = fakeServer(saved, pinStore);
    const ds = createApiDataSource(server.client);
    await ds.saveDraft(saved);

    const refs = {
      definitionSignature: { current: 'sig' as string | null },
      versionId: { current: 'v1' as string | null | undefined },
      serverPins: { current: derivePersistedPinState(saved).serverPins as Record<string, unknown> | null },
    };
    await expect(
      mutateServerThenReload({
        mutate: async () => undefined,
        invalidate: () => invalidatePersistedSync(refs),
        reload: async () => {
          throw new Error('reload failed');
        },
      }),
    ).rejects.toThrow('reload failed');
    expect(refs.serverPins.current).toBeNull();

    const local = applyLocalPin(saved, 'fetch', null);
    expect(local.pinData).toEqual({ crm: { id: 'c1' } });
    refs.serverPins.current = await readServerPinStore(ds, local.slug);
    expect(refs.serverPins.current).toEqual({ fetch: { v: 1 }, crm: { id: 'c1' } });
    await ds.saveDraft(local);
    expect((await ds.getFlow(local.slug)).pinData).toEqual({ crm: { id: 'c1' } });
    expect(await readServerPinStore(ds, local.slug)).toEqual({ fetch: { v: 1 }, crm: { id: 'c1' } });

    const reconciled = await reconcileServerPins({
      serverPins: refs.serverPins.current,
      refreshServerPins: async () => {
        throw new Error('known server pins must not be refreshed');
      },
      readLatestPins: () => local.pinData,
      savedNodeIds,
    });
    expect(reconciled.writes).toEqual([{ nodeId: 'fetch', payload: null }]);
    await applyPinSyncWrites({ slug: local.slug, writes: reconciled.writes, setPinData: ds.setPinData!, serverPins: refs.serverPins.current, isActive: () => true });
    expect(server.log).toContain('DELETE /api/v1/flows/round11/pin-data/fetch');
    expect(pinStore).toEqual({ crm: { id: 'c1' } });
    expect(refs.serverPins.current).toEqual({ crm: { id: 'c1' } });

    server.failReads(true);
    let simulated = false;
    await expect(
      (async () => {
        await reconcileServerPins({
          serverPins: null,
          refreshServerPins: () => readServerPinStore(ds, local.slug),
          readLatestPins: () => local.pinData,
          savedNodeIds,
        });
        simulated = true;
      })(),
    ).rejects.toThrow();
    expect(simulated).toBe(false);

    const types = read('../types.ts');
    expect(types).toContain('getServerPinData?(slug: string): Promise<Record<string, unknown>>;');
    const api = read('../api-client.ts');
    expect(api).toMatch(/async getServerPinData\(slug\) \{\s*const record = await client\.getFlow\(slug\);\s*return object\(record\.pin_data\) \? structuredClone\(record\.pin_data\) : \{\};\s*\}/);
    expect(read('../standalone-catalog.ts')).toContain('async getServerPinData(slug)');
  });

  it('hides a single-step result and refuses to pin it once the node or upstream changes', () => {
    const flow = httpFlow(urlA, { start: { email: 'a@example.com' } });
    const tested = { key: 'round11:fetch', signature: computeStepTestSignature(flow, 'fetch'), running: false, result: { output: { ok: true } }, error: '' };
    expect(resolveStepTestView(tested, { key: 'round11:fetch', signature: computeStepTestSignature(flow, 'fetch') })).toBe('current');
    const urlEdit = withUrl(flow, urlB);
    expect(resolveStepTestView(tested, { key: 'round11:fetch', signature: computeStepTestSignature(urlEdit, 'fetch') })).toBe('stale');
    const toolEdit: StudioFlow = { ...flow, nodes: flow.nodes.map(node => (node.id === 'crm' ? { ...node, tool: 'salesforce.create_lead' } : node)) };
    expect(computeStepTestSignature(toolEdit, 'fetch')).not.toBe(tested.signature);
    const upstreamPin = applyLocalPin(flow, 'start', { email: 'b@example.com' });
    expect(resolveStepTestView(tested, { key: 'round11:fetch', signature: computeStepTestSignature(upstreamPin, 'fetch') })).toBe('stale');
    const targetPin = applyLocalPin(flow, 'fetch', { ok: true });
    expect(resolveStepTestView(tested, { key: 'round11:fetch', signature: computeStepTestSignature(targetPin, 'fetch') })).toBe('current');
    expect(resolveStepTestView({ ...tested, running: true }, { key: 'round11:fetch', signature: 'other' })).toBe('running');
    expect(resolveStepTestView(tested, { key: 'round11:crm', signature: tested.signature })).toBe('idle');

    const inspector = read('../../components/NodeInspector.tsx');
    expect(inspector).toContain('const currentStepResult = stepTestView === \'current\' ? visibleStepTest?.result ?? null : null;');
    expect(inspector).toContain('Workflow changed since last step test.');
    expect(inspector).toContain("if (resolveStepTestView(stepTestState, { key: currentStepKey, signature: latestStepSignatureRef.current }) !== 'current') return;");
    expect(inspector).toMatch(/\{!disabled && currentStepResult\.output !== null && \(/);
    expect(inspector).not.toMatch(/visibleStepTest\.result\.output/);
  });

  it('syncs keyboard selection and deselection from React Flow into the workspace selection', () => {
    expect(resolveSelectionSync(['fetch'], '')).toBe('fetch');
    expect(resolveSelectionSync(['fetch'], 'fetch')).toBeNull();
    expect(resolveSelectionSync([], 'fetch')).toBe('');
    expect(resolveSelectionSync([], '')).toBeNull();
    expect(resolveSelectionSync(['fetch', 'crm'], 'fetch')).toBeNull();
    const canvas = read('../../components/FlowCanvas.tsx');
    expect(canvas).toContain('onSelectionChange={handleSelectionChange}');
    expect(canvas).toMatch(/const next = resolveSelectionSync\(selectedNodes\.map\(node => node\.id\), selectedRef\.current\);\s*if \(next !== null\) reportSelect\(next\);/);
    expect(canvas).toMatch(/if \(selectedRef\.current === nodeId\) return;\s*dispatchSelect\(nodeId\);/);
    expect(canvas).toContain("onNodeClick={(_, node) => dispatchSelect(node.id)}");
    expect(canvas).toContain("onPaneClick={() => dispatchSelect('')}");
    expect(canvas).toContain('const selectedEdgeIds = new Set(previous.filter(edge => edge.selected).map(edge => edge.id));');
    expect(canvas).toContain('const [initialNodes] = useState(() => converted.nodes.map(node => ({ ...node, selected: node.id === selectedNodeId })));');
  });

  it('enables Backspace and Delete only while focus is on the canvas itself', () => {
    const element = (closestMatch: boolean): Element => ({ closest: () => (closestMatch ? {} : null) }) as unknown as Element;
    const node = element(false);
    const toolbarButton = element(true);
    const outside = element(false);
    const canvas = { contains: (target: Node | null) => target === (node as unknown as Node) || target === (toolbarButton as unknown as Node) };
    expect(isCanvasDeleteTarget(node, canvas)).toBe(true);
    expect(isCanvasDeleteTarget(toolbarButton, canvas)).toBe(false);
    expect(isCanvasDeleteTarget(outside, canvas)).toBe(false);
    expect(isCanvasDeleteTarget(null, canvas)).toBe(false);
    expect(resolveDeleteKeyCode({ editable: true, interactiveDelete: true, canvasFocused: true })).toEqual(['Backspace', 'Delete']);
    expect(resolveDeleteKeyCode({ editable: true, interactiveDelete: true, canvasFocused: false })).toBeNull();
    const source = read('../../components/FlowCanvas.tsx');
    expect(source).toContain('onFocus={event => setCanvasFocused(isCanvasDeleteTarget(event.target, event.currentTarget))}');
    expect(source).toContain('onBlur={event => setCanvasFocused(isCanvasDeleteTarget(event.relatedTarget as Element | null, event.currentTarget))}');
    expect(source).toContain(`const NON_CANVAS_KEY_TARGET = '.nokey, .react-flow__controls, input, textarea, select, [contenteditable="true"], [contenteditable=""]';`);
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain('<header className="studio-toolbar nokey">');
    expect(workspace).toContain("className={errorMessage ? 'studio-banner is-error nokey' : 'studio-banner nokey'}");
    expect(workspace.match(/<div className="studio-banner nokey" role="status">/g) ?? []).toHaveLength(2);
  });

  it('centers a new node and its + handle in the canvas area left of a tablet overlay', () => {
    const canvasWidth = 800;
    const canvasRect = { left: 0, right: canvasWidth, top: 0, bottom: 600 };
    const inspectorRect = { left: canvasWidth - 12 - 380, right: canvasWidth - 12, top: 12, bottom: 588 };
    const pickerRect = { left: canvasWidth - 360, right: canvasWidth, top: 0, bottom: 600 };
    expect(measureSidePanelOverlap(canvasRect, [inspectorRect])).toBe(392);
    const floatingInspector = { ...inspectorRect, right: canvasWidth };
    expect(measureSidePanelOverlap(canvasRect, [floatingInspector])).toBe(392);
    expect(measureSidePanelOverlap(canvasRect, [pickerRect])).toBe(360);
    expect(measureSidePanelOverlap(canvasRect, [{ left: 800, right: 1180, top: 0, bottom: 600 }])).toBe(0);
    expect(measureSidePanelOverlap(canvasRect, [{ left: 0, right: 800, top: 600, bottom: 900 }])).toBe(0);
    for (const overlayWidth of [360, 392]) {
      for (const zoom of [0.85, 1]) {
        const nodeX = 500;
        const targetX = computeVisibleCenterX({ nodeX, nodeWidth: 260, handleExtent: NODE_ADD_HANDLE_EXTENT, overlayWidth, zoom });
        const toScreen = (flowX: number) => canvasWidth / 2 + (flowX - targetX) * zoom;
        const nodeLeft = toScreen(nodeX);
        const handleRight = toScreen(nodeX + 260 + NODE_ADD_HANDLE_EXTENT);
        expect(nodeLeft).toBeGreaterThanOrEqual(0);
        expect(handleRight).toBeLessThanOrEqual(canvasWidth - overlayWidth);
        expect((nodeLeft + handleRight) / 2).toBeCloseTo((canvasWidth - overlayWidth) / 2, 6);
      }
    }
    expect(computeVisibleCenterX({ nodeX: 0, nodeWidth: 260, handleExtent: 40, overlayWidth: 0, zoom: 1 })).toBe(150);
    const source = read('../../components/FlowCanvas.tsx');
    expect(source).toMatch(/overlayWidth: measureRightOverlayWidth\(canvasRef\.current\),/);
    expect(source).toContain("workbench.querySelectorAll(':scope > .studio-inspector, .studio-stage > .studio-picker')");
  });

  it('switches every mobile rule at the same inclusive 768px breakpoint', () => {
    const css = read('../../studio.css');
    expect(css).not.toContain('not all and (min-width: 48rem)');
    expect(css).not.toMatch(/@media \(min-width: 48rem\)/);
    expect(css).not.toMatch(/max-width: 768px|max-width: 47\./);
    const queries = [...css.matchAll(/@media ([^{]+)\{/g)].map(match => match[1]!.trim());
    const mobileQueries = queries.filter(query => /48(\.0625)?rem/.test(query));
    expect(mobileQueries.every(query => query === '(max-width: 48rem)' || query.startsWith('(min-width: 48.0625rem)'))).toBe(true);
    const blocks: string[] = [];
    for (let index = css.indexOf('@media (max-width: 48rem) {'); index !== -1; index = css.indexOf('@media (max-width: 48rem) {', index + 1)) {
      let depth = 0;
      let end = index;
      for (let cursor = css.indexOf('{', index); cursor < css.length; cursor += 1) {
        if (css[cursor] === '{') depth += 1;
        if (css[cursor] === '}') depth -= 1;
        if (depth === 0) {
          end = cursor;
          break;
        }
      }
      blocks.push(css.slice(index, end + 1));
    }
    const mobile = blocks.join('\n');
    expect(mobile).toMatch(/\.studio-workbench > \.studio-inspector,\s*\.studio-workbench > \.studio-inspector\.is-floating \{\s*position: static;/);
    expect(mobile).toMatch(/\.studio-stage\.has-drawer > \.studio-picker \{\s*position: static;/);
    expect(mobile).toMatch(/\.studio-workbench \{\s*flex: 1 0 auto;\s*min-height: 440px;\s*overflow: visible;/);
    expect(mobile).toMatch(/\.studio-workspace,\s*\.studio-frame-body > \.studio-workspace \{\s*overflow-y: auto;/);
    expect(read('../../../../../DESIGN.md')).toContain('768px');
  });
});

describe('Codex round 12 regressions', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const urlA = 'https://api.example.com/a';
  const urlB = 'https://api.example.com/b';
  const slug = 'round12';
  const httpFlow = (url: string, pinData?: Record<string, unknown>): StudioFlow => ({
    schema: 'archway.flows.definition.v1',
    slug,
    title: 'Round 12',
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      { id: 'fetch', type: 'http_request', method: 'GET', url },
      { id: 'crm', type: 'connect_tool', tool: 'hubspot.create_contact', input: { email: '{{ trigger.email }}' } },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fetch' },
      { from: 'fetch', port: 'out', to: 'crm' },
    ],
    ...(pinData ? { pinData } : {}),
  });
  const fetchNode = (flow: StudioFlow) => flow.nodes.find(node => node.id === 'fetch')!;
  const stepResult = (nodeId: string): SingleStepSimulationResult => ({
    ok: true,
    dryRun: true,
    executedExternalWrites: 0,
    nodeId,
    status: 'succeeded',
    durationMs: 1,
    usedPinData: false,
  } as SingleStepSimulationResult);
  const countingTestStep = () => {
    const calls: { slug: string; nodeId: string; options: unknown }[] = [];
    const testStep: NonNullable<StudioDataSource['testStep']> = async (callSlug, nodeId, options) => {
      calls.push({ slug: callSlug, nodeId, options });
      return stepResult(nodeId);
    };
    return { calls, testStep };
  };
  const apiServer = (record: { definition: StudioFlow; pinStore: Record<string, unknown> }, options: { failPinWrites?: boolean } = {}) => {
    const log: string[] = [];
    let versionCount = 1;
    const client = new FlowsApiClient({
      baseUrl: '/api',
      fetch: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        log.push(`${method} ${url}`);
        if (url.endsWith('/v1/flows') && method === 'GET') return Response.json({ flows: [{ slug }] });
        if (url.endsWith('/versions') && method === 'POST') {
          record.definition = (JSON.parse(String(init?.body ?? '{}')) as { definition: StudioFlow }).definition;
          versionCount += 1;
          return Response.json({ id: `v${versionCount}` });
        }
        const pinMatch = url.match(/\/pin-data\/([^/]+)$/);
        if (pinMatch && (method === 'PUT' || method === 'DELETE')) {
          if (options.failPinWrites) return Response.json({ error: 'gateway timeout' }, { status: 504 });
          if (method === 'PUT') record.pinStore[pinMatch[1]!] = JSON.parse(String(init?.body ?? 'null'));
          else delete record.pinStore[pinMatch[1]!];
          return Response.json({ ok: true });
        }
        if (url.endsWith(`/v1/flows/${slug}`) && method === 'GET') {
          return Response.json({ definition: record.definition, pin_data: structuredClone(record.pinStore), loaded_version_id: 'v1' });
        }
        return Response.json({});
      },
    });
    return { client, log };
  };

  it('refuses a single-step test in Edit mode until Save removes a cleared upstream fixture on the server', async () => {
    const saved = httpFlow(urlA, { start: { email: 'a@example.com' }, fetch: { status: 200 } });
    const serverPins = derivePersistedPinState(saved).serverPins;
    const ledger = derivePersistedPinState(saved).ledger;
    const cleared = commitLocalPin({ flow: saved, nodeId: 'start', payload: null, ledger });
    expect(cleared.pinData).toEqual({ fetch: { status: 200 } });

    const { calls, testStep } = countingTestStep();
    const blocked = await runStepTest({
      plan: planStepTest({ editMode: true, dirty: true, localPins: cleared.pinData, serverPins }),
      editMode: true,
      flow: cleared,
      nodeId: 'crm',
      testStep,
    });
    expect(blocked).toEqual({ kind: 'blocked', message: 'Save your workflow first so cleared fixtures are removed on the server.' });
    expect(STEP_TEST_UNSYNCED_PINS_MESSAGE).toBe('Save your workflow first so cleared fixtures are removed on the server.');
    expect(calls).toHaveLength(0);

    const unknown = await runStepTest({
      plan: planStepTest({ editMode: true, dirty: false, localPins: saved.pinData, serverPins: null }),
      editMode: true,
      flow: saved,
      nodeId: 'crm',
      testStep,
    });
    expect(unknown.kind).toBe('blocked');
    expect(calls).toHaveLength(0);

    const reconciled = await reconcileServerPins({
      serverPins,
      refreshServerPins: async () => ({}),
      readLatestPins: () => cleared.pinData,
      savedNodeIds: new Set(['start', 'fetch', 'crm']),
    });
    await applyPinSyncWrites({ slug, writes: reconciled.writes, setPinData: async () => undefined, serverPins: reconciled.serverPins, isActive: () => true });
    expect(reconciled.serverPins).toEqual({ fetch: { status: 200 } });
    const ran = await runStepTest({
      plan: planStepTest({ editMode: true, dirty: false, localPins: cleared.pinData, serverPins: reconciled.serverPins }),
      editMode: true,
      flow: cleared,
      nodeId: 'crm',
      testStep,
    });
    expect(ran.kind).toBe('result');
    expect(calls).toEqual([{ slug, nodeId: 'crm', options: { definition: cleared, pinData: { fetch: { status: 200 } }, ignoreTargetPin: true } }]);

    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toMatch(/const prepareStepTest = useCallback\(\(\): StepTestPlan => \{\s*const current = latestFlowRef\.current;\s*const \{ flow: sanitized \} = sanitizeFlowPinsForPersistence\(current\);/);
    expect(workspace).toContain('localPins: sanitized.pinData,\n      serverPins: serverPinsRef.current,');
    expect(workspace).toContain('prepareStepTest={prepareStepTest}');
    const inspector = read('../../components/NodeInspector.tsx');
    const runBody = inspector.slice(inspector.indexOf('async function handleRunSingleStep()'), inspector.indexOf('const codeDrafts = controlledCodeDrafts'));
    expect(runBody).toContain('const outcome = await runStepTest({');
    expect(runBody).toContain('plan: prepareStepTest ? prepareStepTest() :');
    expect(runBody).not.toContain('dataSource.testStep(');
  });

  it('refuses a single-step test in View mode while the workflow has unsaved or unsynced changes', async () => {
    const saved = httpFlow(urlA, { start: { email: 'a@example.com' } });
    const serverPins = derivePersistedPinState(saved).serverPins;
    const edited: StudioFlow = {
      ...saved,
      nodes: saved.nodes.map(node => (node.id === 'fetch' ? { ...node, url: urlB } : node)),
    };
    const dirty = needsSaveBeforeDryRun({
      dirty: true,
      definitionSignature: computeDefinitionSignature(edited),
      persistedDefinitionSignature: computeDefinitionSignature(saved),
      versionId: 'v1',
      persistedVersionId: 'v1',
    });
    expect(dirty).toBe(true);
    const { calls, testStep } = countingTestStep();
    const blocked = await runStepTest({
      plan: planStepTest({ editMode: false, dirty, localPins: edited.pinData, serverPins }),
      editMode: false,
      flow: edited,
      nodeId: 'crm',
      testStep,
    });
    expect(blocked).toEqual({ kind: 'blocked', message: 'Save or discard your changes in Edit mode before testing this step.' });
    expect(STEP_TEST_UNSAVED_VIEW_MESSAGE).toBe('Save or discard your changes in Edit mode before testing this step.');
    expect(planStepTest({ editMode: false, dirty: false, localPins: { start: { email: 'b@example.com' } }, serverPins }).kind).toBe('blocked');
    expect(planStepTest({ editMode: false, dirty: false, localPins: saved.pinData, serverPins: null }).kind).toBe('blocked');
    expect(calls).toHaveLength(0);

    const clean = await runStepTest({
      plan: planStepTest({ editMode: false, dirty: false, localPins: saved.pinData, serverPins }),
      editMode: false,
      flow: saved,
      nodeId: 'crm',
      testStep,
    });
    expect(clean.kind).toBe('result');
    expect(calls).toEqual([{ slug, nodeId: 'crm', options: { ignoreTargetPin: true } }]);
  });

  it('treats a flow-wide HTTP fixture that the loaded version never saved as stale after a reload', async () => {
    const published = apiServer({ definition: httpFlow(urlA), pinStore: { fetch: { from: 'B' } } });
    const ds = createApiDataSource(published.client);
    const reloaded = await ds.getFlow(slug);
    expect(reloaded.pinData).toEqual({ fetch: { from: 'B' } });
    expect(ds.getLoadedVersionPinData!(slug)).toEqual({});

    const unverified = derivePersistedPinState(reloaded);
    expect(isNodePinEligible(fetchNode(reloaded), reloaded, { baselineFlow: reloaded, pinnedIdentities: unverified.pinnedIdentities })).toBe(true);

    const state = derivePersistedPinState(reloaded, undefined, ds.getLoadedVersionPinData!(slug));
    expect(isNodePinEligible(fetchNode(reloaded), reloaded, { baselineFlow: reloaded, pinnedIdentities: state.pinnedIdentities })).toBe(false);
    const adopted = adoptPersistedPinState(reloaded, null, { pinsAuthoritative: true, embeddedPins: ds.getLoadedVersionPinData!(slug) });
    expect(isNodePinEligible(fetchNode(reloaded), reloaded, { baselineFlow: adopted.baselineFlow, pinnedIdentities: adopted.pinnedIdentities })).toBe(false);

    const stale = findStaleHttpPinIds(reloaded, state.pinnedIdentities, reloaded);
    expect(stale).toEqual(['fetch']);
    const sanitized = pruneSuppressedFlowPins(reloaded, stale);
    expect(sanitized.pinData).toBeUndefined();
    const pinsNeedSync = shouldSyncPinsBeforeDryRun(sanitized.pinData, state.serverPins);
    expect(planDryRun(false, false, pinsNeedSync)).toBe('blocked-unsaved-view');
    expect(planStepTest({ editMode: false, dirty: false, localPins: sanitized.pinData, serverPins: state.serverPins }).kind).toBe('blocked');

    const reconciled = await reconcileServerPins({
      serverPins: state.serverPins,
      refreshServerPins: async () => ({}),
      readLatestPins: () => sanitized.pinData,
      savedNodeIds: new Set(['start', 'fetch', 'crm']),
      suppressedNodeIds: new Set(stale),
    });
    expect(reconciled.writes).toEqual([{ nodeId: 'fetch', payload: null }]);
    await applyPinSyncWrites({ slug, writes: reconciled.writes, setPinData: ds.setPinData!, serverPins: reconciled.serverPins, isActive: () => true });
    expect(published.log).toContain(`DELETE /api/v1/flows/${slug}/pin-data/fetch`);

    const v2 = apiServer({ definition: httpFlow(urlB, { fetch: { from: 'B' } }), pinStore: { fetch: { from: 'B' } } });
    const ds2 = createApiDataSource(v2.client);
    const reloadedV2 = await ds2.getFlow(slug);
    const stateV2 = derivePersistedPinState(reloadedV2, undefined, ds2.getLoadedVersionPinData!(slug));
    expect(isNodePinEligible(fetchNode(reloadedV2), reloadedV2, { baselineFlow: reloadedV2, pinnedIdentities: stateV2.pinnedIdentities })).toBe(true);
    expect(findStaleHttpPinIds(reloadedV2, stateV2.pinnedIdentities, reloadedV2)).toEqual([]);

    expect(createStandaloneDataSource().getLoadedVersionPinData).toBeUndefined();
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain('derivePersistedPinState(initialFlow, undefined, dataSource.getLoadedVersionPinData?.(initialFlow.slug))');
  });

  it('keeps the saved draft version authoritative when a fixture write fails, so Undo then Test saves and syncs again', async () => {
    const v1 = httpFlow(urlA);
    const server = apiServer({ definition: structuredClone(v1), pinStore: {} }, { failPinWrites: true });
    const ds = createApiDataSource(server.client);
    const loaded = await ds.getFlow(slug);
    const refs = {
      definitionSignature: { current: computeDefinitionSignature(loaded) as string | null },
      versionId: { current: ds.getLoadedVersionId!(slug) as string | null | undefined },
      serverPins: { current: derivePersistedPinState(loaded).serverPins as Record<string, unknown> | null },
    };
    expect(refs.versionId.current).toBe('v1');
    let history = createHistory(loaded);
    const pinned = commitLocalPin({ flow: loaded, nodeId: 'fetch', payload: { from: 'A' }, ledger: derivePersistedPinState(loaded).ledger });
    history = pushHistory(history, pinned);

    const saved = await ds.saveDraft(history.present);
    refs.definitionSignature.current = computeDefinitionSignature(saved);
    const baseline = saved;
    refs.versionId.current = ds.getLoadedVersionId!(slug);
    expect(refs.versionId.current).toBe('v2');
    const reconciled = await reconcileServerPins({
      serverPins: refs.serverPins.current,
      refreshServerPins: async () => ({}),
      readLatestPins: () => saved.pinData,
      savedNodeIds: new Set(['start', 'fetch', 'crm']),
    });
    await expect(
      applyPinSyncWrites({
        slug,
        writes: reconciled.writes,
        setPinData: ds.setPinData!,
        serverPins: reconciled.serverPins,
        isActive: () => true,
        markServerPinsUnknown: () => {
          refs.serverPins.current = null;
        },
      }),
    ).rejects.toThrow();
    expect(refs.serverPins.current).toBeNull();

    history = undoHistory(history);
    expect(history.present.pinData ?? {}).toEqual({});
    expect(refs.versionId.current).toBe('v2');
    const dirty = canonicalizeJson(history.present) !== canonicalizeJson(baseline);
    expect(dirty).toBe(true);
    const outOfSync = needsSaveBeforeDryRun({
      dirty,
      definitionSignature: computeDefinitionSignature(history.present),
      persistedDefinitionSignature: refs.definitionSignature.current,
      versionId: refs.versionId.current,
      persistedVersionId: refs.versionId.current,
    });
    expect(planDryRun(outOfSync, true, shouldSyncPinsBeforeDryRun(history.present.pinData, refs.serverPins.current))).toBe('save-then-simulate');

    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    for (const [start, end] of [
      ['async function handleSaveDraft()', 'async function handlePublish()'],
      ['async function handlePublish()', 'const handleCommitPinData = useCallback('],
    ] as const) {
      const body = workspace.slice(workspace.indexOf(start), workspace.indexOf(end));
      const syncAt = body.indexOf('await syncPinsToServer(');
      expect(body.indexOf('persistedDefinitionSigRef.current = computeDefinitionSignature(')).toBeLessThan(syncAt);
      expect(body.indexOf('setBaselineFlow(')).toBeLessThan(syncAt);
      expect(body.indexOf('syncCurrentFlowVersionId(')).toBeLessThan(syncAt);
      expect(body.indexOf('adoptSavedPins(')).toBeLessThan(syncAt);
    }
  });

  it('marks server fixtures unknown after an ambiguous PUT or DELETE failure so the next sync reads them fresh', async () => {
    for (const payload of [{ v: 2 }, null]) {
      const refs = { serverPins: { current: { fetch: { v: 1 } } as Record<string, unknown> | null } };
      await expect(
        applyPinSyncWrites({
          slug,
          writes: [{ nodeId: 'fetch', payload }],
          setPinData: async () => {
            throw new Error('socket hang up');
          },
          serverPins: refs.serverPins.current!,
          isActive: () => true,
          markServerPinsUnknown: () => {
            refs.serverPins.current = null;
          },
        }),
      ).rejects.toThrow('socket hang up');
      expect(refs.serverPins.current).toBeNull();

      let refreshes = 0;
      const actualServer = payload === null ? {} : { fetch: { v: 2 } };
      const next = await reconcileServerPins({
        serverPins: refs.serverPins.current,
        refreshServerPins: async () => {
          refreshes += 1;
          return actualServer;
        },
        readLatestPins: () => ({ fetch: { v: 1 } }),
        savedNodeIds: new Set(['start', 'fetch', 'crm']),
      });
      expect(refreshes).toBe(1);
      expect(next.refreshed).toBe(true);
      expect(next.serverPins).toEqual(actualServer);
      expect(next.writes).toEqual([{ nodeId: 'fetch', payload: { v: 1 } }]);
    }
    let marked = false;
    await applyPinSyncWrites({
      slug,
      writes: [{ nodeId: 'fetch', payload: { v: 1 } }],
      setPinData: async () => undefined,
      serverPins: {},
      isActive: () => true,
      markServerPinsUnknown: () => {
        marked = true;
      },
    });
    expect(marked).toBe(false);
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toMatch(/markServerPinsUnknown: \(\) => \{\s*serverPinsRef\.current = null;\s*\},/);
  });

  it('drops a deleted node fixture from the draft, restores it on Undo, deletes it on Save and never reattaches it to a new node', async () => {
    const pinStore: Record<string, unknown> = { fetch: { status: 200 } };
    const saved = httpFlow(urlA, { fetch: { status: 200 } });
    const server = apiServer({ definition: structuredClone(saved), pinStore });
    const ds = createApiDataSource(server.client);
    const loaded = await ds.getFlow(slug);
    let history = createHistory(loaded);
    const deleted = pruneOrphanPins({
      ...loaded,
      nodes: loaded.nodes.filter(node => node.id !== 'fetch'),
      edges: loaded.edges.filter(edge => edge.from !== 'fetch' && edge.to !== 'fetch'),
    });
    expect(deleted.pinData).toBeUndefined();
    history = pushHistory(history, deleted);

    const undone = undoHistory(history);
    expect(undone.present.nodes.some(node => node.id === 'fetch')).toBe(true);
    expect(undone.present.pinData).toEqual({ fetch: { status: 200 } });
    history = redoHistory(undone);

    const reconciled = await reconcileServerPins({
      serverPins: derivePersistedPinState(loaded).serverPins,
      refreshServerPins: async () => ({}),
      readLatestPins: () => history.present.pinData,
      savedNodeIds: new Set([history.present.trigger.id, ...history.present.nodes.map(node => node.id)]),
    });
    expect(reconciled.writes).toEqual([{ nodeId: 'fetch', payload: null }]);
    await applyPinSyncWrites({ slug, writes: reconciled.writes, setPinData: ds.setPinData!, serverPins: reconciled.serverPins, isActive: () => true });
    expect(server.log).toContain(`DELETE /api/v1/flows/${slug}/pin-data/fetch`);
    expect(pinStore).toEqual({});

    const replacement = pruneOrphanPins(insertNodeIntoFlow(history.present, { id: 'fetch', type: 'http_request', method: 'GET', url: urlB }).flow);
    expect(replacement.nodes.some(node => node.id === 'fetch')).toBe(true);
    expect(replacement.pinData).toBeUndefined();

    const orphaned: StudioFlow = { ...history.present, pinData: { fetch: { status: 200 }, start: { email: 'a@example.com' } } };
    expect(listOrphanPinIds(orphaned)).toEqual(['fetch']);
    expect(
      planPinSync({
        latestPins: orphaned.pinData,
        serverPins: { fetch: { status: 200 }, start: { email: 'a@example.com' } },
        savedNodeIds: new Set(['start', 'crm']),
        suppressedNodeIds: new Set(listOrphanPinIds(orphaned)),
      }),
    ).toEqual([{ nodeId: 'fetch', payload: null }]);

    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toMatch(/const commitFlow = useCallback\(\(candidate: StudioFlow, options\?: \{ preserveJsonDraft\?: boolean \}\) => \{\s*const next = pruneOrphanPins\(candidate\);/);
    expect(workspace).toContain('...listOrphanPinIds(afterLocalPrune)');
  });

  it('centers a node clear of a floating inspector inset 12px from the canvas edge', () => {
    const canvas = { left: 0, right: 800, top: 0, bottom: 600 };
    const inspector = { left: 408, right: 788, top: 12, bottom: 588 };
    const overlap = measureSidePanelOverlap(canvas, [inspector]);
    expect(overlap).toBe(392);
    expect(measureSidePanelOverlap(canvas, [{ left: 408, right: 408, top: 12, bottom: 588 }])).toBe(0);
    expect(measureSidePanelOverlap(canvas, [{ left: 20, right: 300, top: 12, bottom: 588 }])).toBe(0);
    for (const zoom of [0.85, 1]) {
      const nodeX = 1200;
      const targetX = computeVisibleCenterX({ nodeX, nodeWidth: 260, handleExtent: NODE_ADD_HANDLE_EXTENT, overlayWidth: overlap, zoom });
      const toScreen = (flowX: number) => 400 + (flowX - targetX) * zoom;
      expect(toScreen(nodeX)).toBeGreaterThanOrEqual(0);
      expect(toScreen(nodeX + 260 + NODE_ADD_HANDLE_EXTENT)).toBeLessThanOrEqual(inspector.left);
    }
  });

  it('keeps Delete and Backspace away from the React Flow zoom, fit and lock controls', () => {
    const fakeElement = (classes: string[], parent: Element | null): Element => {
      const element = {
        classList: { contains: (name: string) => classes.includes(name) },
        parentElement: parent,
        closest(selector: string): Element | null {
          const classSelectors = selector.split(',').map(part => part.trim()).filter(part => /^\.[\w-]+$/.test(part)).map(part => part.slice(1));
          for (let node: Element | null = element as unknown as Element; node; node = node.parentElement) {
            if (classSelectors.some(name => node!.classList.contains(name))) return node;
          }
          return null;
        },
      };
      return element as unknown as Element;
    };
    const pane = fakeElement(['react-flow__pane'], null);
    const controls = fakeElement(['react-flow__controls'], pane);
    const zoomIn = fakeElement(['react-flow__controls-button', 'react-flow__controls-zoomin'], controls);
    const nokeyControls = fakeElement(['react-flow__controls', 'nokey'], pane);
    const fitView = fakeElement(['react-flow__controls-button', 'react-flow__controls-fitview'], nokeyControls);
    const node = fakeElement(['react-flow__node'], pane);
    const canvas = { contains: () => true };
    expect(isCanvasDeleteTarget(zoomIn, canvas)).toBe(false);
    expect(isCanvasDeleteTarget(fitView, canvas)).toBe(false);
    expect(isCanvasDeleteTarget(node, canvas)).toBe(true);
    expect(resolveDeleteKeyCode({ editable: true, interactiveDelete: true, canvasFocused: isCanvasDeleteTarget(zoomIn, canvas) })).toBeNull();
    const source = read('../../components/FlowCanvas.tsx');
    expect(source).toContain('<Controls className="nokey" />');
    expect(source).toContain("'.nokey, .react-flow__controls, ");
  });

  it('clears the Pinned as test data confirmation once Undo removes that fixture', () => {
    const output = { status: 200, body: { id: 1 } };
    const flow = httpFlow(urlA);
    let history = createHistory(flow);
    history = pushHistory(history, applyLocalPin(flow, 'fetch', output));
    const confirmation = { status: 'saved', valueKey: pinValueKey(output) };
    const currentKey = (present: StudioFlow) => (present.pinData && Object.hasOwn(present.pinData, 'fetch') ? pinValueKey(present.pinData.fetch) : null);
    expect(pinConfirmationVisible(confirmation, currentKey(history.present))).toBe(true);
    history = undoHistory(history);
    expect(pinConfirmationVisible(confirmation, currentKey(history.present))).toBe(false);
    history = pushHistory(history, applyLocalPin(history.present, 'fetch', { status: 500 }));
    expect(pinConfirmationVisible(confirmation, currentKey(history.present))).toBe(false);
    expect(pinConfirmationVisible({ status: 'saving' }, currentKey(history.present))).toBe(false);
    const inspector = read('../../components/NodeInspector.tsx');
    expect(inspector).toContain('{pinConfirmationVisible(visiblePinState, pinnedValueKey) && <span className="studio-muted">Pinned as test data.</span>}');
    expect(inspector).toContain('pinnedValueKey={flow.pinData && Object.hasOwn(flow.pinData, node.id) ? pinValueKey(flow.pinData[node.id]) : null}');
  });

  it('wraps 63-character slugs inside mobile workflow cards', () => {
    const css = read('../../studio.css');
    expect(css).toMatch(/\.studio-flow-card-meta \{[^}]*min-width: 0;[^}]*\}/);
    expect(css).toMatch(/\.studio-flow-card-meta > \* \{\s*min-width: 0;\s*overflow-wrap: anywhere;\s*word-break: break-word;\s*\}/);
    expect(css).toMatch(/\.studio-flow-card > \.studio-live-pill \{\s*flex-shrink: 0;\s*\}/);
    expect(css).toMatch(/\.studio-flow-card-copy \{[^}]*min-width: 0;[^}]*\}/);
    expect(read('../../app/_components/AutomationsPage.tsx')).toContain('<span className="studio-flow-card-meta">\n                          <span className="mono">{flow.slug}</span>');
  });

  it('keeps step-test signatures order-independent and clears handled canvas focus requests', () => {
    const flowA = httpFlow(urlA, { start: { email: 'a@example.com' }, crm: { id: 'c1' } });
    const flowB = httpFlow(urlA, { crm: { id: 'c1' }, start: { email: 'a@example.com' } });
    expect(computeStepTestSignature(flowA, 'fetch')).toBe(computeStepTestSignature(flowB, 'fetch'));
    const canvas = read('../../components/FlowCanvas.tsx');
    expect(canvas).toContain('onFocusNodeHandledRef.current?.(focusNodeRequest.seq);');
    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    expect(workspace).toContain('setFocusNodeRequest(prev => (prev && prev.seq === seq ? null : prev));');
    expect(workspace).toContain('onFocusNodeHandled={handleFocusNodeHandled}');
  });

  it('strips unsanitized pins from step-test definitions and closes flow settings on non-editor tabs and node inserts', async () => {
    const staleFlow = httpFlow(urlB, { fetch: { stale: true } });
    const { calls, testStep } = countingTestStep();
    const outcome = await runStepTest({
      plan: { kind: 'run', pinData: undefined },
      editMode: true,
      flow: staleFlow,
      nodeId: 'crm',
      testStep,
    });
    expect(outcome.kind).toBe('result');
    expect(calls).toHaveLength(1);
    const stepCallOptions = calls[0]?.options as { definition?: unknown; pinData?: unknown } | undefined;
    expect(stepCallOptions?.definition).not.toHaveProperty('pinData');
    expect(stepCallOptions?.pinData).toBeUndefined();

    const workspace = read('../../components/FlowsStudioWorkspace.tsx');
    const updateTabBody = workspace.slice(workspace.indexOf('function updateTab('), workspace.indexOf('function updateMode('));
    expect(updateTabBody).toContain('setSettingsOpen(false);');
    const addBody = workspace.slice(workspace.indexOf('function addPaletteItem('), workspace.indexOf('function addDropItem('));
    expect(addBody).toContain('setSettingsOpen(false);');
    const jumpBody = workspace.slice(workspace.indexOf('function jumpToFirstFinding('), workspace.indexOf('async function handleSaveDraft('));
    expect(jumpBody.indexOf('setSettingsOpen(false);')).toBeGreaterThan(-1);
  });
});
