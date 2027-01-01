import {
  BUILTIN_ESTATE_MANIFESTS,
  PROVIDER_MANIFESTS,
  createEstateExtensionRegistry,
  exportTop25ConnectTools,
  type ExtensionManifest,
  type FlowTemplateDescriptor,
  type PinnedConnectToolDescriptor,
} from '@archwayai/flows-extensions';
import { appName } from './app-names';
import { PLAIN_STEPS } from './plain-steps';
import type { StudioFlow, StudioNode } from './types';

export type CapabilityStepKind = 'event' | 'lookup' | 'action';

export interface OptionalCapabilityStep {
  readonly id: string;
  readonly kind: CapabilityStepKind;
  readonly appSlug: string;
  readonly appName: string;
  readonly name: string;
  readonly text: string;
  readonly operation: string;
  readonly schemaHash?: string;
}

export interface UnavailableOptionalStepUsage {
  readonly id: string;
  readonly kind: CapabilityStepKind;
  readonly appSlug: string;
  readonly appName: string;
  readonly name: string;
  readonly operation: string;
  readonly nodeIds: readonly string[];
  readonly ownerNodeIds: readonly string[];
}

export interface TemplateCapabilitySummary {
  readonly unavailableOptionalSteps: readonly UnavailableOptionalStepUsage[];
  readonly hasUnavailableOptionalSteps: boolean;
}

export type TemplateReadinessState = 'ready' | 'needs_account' | 'needs_integration';

export interface TemplateReadinessAccount {
  readonly profileSlug: string;
  readonly displayName?: string;
  readonly enabled: boolean;
  readonly status: string;
  readonly credentialRef?: string;
}

export interface ClassifyTemplateReadinessOptions {
  readonly availableManifests?: readonly ExtensionManifest[];
  readonly liveConnectTools?: readonly PinnedConnectToolDescriptor[];
  readonly connectedAccounts?: readonly TemplateReadinessAccount[] | null;
  readonly standaloneMode?: boolean;
}

export interface TemplateReadinessAssessment {
  readonly state: TemplateReadinessState;
  readonly label: string;
  readonly reason: string;
  readonly requiredTools: readonly string[];
  readonly missingTools: readonly string[];
  readonly missingEvents: readonly string[];
  readonly requiredIntegrations: readonly string[];
  readonly missingAccounts: readonly string[];
  readonly unavailableOptionalSteps: readonly UnavailableOptionalStepUsage[];
}

export const TEMPLATE_READINESS_LABELS: Readonly<Record<TemplateReadinessState, string>> = {
  ready: 'Ready to activate',
  needs_account: 'Requires connected account',
  needs_integration: 'Requires additional integration',
};

export const TEMPLATE_READINESS_ORDER: Readonly<Record<TemplateReadinessState, number>> = {
  ready: 0,
  needs_account: 1,
  needs_integration: 2,
};

let cachedTop25ToolNames: ReadonlySet<string> | null = null;

function top25ToolNames(): ReadonlySet<string> {
  if (!cachedTop25ToolNames) {
    cachedTop25ToolNames = new Set(exportTop25ConnectTools().map(tool => tool.name));
  }
  return cachedTop25ToolNames;
}

