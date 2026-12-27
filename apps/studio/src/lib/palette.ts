import { WEBHOOK_PROVIDERS } from '@archwayai/flows-config';
import { BUILTIN_ESTATE_MANIFESTS, ExtensionRegistry, computeToolDigest, exportTop25ConnectTools, type ExtensionManifest, type JsonSchema, type PinnedConnectToolDescriptor } from '@archwayai/flows-extensions';
import { ensureBrowserBuffer } from './browser-shims/ensure-buffer';
import type { PaletteCategory, PaletteItem, StudioNode } from './types';
ensureBrowserBuffer();

const TOP25_TOOL_BY_NAME = new Map(exportTop25ConnectTools().map(tool => [tool.name, tool]));

const core: [PaletteCategory, string, string][] = [
  ['Triggers', 'manual', 'Manual trigger'], ['Triggers', 'webhook', 'Webhook trigger'], ['Triggers', 'schedule', 'Schedule trigger'], ['Triggers', 'poll', 'Polling trigger'], ['Triggers', 'form', 'Form trigger'], ['Triggers', 'chat', 'Chat trigger'], ['Triggers', 'connections_event', 'Connections event'], ['Triggers', 'subflow', 'Subflow trigger'], ['Triggers', 'mcp_tool', 'MCP tool trigger'],
  ['Control flow', 'branch', 'Branch'], ['Control flow', 'switch', 'Switch'], ['Control flow', 'wait', 'Wait'], ['Control flow', 'hold_until', 'Hold until'], ['Control flow', 'for_each', 'For each'], ['Control flow', 'parallel', 'Parallel'], ['Control flow', 'merge', 'Merge'], ['Control flow', 'subflow', 'Run subflow'], ['Control flow', 'stop_and_error', 'Stop with error'], ['Control flow', 'noop', 'No operation'],
  ['Data shaping', 'transform', 'Transform'], ['Data shaping', 'split_out', 'Split out'], ['Data shaping', 'aggregate', 'Aggregate'], ['Data shaping', 'sort', 'Sort'], ['Data shaping', 'limit', 'Limit'], ['Data shaping', 'dedupe', 'Deduplicate'], ['Data shaping', 'compare_datasets', 'Compare datasets'],
  ['Governance', 'approval', 'Approval'], ['HTTP & webhooks', 'http_request', 'HTTP request'], ['HTTP & webhooks', 'respond_to_webhook', 'Respond to webhook'], ['AI & compute', 'agent', 'Agent'], ['AI & compute', 'code', 'Code'], ['AI & compute', 'cli', 'CLI'],
];
export function generateDefaultsFromSchema(schema: JsonSchema | undefined): unknown {
  if (!schema || typeof schema !== 'object') return undefined;
  if (schema.default !== undefined) return structuredClone(schema.default);
  if (Array.isArray(schema.enum) && schema.enum.length) return structuredClone(schema.enum[0]);
  switch (schema.type) {
    case 'object': return Object.fromEntries(Object.entries(schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties) ? schema.properties : {}).flatMap(([key, value]) => { const result = generateDefaultsFromSchema(value && typeof value === 'object' && !Array.isArray(value) ? value as JsonSchema : undefined); return result === undefined ? [] : [[key, result]]; }));
    case 'array': return [];
    case 'string': return '';
    case 'integer': case 'number': return typeof schema.minimum === 'number' ? Math.max(0, schema.minimum) : 0;
    case 'boolean': return false;
    default: return undefined;
  }
}
const coreDefaults: Record<string, Record<string, unknown>> = {
  poll: {
    intervalSec: 300,
    source: {
      kind: 'http_request',
      method: 'GET',
      url: 'https://api.example.com/events',
      cursorQueryParam: 'after',
    },
    itemsPath: 'items',
    cursorPath: 'next_cursor',
    dedupeKeyPath: 'id',
    maxItemsPerPoll: 50,
  },
  form: {
    authMode: 'public_signed',
    title: 'Intake form',
    submitLabel: 'Submit',
    fields: [{ name: 'summary', label: 'Summary', type: 'string', required: true }],
  },
  chat: {
    authMode: 'public_signed',
    welcomeMessage: 'How can I help?',
    maxMessageBytes: 4096,
  },
  branch: { condition: { op: 'exists', path: 'trigger.properties', value: true } },
  switch: {
    cases: [
      { port: 'case_a', condition: { op: 'exists', path: 'trigger.properties', value: true } },
      { port: 'case_b', condition: { op: 'exists', path: 'trigger.properties', value: false } },
    ],
  },
  wait: { durationSec: 3600 },
  hold_until: { eventName: 'order_paid', timeoutSec: 86400 },
  for_each: { items: { $expr: 'trigger.properties.items' } },
  parallel: { branches: ['branch_a', 'branch_b'] },
  merge: { mode: 'wait_all_reachable' },
  approval: { ledgerAction: 'org.action.review', risk: 'high', expiresInSec: 86400 },
  http_request: { method: 'GET', url: 'https://example.com', sideEffects: 'none' },
  agent: { allowedTools: ['commerce_get_order'], maxSteps: 6, timeoutMs: 30000, outputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  code: { language: 'javascript', code: 'export default function run(input) {\n  return input;\n}', input: { $expr: 'trigger' } },
  cli: { runnerQueue: 'flows-runner-default', risk: 'high' },
};

export function generateUniqueNodeId(base: string, existingIds: Iterable<string>): string {
  const existing = new Set(existingIds);
  const cleaned = base
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^[^a-z_]+/, '')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 52) || 'step';
  const root = /^[a-z_]/.test(cleaned) ? cleaned : `step_${cleaned}`;
  if (!existing.has(root)) return root;
  let counter = 2;
  while (existing.has(`${root}_${counter}`)) counter += 1;
  return `${root}_${counter}`;
}

