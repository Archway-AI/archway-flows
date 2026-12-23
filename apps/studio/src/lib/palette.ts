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