function collectTemplateRequirements(definition: Pick<StudioFlow, 'trigger' | 'nodes'> | undefined): {
  readonly tools: readonly string[];
  readonly events: readonly string[];
  readonly secretRefs: readonly string[];
} {
  if (!definition) return { tools: [], events: [], secretRefs: [] };
  const tools = new Set<string>();
  const events = new Set<string>();
  const secretRefs = new Set<string>();

  const walkSecretRefs = (value: unknown, depth: number): void => {
    if (depth > 20 || !value || typeof value !== 'object') return;
    if (!Array.isArray(value) && typeof (value as Record<string, unknown>).$secretRef === 'string') {
      secretRefs.add((value as Record<string, unknown>).$secretRef as string);
    }
    for (const child of Object.values(value)) walkSecretRefs(child, depth + 1);
  };

  const trigger = definition.trigger as Record<string, unknown> | undefined;
  if (trigger && typeof trigger === 'object') {
    if (trigger.type === 'connections_event' && typeof trigger.eventName === 'string' && trigger.eventName.trim()) {
      events.add(trigger.eventName.trim());
    }
    const source = trigger.source;
    if (
      source &&
      typeof source === 'object' &&
      !Array.isArray(source) &&
      (source as Record<string, unknown>).kind === 'connect_tool' &&
      typeof (source as Record<string, unknown>).tool === 'string'
    ) {
      tools.add(((source as Record<string, unknown>).tool as string).trim());
    }
    walkSecretRefs(trigger, 0);
  }

  const visit = (nodes: readonly StudioNode[], depth: number): void => {
    if (depth > 8) return;
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      if (typeof node.tool === 'string' && node.tool.trim()) {
        tools.add(node.tool.trim());
      }
      if (Array.isArray(node.allowedTools)) {
        for (const allowed of node.allowedTools) {
          if (typeof allowed === 'string' && allowed.trim()) tools.add(allowed.trim());
        }
      }
      const { body: _b, definition: _d, nodes: _n, branches: _br, ...own } = node;
      walkSecretRefs(own, 0);
      for (const childList of nestedNodeLists(node)) {
        visit(childList, depth + 1);
      }
    }
  };

  visit(Array.isArray(definition.nodes) ? definition.nodes : [], 0);
  return { tools: [...tools], events: [...events], secretRefs: [...secretRefs] };
}

function connectorSlugForTool(toolName: string): string {
  const normalized = toolName.trim().toLowerCase();
  if (normalized.startsWith('google_sheets_')) return 'google_sheets';
  if (normalized.startsWith('loop_returns_')) return 'loop_returns';
  if (normalized.startsWith('http_webhook_')) return 'http_webhook';
  return normalized.split(/[._:-]/)[0] ?? normalized;
}

function normalizeMatchToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function classifyTemplateReadiness(
  template: Pick<FlowTemplateDescriptor, 'definition'> & { readonly apps?: readonly string[] },
  options: ClassifyTemplateReadinessOptions = {},
): TemplateReadinessAssessment {
  const availableManifests = options.availableManifests ?? DEFAULT_STUDIO_MANIFESTS;
  const liveConnectTools = options.liveConnectTools ?? [];
  const standaloneMode = options.standaloneMode ?? true;
  const definition = template.definition as unknown as Pick<StudioFlow, 'trigger' | 'nodes'> | undefined;

  const { unavailableOptionalSteps } = inspectTemplateCapabilities(template, availableManifests, liveConnectTools);
  const requirements = collectTemplateRequirements(definition);

  const availableTools = new Set<string>(top25ToolNames());
  const availableEvents = new Set<string>();
  for (const tool of liveConnectTools) {
    if (typeof tool?.name === 'string' && tool.name.trim()) {
      availableTools.add(tool.name.trim());
    }
  }
  if (!standaloneMode) {
    const manifestKeys = collectAvailableKeys(availableManifests, liveConnectTools);
    for (const tool of manifestKeys.tools) availableTools.add(tool);
    for (const event of manifestKeys.events) availableEvents.add(event);
  }

  const missingTools = requirements.tools.filter(tool => !availableTools.has(tool));
  const missingEvents = requirements.events.filter(event => !availableEvents.has(event));

  if (missingTools.length > 0 || missingEvents.length > 0 || unavailableOptionalSteps.length > 0) {
    const integrations = new Set<string>();
    for (const step of unavailableOptionalSteps) integrations.add(step.appName);
    for (const tool of missingTools) {
      const slug = connectorSlugForTool(tool);
      const label = appName(slug);
      integrations.add(label === slug ? slug : label);
    }
    if (missingEvents.length > 0) {
      for (const slug of template.apps ?? []) {
        if (slug && slug !== 'flows') integrations.add(appName(slug));
      }
    }
    const integrationList = [...integrations];
    const reason = integrationList.length > 0
      ? `Requires ${integrationList.join(', ')} integration.`
      : 'Requires additional paired services or tools.';
    return {
      state: 'needs_integration',
      label: TEMPLATE_READINESS_LABELS.needs_integration,
      reason,
      requiredTools: requirements.tools,
      missingTools,
      missingEvents,
      requiredIntegrations: integrationList,
      missingAccounts: [],
      unavailableOptionalSteps,
    };
  }

  const connectedAccounts = options.connectedAccounts;
  if (Array.isArray(connectedAccounts)) {
    const activeAccounts = connectedAccounts.filter(account => account.enabled && account.status === 'connected');
    const missingAccounts = new Set<string>();
    const hasMatchingAccount = (token: string): boolean => {
      const target = normalizeMatchToken(token);
      if (!target) return activeAccounts.length > 0;
      return activeAccounts.some(account => {
        const slug = normalizeMatchToken(account.profileSlug);
        const name = normalizeMatchToken(account.displayName ?? '');
        return slug === target || name === target || slug.includes(target) || name.includes(target);
      });
    };

    for (const tool of requirements.tools) {
      const slug = connectorSlugForTool(tool);
      if (!hasMatchingAccount(slug)) {
        missingAccounts.add(appName(slug));
      }
    }
    for (const ref of requirements.secretRefs) {
      const connectMatch = /^connect:([^/]+)\//.exec(ref);
      if (connectMatch?.[1]) {
        if (!hasMatchingAccount(connectMatch[1])) missingAccounts.add(appName(connectMatch[1]));
      } else if (activeAccounts.length === 0) {
        missingAccounts.add('Signing or API credentials');
      }
    }
    if (missingAccounts.size > 0) {
      const accountList = [...missingAccounts];
      return {
        state: 'needs_account',
        label: TEMPLATE_READINESS_LABELS.needs_account,
        reason: `Connect ${accountList.join(', ')} before activating.`,
        requiredTools: requirements.tools,
        missingTools: [],
        missingEvents: [],
        requiredIntegrations: [],
        missingAccounts: accountList,
        unavailableOptionalSteps: [],
      };
    }
  } else if (requirements.secretRefs.length > 0) {
    return {
      state: 'needs_account',
      label: TEMPLATE_READINESS_LABELS.needs_account,
      reason: 'Configure signing or API credentials before activating.',
      requiredTools: requirements.tools,
      missingTools: [],
      missingEvents: [],
      requiredIntegrations: [],
      missingAccounts: ['Signing or API credentials'],
      unavailableOptionalSteps: [],
    };
  }

  return {
    state: 'ready',
    label: TEMPLATE_READINESS_LABELS.ready,
    reason: 'All required tools are available in the active registry.',
    requiredTools: requirements.tools,
    missingTools: [],
    missingEvents: [],
    requiredIntegrations: [],
    missingAccounts: [],
    unavailableOptionalSteps: [],
  };
}