export function buildNodePalette(manifests: readonly ExtensionManifest[] = BUILTIN_ESTATE_MANIFESTS as unknown as readonly ExtensionManifest[], connectTools: readonly PinnedConnectToolDescriptor[] = [], onWarning?: (message: string) => void): PaletteItem[] {
  const items: PaletteItem[] = core.map(([category, type, title]) => ({
    id: `core:${type}:${category}`,
    title,
    category,
    type,
    ...(coreDefaults[type] ? { defaults: structuredClone(coreDefaults[type]) } : {}),
  }));
  for (const provider of WEBHOOK_PROVIDERS) {
    if (provider.id === 'archway') continue;
    items.push({
      id: `webhook-provider:${provider.id}`,
      title: `${provider.name} webhook`,
      description: provider.setupSummary,
      category: 'Triggers',
      type: 'webhook',
      defaults: { provider: provider.id },
    });
  }
  const registry = new ExtensionRegistry();
  const validManifests: ExtensionManifest[] = [];
  for (const manifest of manifests) {
    const result = registry.register(manifest);
    if (result.ok) validManifests.push(result.manifest);
    else onWarning?.(`Skipped invalid extension: ${result.findings.map(finding => finding.message).join('; ')}`);
  }
  const descriptors = registry.exportConnectToolDescriptors();
  for (const manifest of validManifests) {
    for (const trigger of manifest.triggers) {
      items.push({
        id: `extension:${trigger.id}`,
        title: trigger.title,
        description: trigger.description,
        category: 'Triggers',
        type: 'connections_event',
        defaults: { eventName: trigger.eventName },
        appSlug: manifest.appSlug,
        inputSchema: trigger.propertiesSchema,
      });
    }
    for (const [kind, entries] of [['query', manifest.queries], ['action', manifest.actions]] as const) {
      for (const entry of entries) {
        const descriptor = descriptors[entry.connectToolName ?? entry.toolOrOperation];
        if (!descriptor) { onWarning?.(`Missing tool descriptor for ${entry.id}`); continue; }
        items.push({
          id: `extension:${entry.id}`,
          title: entry.title,
          description: entry.description ?? entry.title,
          category: 'Extensions',
          type: 'connect_tool',
          inputSchema: entry.inputSchema,
          outputSchema: entry.outputSchema,
          schemaHash: descriptor.schemaHash,
          appSlug: manifest.appSlug,
          toolName: descriptor.name,
          sideEffects: entry.sideEffects,
          defaultRisk: descriptor.defaultRisk,
          extensionId: entry.id,
          kind,
          pickers: manifest.pickers,
        });
      }
    }
  }
  for (const tool of connectTools) {
    const digest =
      typeof tool.schemaHash === 'string' && /^sha256:[0-9a-f]{64}$/.test(tool.schemaHash)
        ? tool.schemaHash
        : computeToolDigest(tool);
    const curated = TOP25_TOOL_BY_NAME.get(tool.name);
    const verifiedCurated = curated && curated.schemaHash === digest ? curated : undefined;
    items.push({
      id: `connect:${tool.name}`,
      title: tool.name,
      description: tool.description,
      category: 'Connect tools',
      type: 'connect_tool',
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      schemaHash: digest,
      toolName: tool.name,
      sideEffects: verifiedCurated ? verifiedCurated.sideEffects : 'non_idempotent',
      ...(verifiedCurated
        ? { appSlug: verifiedCurated.connectorSlug, defaultRisk: verifiedCurated.defaultRisk, kind: verifiedCurated.kind }
        : {}),
    });
  }
  return items;
}
export function filterNodePalette(items: readonly PaletteItem[], query = '', category?: PaletteCategory | 'All'): PaletteItem[] {
  const search = query.trim().toLocaleLowerCase();
  return items.filter(item => (!category || category === 'All' || item.category === category) && (!search || `${item.title} ${item.description ?? ''} ${item.type} ${item.toolName ?? ''} ${item.appSlug ?? ''} ${item.category}`.toLocaleLowerCase().includes(search)));
}
export function buildTop25ConnectorPaletteItems(): PaletteItem[] {
  return exportTop25ConnectTools().map(tool => ({
    id: `top25:${tool.name}`,
    title: tool.name,
    description: tool.description,
    category: 'Connect tools',
    type: 'connect_tool',
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    schemaHash: tool.schemaHash,
    appSlug: tool.connectorSlug,
    toolName: tool.name,
    sideEffects: tool.sideEffects,
    defaultRisk: tool.defaultRisk,
    kind: tool.kind,
  }));
}

