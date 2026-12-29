import {
  BUILTIN_ESTATE_MANIFESTS,
  PROVIDER_MANIFESTS,
  createEstateExtensionRegistry,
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