export function sortTemplatesByReadiness<T extends { readonly slug: string }>(
  templates: readonly T[],
  readinessBySlug: ReadonlyMap<string, TemplateReadinessAssessment>,
): T[] {
  return [...templates].sort((a, b) => {
    const orderA = TEMPLATE_READINESS_ORDER[readinessBySlug.get(a.slug)?.state ?? 'ready'];
    const orderB = TEMPLATE_READINESS_ORDER[readinessBySlug.get(b.slug)?.state ?? 'ready'];
    return orderA - orderB;
  });
}

export const DEFAULT_STUDIO_MANIFESTS: readonly ExtensionManifest[] =
  PROVIDER_MANIFESTS as unknown as readonly ExtensionManifest[];

const CATALOG_MANIFESTS: readonly ExtensionManifest[] =
  BUILTIN_ESTATE_MANIFESTS as unknown as readonly ExtensionManifest[];

let cachedCatalogToolHashes: ReadonlyMap<string, string> | null = null;

function catalogToolHashes(): ReadonlyMap<string, string> {
  if (!cachedCatalogToolHashes) {
    const descriptors = createEstateExtensionRegistry('catalog').exportConnectToolDescriptors();
    cachedCatalogToolHashes = new Map(
      Object.entries(descriptors).map(([name, descriptor]) => [name, descriptor.schemaHash]),
    );
  }
  return cachedCatalogToolHashes;
}

function buildCapabilityStep(
  manifest: ExtensionManifest,
  kind: CapabilityStepKind,
  item: { readonly id: string; readonly title: string; readonly description?: string },
  operation: string,
): OptionalCapabilityStep {
  const plain = Object.hasOwn(PLAIN_STEPS, item.id) ? PLAIN_STEPS[item.id] : undefined;
  const known = appName(manifest.appSlug);
  const label = known === manifest.appSlug ? manifest.title : known;
  return {
    id: item.id,
    kind,
    appSlug: manifest.appSlug,
    appName: label,
    name: plain?.name ?? item.title,
    text: plain?.text ?? item.description ?? '',
    operation,
    schemaHash: kind === 'event' ? undefined : catalogToolHashes().get(operation),
  };
}