export function createNodeFromPaletteItem(item: PaletteItem, id: string): StudioNode {
  const defaults = generateDefaultsFromSchema(item.inputSchema);
  return {
    ...structuredClone(item.defaults ?? {}),
    id,
    type: item.type,
    ...(defaults !== undefined && item.category !== 'Triggers' ? { args: defaults } : {}),
    ...(typeof item.toolName === 'string' ? { tool: item.toolName } : {}),
    ...(item.schemaHash ? { schemaHash: item.schemaHash } : {}),
    ...(typeof item.sideEffects === 'string' ? { sideEffects: item.sideEffects } : {}),
  };
}

export type PaletteTaxonomyId = 'ai' | 'apps' | 'data' | 'flow' | 'core' | 'human' | 'triggers';

export interface PaletteGroup {
  id: string;
  title: string;
  description: string;
  appSlug?: string;
  items: PaletteItem[];
}

export interface PaletteTaxonomyCategory {
  id: PaletteTaxonomyId;
  title: string;
  description: string;
  count: number;
  items: PaletteItem[];
  groups: PaletteGroup[];
}

const TAXONOMY_ORDER: readonly (readonly [PaletteTaxonomyId, string, string])[] = [
  ['ai', 'AI', 'Build autonomous agents, summarize or classify data'],
  ['apps', 'Action in an app', 'Run tools in Archway apps, Shopify, Stripe, Slack, CRM, and more'],
  ['data', 'Data transformation', 'Transform, split out, aggregate, sort, limit, dedupe, compare'],
  ['flow', 'Flow', 'Branch, switch, merge, wait, hold until, loop, parallel, subflow'],
  ['core', 'Core', 'Run JavaScript/WASM code, HTTP requests, webhook reply, CLI, no-op'],
  ['human', 'Human review', 'Require Action Ledger approval before governed mutations'],
  ['triggers', 'Triggers', 'Manual, webhooks, schedules, polling, forms, chat, events, MCP'],
];

const ARCHWAY_APP_LABELS: readonly (readonly [string, string])[] = [
  ['commerce', 'Archway Commerce'],
  ['subscriptions', 'Archway Subscriptions'],
  ['reviews', 'Archway Reviews'],
  ['campaigns', 'Archway Campaigns'],
  ['convert', 'Archway Convert'],
  ['helpdesk', 'Archway Help Desk'],
  ['crm', 'Archway CRM'],
  ['connections', 'Archway Connections'],
];

const EXTERNAL_APP_LABELS: readonly (readonly [string, string])[] = [
  ['shopify', 'Shopify'],
  ['stripe', 'Stripe'],
  ['slack', 'Slack'],
  ['gorgias', 'Gorgias'],
  ['zendesk', 'Zendesk'],
  ['klaviyo', 'Klaviyo'],
  ['resend', 'Resend'],
  ['postmark', 'Postmark'],
  ['twilio', 'Twilio'],
  ['intercom', 'Intercom'],
  ['linear', 'Linear'],
  ['github', 'GitHub'],
  ['hubspot', 'HubSpot'],
  ['google_sheets', 'Google Sheets'],
  ['postgres', 'Postgres'],
  ['airtable', 'Airtable'],
  ['salesforce', 'Salesforce'],
  ['notion', 'Notion'],
  ['jira', 'Jira'],
  ['shipstation', 'ShipStation'],
  ['recharge', 'Recharge'],
  ['loop_returns', 'Loop Returns'],
  ['attentive', 'Attentive'],
  ['segment', 'Segment'],
  ['http_webhook', 'HTTP webhooks'],
];

const APP_LABELS = new Map<string, string>([...ARCHWAY_APP_LABELS, ...EXTERNAL_APP_LABELS]);
const APP_RANK = new Map<string, number>([...ARCHWAY_APP_LABELS, ...EXTERNAL_APP_LABELS].map(([slug], index) => [slug, index]));
const FLOW_TYPES = new Set(['branch', 'switch', 'wait', 'hold_until', 'for_each', 'parallel', 'merge', 'subflow', 'stop_and_error']);
const DATA_TYPES = new Set(['transform', 'split_out', 'aggregate', 'sort', 'limit', 'dedupe', 'compare_datasets']);
const CORE_TYPES = new Set(['code', 'http_request', 'respond_to_webhook', 'cli', 'noop']);
const AI_TYPES = new Set(['agent', 'agent_loop']);

function humanizeSlug(slug: string): string {
  return slug.split(/[_.-]+/).filter(Boolean).map(part => part.charAt(0).toUpperCase() + part.slice(1)).join(' ');
}

export function resolvePaletteAppSlug(item: PaletteItem): string | undefined {
  if (item.appSlug) return item.appSlug;
  const name = item.toolName ?? '';
  if (!name) return undefined;
  const lower = name.toLowerCase();
  for (const slug of APP_LABELS.keys()) {
    if (lower.startsWith(`${slug}.`) || lower.startsWith(`${slug}_`)) return slug;
  }
  const prefix = lower.split(/[._]/)[0];
  return prefix || undefined;
}