function collectAvailableKeys(
  manifests: readonly ExtensionManifest[],
  liveConnectTools: readonly PinnedConnectToolDescriptor[] = [],
): { readonly events: ReadonlySet<string>; readonly tools: ReadonlySet<string> } {
  const events = new Set<string>();
  const tools = new Set<string>();
  for (const manifest of manifests) {
    if (!manifest || typeof manifest !== 'object') continue;
    for (const trigger of Array.isArray(manifest.triggers) ? manifest.triggers : []) {
      if (typeof trigger?.eventName === 'string') events.add(trigger.eventName);
    }
    for (const query of Array.isArray(manifest.queries) ? manifest.queries : []) {
      const op = query?.connectToolName ?? query?.toolOrOperation;
      if (typeof op === 'string') tools.add(op);
    }
    for (const action of Array.isArray(manifest.actions) ? manifest.actions : []) {
      const op = action?.connectToolName ?? action?.toolOrOperation;
      if (typeof op === 'string') tools.add(op);
    }
  }
  for (const tool of liveConnectTools) {
    if (typeof tool?.name === 'string' && tool.name.trim()) tools.add(tool.name.trim());
  }
  return { events, tools };
}

export function listUnavailableOptionalStepsForManifest(
  manifest: ExtensionManifest,
  liveConnectTools: readonly PinnedConnectToolDescriptor[] = [],
): readonly OptionalCapabilityStep[] {
  const catalog = CATALOG_MANIFESTS.find(entry => entry.appSlug === manifest.appSlug);
  if (!catalog) return [];
  const available = collectAvailableKeys([manifest], liveConnectTools);
  const missing: OptionalCapabilityStep[] = [];
  for (const trigger of catalog.triggers) {
    if (!available.events.has(trigger.eventName)) {
      missing.push(buildCapabilityStep(catalog, 'event', trigger, trigger.eventName));
    }
  }
  for (const query of catalog.queries) {
    const op = query.connectToolName ?? query.toolOrOperation;
    if (!available.tools.has(op)) {
      missing.push(buildCapabilityStep(catalog, 'lookup', query, op));
    }
  }
  for (const action of catalog.actions) {
    const op = action.connectToolName ?? action.toolOrOperation;
    if (!available.tools.has(op)) {
      missing.push(buildCapabilityStep(catalog, 'action', action, op));
    }
  }
  return missing;
}

export function listUnavailableOptionalSteps(
  availableManifests: readonly ExtensionManifest[] = DEFAULT_STUDIO_MANIFESTS,
  liveConnectTools: readonly PinnedConnectToolDescriptor[] = [],
): readonly OptionalCapabilityStep[] {
  const available = collectAvailableKeys(availableManifests, liveConnectTools);
  const missing: OptionalCapabilityStep[] = [];
  for (const catalog of CATALOG_MANIFESTS) {
    for (const trigger of catalog.triggers) {
      if (!available.events.has(trigger.eventName)) {
        missing.push(buildCapabilityStep(catalog, 'event', trigger, trigger.eventName));
      }
    }
    for (const query of catalog.queries) {
      const op = query.connectToolName ?? query.toolOrOperation;
      if (!available.tools.has(op)) {
        missing.push(buildCapabilityStep(catalog, 'lookup', query, op));
      }
    }
    for (const action of catalog.actions) {
      const op = action.connectToolName ?? action.toolOrOperation;
      if (!available.tools.has(op)) {
        missing.push(buildCapabilityStep(catalog, 'action', action, op));
      }
    }
  }
  return missing;
}

function asNodeList(value: unknown): StudioNode[] {
  if (Array.isArray(value)) {
    return value.filter((entry): entry is StudioNode => Boolean(entry) && typeof entry === 'object');
  }
  if (value && typeof value === 'object' && Array.isArray((value as { nodes?: unknown }).nodes)) {
    return asNodeList((value as { nodes: unknown }).nodes);
  }
  return [];
}