export function paletteAppLabel(slug: string): string {
  return APP_LABELS.get(slug) ?? humanizeSlug(slug);
}

export function classifyPaletteItem(item: PaletteItem): PaletteTaxonomyId {
  if (item.category === 'Triggers') return 'triggers';
  if (item.type === 'connect_tool' || item.category === 'Extensions' || item.category === 'Connect tools') {
    return AI_TYPES.has(item.type) ? 'ai' : 'apps';
  }
  if (AI_TYPES.has(item.type)) return 'ai';
  if (item.type === 'approval' || item.category === 'Governance') return 'human';
  if (DATA_TYPES.has(item.type)) return 'data';
  if (FLOW_TYPES.has(item.type)) return 'flow';
  if (CORE_TYPES.has(item.type)) return 'core';
  if (item.category === 'Data shaping') return 'data';
  if (item.category === 'Control flow') return 'flow';
  if (item.category === 'AI & compute') return 'ai';
  return 'core';
}

export function describePaletteItemSource(item: PaletteItem): string {
  const slug = resolvePaletteAppSlug(item);
  if (slug && (item.type === 'connect_tool' || item.type === 'connections_event')) return paletteAppLabel(slug);
  if (item.id.startsWith('webhook-provider:')) return 'Webhook';
  const id = classifyPaletteItem(item);
  return TAXONOMY_ORDER.find(([key]) => key === id)?.[1] ?? item.category;
}

function sortGroups(groups: PaletteGroup[]): PaletteGroup[] {
  return groups.sort((a, b) => {
    const rankA = a.appSlug !== undefined ? (APP_RANK.get(a.appSlug) ?? Number.MAX_SAFE_INTEGER) : -1;
    const rankB = b.appSlug !== undefined ? (APP_RANK.get(b.appSlug) ?? Number.MAX_SAFE_INTEGER) : -1;
    return rankA - rankB || a.title.localeCompare(b.title);
  });
}

function groupAppItems(items: readonly PaletteItem[]): PaletteGroup[] {
  const bySlug = new Map<string, PaletteItem[]>();
  for (const item of items) {
    const slug = resolvePaletteAppSlug(item) ?? 'other';
    bySlug.set(slug, [...(bySlug.get(slug) ?? []), item]);
  }
  return sortGroups(
    [...bySlug.entries()].flatMap(([slug, entries]) => {
      const group = (items: PaletteItem[], suffix = '', label = ''): PaletteGroup => {
        const queries = items.filter(entry => entry.kind === 'query').length;
        const actions = items.length - queries;
        return {
          id: `app:${slug}${suffix}`,
          title: paletteAppLabel(slug) + label,
          description: `${actions} action${actions === 1 ? '' : 's'}${queries ? ` · ${queries} quer${queries === 1 ? 'y' : 'ies'}` : ''}`,
          appSlug: slug,
          items,
        };
      };
      if (slug !== 'subscriptions') return [group(entries)];

      // Keep each report beside its direct counterpart. Only use registered
      // extension queries here, never a similarly named live tool or trigger.
      const prefix = 'archway-subscriptions-reports__';
      const reports = new Set<string>();
      for (const entry of entries) {
        if (entry.extensionId && entry.kind === 'query' && entry.toolName?.startsWith(prefix)) {
          reports.add(entry.toolName);
          reports.add(entry.toolName.slice(prefix.length));
        }
      }
      const main: PaletteItem[] = [];
      const reads: PaletteItem[] = [];
      for (const entry of entries) {
        if (entry.extensionId && entry.kind === 'query' && entry.toolName && reports.has(entry.toolName)) {
          reads.push(entry);
        } else {
          main.push(entry);
        }
      }
      return [
        ...(main.length ? [group(main)] : []),
        ...(reads.length ? [group(reads, ':reports', ' reports')] : []),
      ];
    }),
  );
}

function groupTriggerItems(items: readonly PaletteItem[]): PaletteGroup[] {
  const coreTriggers = items.filter(item => item.id.startsWith('core:'));
  const providers = items.filter(item => item.id.startsWith('webhook-provider:'));
  const appEvents = items.filter(item => !item.id.startsWith('core:') && !item.id.startsWith('webhook-provider:'));
  const groups: PaletteGroup[] = [];
  if (coreTriggers.length) {
    groups.push({ id: 'triggers:core', title: 'Core triggers', description: 'Manual, webhook, schedule, polling, form, chat, subflow, MCP', items: coreTriggers });
  }
  if (providers.length) {
    groups.push({ id: 'triggers:webhook-providers', title: 'Webhook providers', description: `${providers.length} verified provider webhooks`, items: providers });
  }
  const eventGroups = groupAppItems(appEvents).map(group => ({
    ...group,
    id: `triggers:${group.id}`,
    title: `${group.title} events`,
    description: `${group.items.length} event trigger${group.items.length === 1 ? '' : 's'}`,
  }));
  return [...groups, ...eventGroups];
}

export function buildPaletteTaxonomy(
  items: readonly PaletteItem[],
  options: { excludeTriggers?: boolean } = {},
): PaletteTaxonomyCategory[] {
  const buckets = new Map<PaletteTaxonomyId, PaletteItem[]>(TAXONOMY_ORDER.map(([id]) => [id, []]));
  for (const item of items) {
    if (options.excludeTriggers && isTriggerPaletteItem(item)) continue;
    buckets.get(classifyPaletteItem(item))!.push(item);
  }
  const categories = TAXONOMY_ORDER.map(([id, title, description]) => {
    const entries = buckets.get(id)!;
    const groups = id === 'apps' ? groupAppItems(entries) : id === 'triggers' ? groupTriggerItems(entries) : [];
    return { id, title, description, count: entries.length, items: entries, groups };
  });
  return options.excludeTriggers ? categories.filter(category => category.count > 0) : categories;
}

export interface PaletteSearchResult {
  item: PaletteItem;
  badge: string;
}

export function searchPaletteItems(items: readonly PaletteItem[], query: string): PaletteSearchResult[] {
  const search = query.trim().toLocaleLowerCase();
  if (!search) return [];
  return items.flatMap(item => {
    const badge = describePaletteItemSource(item);
    return filterNodePalette([item], search).length || badge.toLocaleLowerCase().includes(search) ? [{ item, badge }] : [];
  });
}

export function isTriggerPaletteItem(item: PaletteItem): boolean {
  return item.category === 'Triggers';
}

export function resolvePickerItems(items: readonly PaletteItem[], contextual: boolean, splicing = false): readonly PaletteItem[] {
  if (!contextual) return items;
  return items.filter(item => !isTriggerPaletteItem(item) && !(splicing && item.type === 'stop_and_error'));
}

export function isImeComposingKeyEvent(event: { nativeEvent?: { isComposing?: boolean }; keyCode?: number }): boolean {
  return event.nativeEvent?.isComposing === true || event.keyCode === 229;
}

export function nextPickerIndex(current: number, delta: 1 | -1, count: number): number {
  if (count <= 0) return -1;
  if (delta === 1) return current < 0 || current >= count - 1 ? 0 : current + 1;
  if (current < 0) return count - 1;
  return current - 1;
}

export type PickerEscapeAction = 'clear-search' | 'back' | 'close';

export function resolvePickerOpener<T>(
  previous: T | null,
  candidate: T | null,
  context: { isBody: boolean; insidePicker: boolean },
): T | null {
  return candidate !== null && !context.isBody && !context.insidePicker ? candidate : previous;
}

export function resolvePickerEscape(state: { searching: boolean; depth: number }): PickerEscapeAction {
  if (state.searching) return 'clear-search';
  return state.depth > 0 ? 'back' : 'close';
}