function nestedNodeLists(node: StudioNode): StudioNode[][] {
  const lists: StudioNode[][] = [asNodeList(node.body), asNodeList(node.definition), asNodeList(node.nodes)];
  if (Array.isArray(node.branches)) {
    for (const branch of node.branches) lists.push(asNodeList(branch));
  }
  return lists;
}

export function inspectFlowUnavailableOptionalSteps(
  flow: Pick<StudioFlow, 'trigger' | 'nodes'>,
  availableManifests: readonly ExtensionManifest[] = DEFAULT_STUDIO_MANIFESTS,
  liveConnectTools: readonly PinnedConnectToolDescriptor[] = [],
): readonly UnavailableOptionalStepUsage[] {
  const unavailable = listUnavailableOptionalSteps(availableManifests, liveConnectTools);
  if (unavailable.length === 0) return [];
  const byEvent = new Map<string, OptionalCapabilityStep>();
  const byTool = new Map<string, OptionalCapabilityStep>();
  for (const step of unavailable) {
    if (step.kind === 'event') byEvent.set(step.operation, step);
    else byTool.set(step.operation, step);
  }

  const hits = new Map<
    string,
    { readonly step: OptionalCapabilityStep; readonly nodeIds: Set<string>; readonly ownerNodeIds: Set<string> }
  >();
  const record = (step: OptionalCapabilityStep, nodeId: string, ownerNodeId: string) => {
    const existing = hits.get(step.id);
    if (existing) {
      existing.nodeIds.add(nodeId);
      existing.ownerNodeIds.add(ownerNodeId);
    } else {
      hits.set(step.id, { step, nodeIds: new Set([nodeId]), ownerNodeIds: new Set([ownerNodeId]) });
    }
  };

  if (flow.trigger && flow.trigger.type === 'connections_event' && typeof flow.trigger.eventName === 'string') {
    const missingEvent = byEvent.get(flow.trigger.eventName);
    if (missingEvent) {
      const triggerId = typeof flow.trigger.id === 'string' && flow.trigger.id ? flow.trigger.id : 'start';
      record(missingEvent, triggerId, triggerId);
    }
  }

  const visit = (nodes: readonly StudioNode[], ownerNodeId: string | undefined, depth: number) => {
    if (depth > 8) return;
    for (const node of nodes) {
      if (!node || typeof node !== 'object') continue;
      const nodeId = typeof node.id === 'string' && node.id ? node.id : 'step';
      const owner = ownerNodeId ?? nodeId;
      if (typeof node.tool === 'string') {
        const missingTool = byTool.get(node.tool);
        if (missingTool) record(missingTool, nodeId, owner);
      }
      if (Array.isArray(node.allowedTools)) {
        for (const allowed of node.allowedTools) {
          if (typeof allowed === 'string') {
            const missingTool = byTool.get(allowed);
            if (missingTool) record(missingTool, nodeId, owner);
          }
        }
      }
      for (const childList of nestedNodeLists(node)) {
        visit(childList, owner, depth + 1);
      }
    }
  };

  visit(Array.isArray(flow.nodes) ? flow.nodes : [], undefined, 0);

  return [...hits.values()].map(({ step, nodeIds, ownerNodeIds }) => ({
    id: step.id,
    kind: step.kind,
    appSlug: step.appSlug,
    appName: step.appName,
    name: step.name,
    operation: step.operation,
    nodeIds: [...nodeIds],
    ownerNodeIds: [...ownerNodeIds],
  }));
}

export function inspectTemplateCapabilities(
  template: Pick<FlowTemplateDescriptor, 'definition'>,
  availableManifests: readonly ExtensionManifest[] = DEFAULT_STUDIO_MANIFESTS,
  liveConnectTools: readonly PinnedConnectToolDescriptor[] = [],
): TemplateCapabilitySummary {
  const definition = template.definition as unknown as Pick<StudioFlow, 'trigger' | 'nodes'> | undefined;
  const unavailableOptionalSteps = definition
    ? inspectFlowUnavailableOptionalSteps(definition, availableManifests, liveConnectTools)
    : [];
  return {
    unavailableOptionalSteps,
    hasUnavailableOptionalSteps: unavailableOptionalSteps.length > 0,
  };
}
