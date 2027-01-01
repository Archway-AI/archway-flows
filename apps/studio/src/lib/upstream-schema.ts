import { KERNEL_EXPR_FUNCTIONS, getWebhookProvider, parseKernelExpr, readPath } from '@archwayai/flows-config';
import {
  computeToolDigest,
  inferJsonSchemaFromSamples,
  mergeInferredSchemas,
  type ObservedSchemaEntry,
  type PinnedConnectToolDescriptor,
} from '@archwayai/flows-extensions';
import type {
  ExtensionManifest,
  StudioFlow,
  StudioNode,
  StudioObservedNodeMetadata,
  StudioObservedSchemas,
  StudioRunStep,
} from './types';

export interface UpstreamPath {
  path: string;
  type?: string;
  description?: string;
  group: 'typed' | 'recorded' | 'functions';
  sourceId?: string;
  sourceLabel?: string;
  fieldLabel?: string;
  sampleValue?: unknown;
  sampleSource?: 'pinned' | 'recorded' | 'schema';
}

const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
const safeFieldKey = (key: string) => /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(key) && !forbidden.has(key);
const safeStepKey = (key: string) => /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(key) && !forbidden.has(key);

export function isEligibleRecordedStep(step: StudioRunStep): boolean {
  if (
    step.usedPinData ||
    step.skippedWrite ||
    step.status === 'skipped' ||
    step.outputCleared ||
    step.outputTruncated ||
    step.output === undefined ||
    step.output === null
  ) {
    return false;
  }
  if (
    typeof step.output === 'object' &&
    !Array.isArray(step.output) &&
    (step.output as Record<string, unknown>).dryRun === true &&
    (step.output as Record<string, unknown>).simulated === true
  ) {
    return false;
  }
  if (
    typeof step.output === 'object' &&
    !Array.isArray(step.output) &&
    Object.hasOwn(step.output, '$blobRef')
  ) {
    return false;
  }
  return true;
}

const SCHEMA_HASH_RE = /^sha256:[0-9a-f]{64}$/;

function resolveManifestToolHash(tool: {
  schemaHash?: unknown;
  connectToolName?: string;
  toolOrOperation?: string;
  title?: string;
  description?: string;
  sideEffects?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
}): string | undefined {
  if (typeof tool.schemaHash === 'string' && SCHEMA_HASH_RE.test(tool.schemaHash)) {
    return tool.schemaHash;
  }
  const name = tool.connectToolName ?? tool.toolOrOperation;
  if (
    typeof name !== 'string' ||
    !name.trim() ||
    !tool.inputSchema ||
    typeof tool.inputSchema !== 'object' ||
    Array.isArray(tool.inputSchema)
  ) {
    return undefined;
  }
  const effects = tool.sideEffects;
  const readOnly = effects === 'none';
  const annotations =
    typeof effects === 'string'
      ? {
          readOnlyHint: readOnly,
          destructiveHint: effects === 'non_idempotent',
          idempotentHint: effects !== 'non_idempotent',
          openWorldHint: true,
        }
      : undefined;
  try {
    return computeToolDigest({
      name,
      description: tool.description ?? tool.title,
      inputSchema: tool.inputSchema as Record<string, unknown>,
      outputSchema:
        tool.outputSchema && typeof tool.outputSchema === 'object' && !Array.isArray(tool.outputSchema)
          ? (tool.outputSchema as Record<string, unknown>)
          : undefined,
      annotations,
    });
  } catch {
    return undefined;
  }
}

function resolveDescriptorHash(descriptor: PinnedConnectToolDescriptor): string | undefined {
  if (typeof descriptor.schemaHash === 'string' && SCHEMA_HASH_RE.test(descriptor.schemaHash)) {
    return descriptor.schemaHash;
  }
  try {
    return computeToolDigest(descriptor);
  } catch {
    return undefined;
  }
}

export function resolveStudioToolOutputSchema(
  toolName: string,
  manifests: readonly ExtensionManifest[],
  connectTools: readonly PinnedConnectToolDescriptor[],
  pinnedSchemaHash?: string,
): unknown {
  const hasPinArg = typeof pinnedSchemaHash === 'string' && pinnedSchemaHash.trim().length > 0;
  const validPin = hasPinArg && SCHEMA_HASH_RE.test(pinnedSchemaHash) ? pinnedSchemaHash : undefined;
  if (hasPinArg && !validPin) {
    return undefined;
  }
  const liveCandidates = connectTools.filter(tool => tool?.name === toolName);
  let manifestTool:
    | {
        schemaHash?: unknown;
        connectToolName?: string;
        toolOrOperation?: string;
        title?: string;
        description?: string;
        sideEffects?: string;
        inputSchema?: unknown;
        outputSchema?: unknown;
      }
    | undefined;
  for (const manifest of manifests) {
    for (const tool of [...(manifest.queries ?? []), ...(manifest.actions ?? [])]) {
      if ((tool.connectToolName ?? tool.toolOrOperation) === toolName) {
        manifestTool = tool as unknown as typeof manifestTool;
        break;
      }
    }
    if (manifestTool) break;
  }
  const manifestHash = manifestTool ? resolveManifestToolHash(manifestTool) : undefined;
  if (liveCandidates.length > 0) {
    const chosen = validPin
      ? liveCandidates.find(candidate => resolveDescriptorHash(candidate) === validPin)
      : liveCandidates[0];
    if (!chosen) {
      return undefined;
    }
    if (chosen.outputSchema !== undefined) {
      return chosen.outputSchema;
    }
    if (manifestTool?.outputSchema !== undefined) {
      const liveHash = resolveDescriptorHash(chosen);
      if (liveHash && manifestHash && liveHash === manifestHash && (!validPin || manifestHash === validPin)) {
        return manifestTool.outputSchema;
      }
    }
    return undefined;
  }
  if (manifestTool?.outputSchema === undefined) {
    return undefined;
  }
  if (validPin) {
    return manifestHash === validPin ? manifestTool.outputSchema : undefined;
  }
  return manifestTool.outputSchema;
}

function hasUsableSchemaProperties(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const props = (value as { properties?: unknown }).properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) return false;
  return Object.entries(props as Record<string, unknown>).some(
    ([key, child]) => safeFieldKey(key) && Boolean(child) && typeof child === 'object',
  );
}

export function upstreamIds(flow: StudioFlow, nodeId: string): Set<string> {
  const seen = new Set<string>([nodeId]);
  const queue = [nodeId];
  while (queue.length) {
    const id = queue.shift()!;
    for (const edge of flow.edges) {
      if (edge.to === id && !seen.has(edge.from)) {
        seen.add(edge.from);
        queue.push(edge.from);
      }
    }
  }
  seen.delete(nodeId);
  return seen;
}

export interface ObservedSchemaFilterOptions {
  baselineFlow?: StudioFlow | null;
  pinnedIdentities?: ReadonlyMap<string, StudioObservedNodeMetadata>;
  runFlowVersionId?: string | null;
  currentFlowVersionId?: string | null;
}

function canonicalizeStableValue(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalizeStableValue).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeStableValue(v)}`).join(',')}}`;
}

function nodeHttpPaginationMode(node: Record<string, unknown>): string {
  if (node.paginate === true) return 'link_header';
  if (node.pagination && typeof node.pagination === 'object' && !Array.isArray(node.pagination)) {
    const mode = (node.pagination as Record<string, unknown>).mode;
    return typeof mode === 'string' ? mode : 'none';
  }
  return 'none';
}

function nodeHttpPaginationSignature(node: Record<string, unknown>): string {
  if (node.paginate === true) return canonicalizeStableValue({ mode: 'link_header', legacy: true });
  if (node.pagination && typeof node.pagination === 'object' && !Array.isArray(node.pagination)) {
    const p = node.pagination as Record<string, unknown>;
    if (p.mode === 'none' && Object.keys(p).filter(k => p[k] !== undefined).length === 1) {
      return canonicalizeStableValue({ mode: 'none' });
    }
    return canonicalizeStableValue(p);
  }
  return canonicalizeStableValue({ mode: 'none' });
}

function normalizeHttpMethodIdentity(method: unknown): string {
  if (typeof method === 'string') return `lit:${method.trim().toUpperCase()}`;
  if (method && typeof method === 'object' && !Array.isArray(method)) {
    const expr = (method as Record<string, unknown>).$expr;
    if (typeof expr === 'string') return `expr:${expr.trim()}`;
  }
  return 'none';
}

function normalizeHttpUrlIdentity(url: unknown): string {
  if (typeof url === 'string') return `lit:${url.trim()}`;
  if (url && typeof url === 'object' && !Array.isArray(url)) {
    const expr = (url as Record<string, unknown>).$expr;
    if (typeof expr === 'string') return `expr:${expr.trim()}`;
  }
  return 'none';
}

function captureHttpValueField(value: unknown): string | { $expr: string } | undefined {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const expr = (value as Record<string, unknown>).$expr;
    if (typeof expr === 'string') return { $expr: expr };
  }
  return undefined;
}

function nodesMatchObservationIdentity(
  current: Record<string, unknown>,
  reference: {
    type: string;
    tool?: string;
    schemaHash?: string;
    method?: unknown;
    url?: unknown;
    paginationMode?: string;
    paginationSignature?: string;
  },
): boolean {
  if (current.type !== reference.type) return false;
  const curTool = typeof current.tool === 'string' ? current.tool : undefined;
  const curHash = typeof current.schemaHash === 'string' ? current.schemaHash : undefined;
  if (curTool !== reference.tool) return false;
  if (curHash !== reference.schemaHash) return false;
  if (reference.type === 'http_request' || reference.method !== undefined) {
    if (normalizeHttpMethodIdentity(current.method) !== normalizeHttpMethodIdentity(reference.method)) {
      return false;
    }
  }
  if (reference.url !== undefined || reference.type === 'http_request') {
    if (normalizeHttpUrlIdentity(current.url) !== normalizeHttpUrlIdentity(reference.url)) {
      return false;
    }
  }
  if (reference.paginationSignature !== undefined) {
    if (nodeHttpPaginationSignature(current) !== reference.paginationSignature) {
      return false;
    }
  } else if (reference.paginationMode !== undefined && nodeHttpPaginationMode(current) !== reference.paginationMode) {
    return false;
  }
  return true;
}

export function scopedToolObservationKey(
  nodeType: string,
  toolName: string,
  schemaHash?: string,
): string {
  return JSON.stringify([nodeType, toolName, schemaHash ?? '']);
}

export function filterCompatibleRecordedSteps(
  flow: StudioFlow,
  runSteps: readonly StudioRunStep[],
  options?: ObservedSchemaFilterOptions & { serverObserved?: StudioObservedSchemas | null },
): StudioRunStep[] {
  const baseline = options?.baselineFlow ?? null;
  const serverObserved = options?.serverObserved ?? null;
  const currentVersionId = options?.currentFlowVersionId ?? null;
  const runVersionId = options?.runFlowVersionId ?? null;
  if (runVersionId && currentVersionId && runVersionId !== currentVersionId) {
    return [];
  }
  const currentProfile = flow.tenant?.connectProfileSlug;
  if (baseline && baseline.tenant?.connectProfileSlug !== currentProfile) {
    return [];
  }
  if (
    serverObserved?.connectProfileSlug &&
    serverObserved.connectProfileSlug !== currentProfile
  ) {
    return [];
  }
  const currentNodeById = new Map(flow.nodes.map(node => [node.id, node]));
  const baselineNodeById = baseline ? new Map(baseline.nodes.map(node => [node.id, node])) : null;
  return runSteps.filter(step => {
    if (!isEligibleRecordedStep(step)) return false;
    if (step.flowVersionId && currentVersionId && step.flowVersionId !== currentVersionId) {
      return false;
    }
    const curNode = currentNodeById.get(step.nodeId);
    if (!curNode) return false;
    if (typeof step.type === 'string' && step.type !== curNode.type) return false;
    if (typeof step.toolName === 'string' && step.toolName !== curNode.tool) return false;
    if (typeof step.schemaHash === 'string' && step.schemaHash !== curNode.schemaHash) return false;
    if (baselineNodeById) {
      const baseNode = baselineNodeById.get(step.nodeId);
      if (!baseNode) return false;
      if (
        !nodesMatchObservationIdentity(curNode, {
          type: baseNode.type,
          tool: typeof baseNode.tool === 'string' ? baseNode.tool : undefined,
          schemaHash: typeof baseNode.schemaHash === 'string' ? baseNode.schemaHash : undefined,
          method: baseNode.method,
          url: baseNode.url,
          paginationMode: nodeHttpPaginationMode(baseNode),
        })
      ) {
        return false;
      }
    }
    const meta = serverObserved?.nodeMetadata && Object.hasOwn(serverObserved.nodeMetadata, step.nodeId)
      ? serverObserved.nodeMetadata[step.nodeId]
      : undefined;
    if (meta && !nodesMatchObservationIdentity(curNode, meta)) {
      return false;
    }
    return true;
  });
}

export function captureNodeObservationIdentity(node: StudioNode): StudioObservedNodeMetadata {
  const method = captureHttpValueField(node.method);
  const url = captureHttpValueField(node.url);
  return {
    type: node.type,
    ...(typeof node.tool === 'string' ? { tool: node.tool } : {}),
    ...(typeof node.schemaHash === 'string' ? { schemaHash: node.schemaHash } : {}),
    ...(method !== undefined ? { method } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(node.type === 'http_request'
      ? {
          paginationMode: nodeHttpPaginationMode(node),
          paginationSignature: nodeHttpPaginationSignature(node),
        }
      : {}),
  };
}

export function nodeIdentityMatches(node: StudioNode, meta: StudioObservedNodeMetadata): boolean {
  return nodesMatchObservationIdentity(node, meta);
}

export function pruneSuppressedFlowPins(
  flow: StudioFlow,
  suppressedPinNodeIds: readonly string[] | undefined,
): StudioFlow {
  if (!flow.pinData || !suppressedPinNodeIds || suppressedPinNodeIds.length === 0) return flow;
  const suppressed = new Set(suppressedPinNodeIds);
  let removed = false;
  const nextPinData: Record<string, unknown> = {};
  for (const [nodeId, payload] of Object.entries(flow.pinData)) {
    if (suppressed.has(nodeId)) {
      removed = true;
      continue;
    }
    nextPinData[nodeId] = payload;
  }
  if (!removed) return flow;
  if (Object.keys(nextPinData).length === 0) {
    const { pinData: _omitted, ...rest } = flow;
    return rest;
  }
  return { ...flow, pinData: nextPinData };
}

export function isNodePinEligible(
  node: StudioNode,
  flow: StudioFlow,
  options?: {
    baselineFlow?: StudioFlow | null;
    serverNodeMeta?: Record<string, StudioObservedNodeMetadata>;
    suppressedPinNodeIds?: readonly string[];
    pinnedIdentities?: ReadonlyMap<string, StudioObservedNodeMetadata>;
  },
): boolean {
  if (!Object.hasOwn(flow.pinData ?? {}, node.id)) return false;
  if (options?.suppressedPinNodeIds?.includes(node.id)) return false;
  if (node.type !== 'http_request') return true;
  const recordedIdentity = options?.pinnedIdentities?.get(node.id);
  if (recordedIdentity) return nodesMatchObservationIdentity(node, recordedIdentity);
  const curPin = flow.pinData![node.id];
  const baseNode = options?.baselineFlow?.nodes.find(candidate => candidate.id === node.id);
  const basePin =
    options?.baselineFlow?.pinData && Object.hasOwn(options.baselineFlow.pinData, node.id)
      ? options.baselineFlow.pinData[node.id]
      : undefined;
  const baseMismatch =
    baseNode !== undefined &&
    !nodesMatchObservationIdentity(node, captureNodeObservationIdentity(baseNode));
  const serverRef =
    options?.serverNodeMeta && Object.hasOwn(options.serverNodeMeta, node.id)
      ? options.serverNodeMeta[node.id]
      : undefined;
  const serverMismatch = serverRef !== undefined && !nodesMatchObservationIdentity(node, serverRef);
  if (
    (baseMismatch || serverMismatch) &&
    basePin !== undefined &&
    JSON.stringify(curPin) === JSON.stringify(basePin)
  ) {
    return false;
  }
  return true;
}

export function mergeLocalObservedSchemas(
  flow: StudioFlow,
  runSteps: readonly StudioRunStep[],
  serverObserved?: StudioObservedSchemas | null,
  options?: ObservedSchemaFilterOptions,
): StudioObservedSchemas {
  const byNodeId: Record<string, ObservedSchemaEntry> = {};
  const byToolName: Record<string, ObservedSchemaEntry> = {};
  const byScopedTool: Record<string, ObservedSchemaEntry> = {};
  const currentNodeById = new Map(flow.nodes.map(node => [node.id, node]));
  const currentProfile = flow.tenant?.connectProfileSlug;
  const serverVersionMatches =
    !options?.currentFlowVersionId ||
    !serverObserved?.flowVersionId ||
    serverObserved.flowVersionId === options.currentFlowVersionId;
  const serverProfileMatches =
    !serverObserved?.connectProfileSlug || serverObserved.connectProfileSlug === currentProfile;
  const serverCompatible = Boolean(serverObserved && serverVersionMatches && serverProfileMatches);
  const serverMeta = serverCompatible ? serverObserved?.nodeMetadata : undefined;
  if (serverCompatible && serverObserved) {
    for (const [key, entry] of Object.entries(serverObserved.byNodeId ?? {})) {
      if (forbidden.has(key)) continue;
      if (serverMeta && Object.hasOwn(serverMeta, key)) {
        const curNode = currentNodeById.get(key);
        if (!curNode || !nodesMatchObservationIdentity(curNode, serverMeta[key]!)) continue;
      }
      byNodeId[key] = entry;
    }
    for (const [scopedKey, entry] of Object.entries(serverObserved.byScopedTool ?? {})) {
      if (forbidden.has(scopedKey)) continue;
      byScopedTool[scopedKey] = entry;
    }
    for (const [toolName, entry] of Object.entries(serverObserved.byToolName ?? {})) {
      if (forbidden.has(toolName)) continue;
      if (serverMeta) {
        const metaNodesForTool = Object.entries(serverMeta).filter(([, m]) => m.tool === toolName);
        if (metaNodesForTool.length > 0) {
          const uniqueKeys = new Set(
            metaNodesForTool.map(([, m]) => scopedToolObservationKey(m.type, toolName, m.schemaHash)),
          );
          if (uniqueKeys.size > 1) continue;
          const [onlyKey] = [...uniqueKeys];
          const matchingCurrent = flow.nodes.some(
            node =>
              node.tool === toolName &&
              scopedToolObservationKey(node.type, toolName, typeof node.schemaHash === 'string' ? node.schemaHash : undefined) === onlyKey,
          );
          if (!matchingCurrent) continue;
          if (!Object.hasOwn(byScopedTool, onlyKey!)) {
            byScopedTool[onlyKey!] = entry;
          }
        }
      }
      byToolName[toolName] = entry;
    }
  }
  const compatibleSteps = filterCompatibleRecordedSteps(flow, runSteps, {
    ...options,
    serverObserved: serverCompatible ? serverObserved : null,
  });
  const mergeEntry = (
    target: Record<string, ObservedSchemaEntry>,
    key: string,
    pinnedSamples: unknown[],
    recordedSamples: unknown[],
  ) => {
    const allSamples = [...pinnedSamples, ...recordedSamples];
    if (forbidden.has(key) || allSamples.length === 0) return;
    const inferred = inferJsonSchemaFromSamples(allSamples);
    if (!inferred) return;
    const localSources: ('pinned' | 'recorded')[] = [];
    if (pinnedSamples.length > 0) localSources.push('pinned');
    if (recordedSamples.length > 0) localSources.push('recorded');
    const prev = Object.hasOwn(target, key) ? target[key] : undefined;
    if (!prev) {
      target[key] = {
        schema: inferred,
        sampleCount: allSamples.length,
        sources: localSources,
      };
      return;
    }
    const addedCount =
      (pinnedSamples.length > 0 && !prev.sources.includes('pinned') ? pinnedSamples.length : 0) +
      (recordedSamples.length > 0 && !prev.sources.includes('recorded') ? recordedSamples.length : 0);
    target[key] = {
      schema: mergeInferredSchemas(prev.schema, inferred),
      sampleCount: Math.max(prev.sampleCount + addedCount, allSamples.length),
      sources: [...new Set([...prev.sources, ...localSources])].sort() as ('pinned' | 'recorded')[],
    };
  };

  const isSyntheticDryRunOutput = (value: unknown): boolean =>
    Boolean(
      value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        (value as Record<string, unknown>).dryRun === true &&
        (value as Record<string, unknown>).simulated === true,
    );

  const isEligibleObservedSample = (value: unknown): boolean =>
    value !== undefined &&
    value !== null &&
    !isSyntheticDryRunOutput(value) &&
    !(typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, '$blobRef'));

  const scopedToolSamples = new Map<string, { pinned: unknown[]; recorded: unknown[] }>();
  const toolSamplesByName = new Map<string, { pinned: unknown[]; recorded: unknown[] }>();
  const toolScopedKeysByName = new Map<string, Set<string>>();
  const suppressedPinNodeIds: string[] = [];
  for (const node of flow.nodes) {
    if (!safeStepKey(node.id)) continue;
    const pinnedSamples: unknown[] = [];
    const recordedSamples: unknown[] = [];
    if (Object.hasOwn(flow.pinData ?? {}, node.id)) {
      const pinEligible = isNodePinEligible(node, flow, {
        baselineFlow: options?.baselineFlow,
        serverNodeMeta: serverMeta,
        pinnedIdentities: options?.pinnedIdentities,
      });
      if (!pinEligible) {
        suppressedPinNodeIds.push(node.id);
      } else if (isEligibleObservedSample(flow.pinData![node.id])) {
        pinnedSamples.push(flow.pinData![node.id]);
      }
    }
    for (const step of compatibleSteps) {
      if (step.nodeId === node.id) {
        recordedSamples.push(step.output);
      }
    }
    mergeEntry(byNodeId, node.id, pinnedSamples, recordedSamples);
    if (
      typeof node.tool === 'string' &&
      (node.type === 'connect_tool' || node.type === 'query' || node.type === 'refresh_entity') &&
      !forbidden.has(node.tool) &&
      (pinnedSamples.length > 0 || recordedSamples.length > 0)
    ) {
      const sKey = scopedToolObservationKey(
        node.type,
        node.tool,
        typeof node.schemaHash === 'string' ? node.schemaHash : undefined,
      );
      let sBucket = scopedToolSamples.get(sKey);
      if (!sBucket) {
        sBucket = { pinned: [], recorded: [] };
        scopedToolSamples.set(sKey, sBucket);
      }
      sBucket.pinned.push(...pinnedSamples);
      sBucket.recorded.push(...recordedSamples);

      let sigs = toolScopedKeysByName.get(node.tool);
      if (!sigs) {
        sigs = new Set();
        toolScopedKeysByName.set(node.tool, sigs);
      }
      sigs.add(sKey);

      let bucket = toolSamplesByName.get(node.tool);
      if (!bucket) {
        bucket = { pinned: [], recorded: [] };
        toolSamplesByName.set(node.tool, bucket);
      }
      bucket.pinned.push(...pinnedSamples);
      bucket.recorded.push(...recordedSamples);
    }
  }
  for (const [sKey, bucket] of scopedToolSamples) {
    mergeEntry(byScopedTool, sKey, bucket.pinned, bucket.recorded);
  }
  for (const [toolName, bucket] of toolSamplesByName) {
    if ((toolScopedKeysByName.get(toolName)?.size ?? 0) > 1) {
      delete byToolName[toolName];
      continue;
    }
    mergeEntry(byToolName, toolName, bucket.pinned, bucket.recorded);
  }
  const effectiveVersionId = options?.currentFlowVersionId ?? (serverCompatible ? serverObserved?.flowVersionId : undefined);
  return {
    ...(effectiveVersionId !== undefined ? { flowVersionId: effectiveVersionId } : {}),
    ...(currentProfile !== undefined ? { connectProfileSlug: currentProfile } : {}),
    ...(serverCompatible && serverObserved?.nodeMetadata ? { nodeMetadata: serverObserved.nodeMetadata } : {}),
    byNodeId,
    byToolName,
    byScopedTool,
    ...(suppressedPinNodeIds.length > 0 ? { suppressedPinNodeIds } : {}),
  };
}

export function computeUpstreamPaths(
  flow: StudioFlow,
  nodeId: string,
  manifests: readonly ExtensionManifest[],
  runSteps: readonly StudioRunStep[] = [],
  connectTools: readonly PinnedConnectToolDescriptor[] = [],
  observedSchemas?: StudioObservedSchemas | null,
): UpstreamPath[] {
  const ancestors = upstreamIds(flow, nodeId);
  const result: UpstreamPath[] = [];
  const keys = new Set<string>();

  const add = (
    path: string,
    group: UpstreamPath['group'],
    type?: string,
    description?: string,
    meta?: {
      sourceId?: string;
      sourceLabel?: string;
      fieldLabel?: string;
      sampleValue?: unknown;
      sampleSource?: 'pinned' | 'recorded' | 'schema';
    },
  ) => {
    const dedupeKey = `${group}:${path}`;
    if (!keys.has(dedupeKey)) {
      keys.add(dedupeKey);
      result.push({
        path,
        group,
        ...(type ? { type } : {}),
        ...(description ? { description } : {}),
        ...(meta?.sourceId ? { sourceId: meta.sourceId } : {}),
        ...(meta?.sourceLabel ? { sourceLabel: meta.sourceLabel } : {}),
        ...(meta?.fieldLabel ? { fieldLabel: meta.fieldLabel } : {}),
        ...(meta?.sampleValue !== undefined ? { sampleValue: meta.sampleValue } : {}),
        ...(meta?.sampleSource ? { sampleSource: meta.sampleSource } : {}),
      });
    }
  };

  const schema = (
    value: unknown,
    prefix: string,
    sourceMeta: { sourceId: string; sourceLabel: string; sampleRoot?: unknown; sampleSource?: 'pinned' | 'recorded' | 'schema' },
    relPrefix = '',
    depth = 0,
  ) => {
    if (!value || typeof value !== 'object' || depth > 16) return;
    const obj = value as { properties?: Record<string, unknown> };
    for (const [key, child] of Object.entries(obj.properties ?? {})) {
      if (!safeFieldKey(key) || !child || typeof child !== 'object') continue;
      const part = child as { type?: string; description?: string };
      const rel = relPrefix ? `${relPrefix}.${key}` : key;
      const sampleValue = sourceMeta.sampleRoot !== undefined ? readPath(sourceMeta.sampleRoot, rel) : undefined;
      add(`${prefix}.${key}`, 'typed', part.type, part.description, {
        sourceId: sourceMeta.sourceId,
        sourceLabel: sourceMeta.sourceLabel,
        fieldLabel: rel,
        ...(sampleValue !== undefined ? { sampleValue, sampleSource: sourceMeta.sampleSource ?? 'schema' } : {}),
      });
      schema(child, `${prefix}.${key}`, sourceMeta, rel, depth + 1);
    }
  };

  const json = (
    value: unknown,
    prefix: string,
    sourceMeta: { sourceId: string; sourceLabel: string; sampleSource: 'pinned' | 'recorded' },
    relPrefix = '',
    depth = 0,
  ) => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 16) return;
    for (const [key, child] of Object.entries(value)) {
      if (!safeFieldKey(key)) continue;
      const path = `${prefix}.${key}`;
      const rel = relPrefix ? `${relPrefix}.${key}` : key;
      add(path, 'recorded', Array.isArray(child) ? 'array' : child === null ? 'null' : typeof child, undefined, {
        sourceId: sourceMeta.sourceId,
        sourceLabel: sourceMeta.sourceLabel,
        fieldLabel: rel,
        sampleValue: child,
        sampleSource: sourceMeta.sampleSource,
      });
      json(child, path, sourceMeta, rel, depth + 1);
    }
  };

  if (ancestors.has(flow.trigger.id)) {
    const triggerLabel = typeof flow.trigger.title === 'string' && flow.trigger.title.trim()
      ? flow.trigger.title.trim()
      : 'Trigger';
    const hasPinnedTrigger = Object.hasOwn(flow.pinData ?? {}, flow.trigger.id);
    const pinnedTrigger = hasPinnedTrigger ? flow.pinData![flow.trigger.id] : undefined;
    if (flow.trigger.type === 'connections_event') {
      for (const key of ['event_id', 'occurred_at', 'person_id']) {
        const sampleValue = pinnedTrigger !== undefined ? readPath(pinnedTrigger, key) : undefined;
        add(`trigger.${key}`, 'typed', 'string', undefined, {
          sourceId: flow.trigger.id,
          sourceLabel: triggerLabel,
          fieldLabel: key,
          ...(sampleValue !== undefined ? { sampleValue, sampleSource: 'pinned' } : {}),
        });
      }
      for (const manifest of manifests) {
        for (const trigger of manifest.triggers ?? []) {
          if (trigger.eventName === flow.trigger.eventName) {
            const sampleProps = pinnedTrigger !== undefined ? readPath(pinnedTrigger, 'properties') : trigger.samplePayload;
            schema(
              trigger.propertiesSchema,
              'trigger.properties',
              {
                sourceId: flow.trigger.id,
                sourceLabel: triggerLabel,
                sampleRoot: sampleProps,
                sampleSource: hasPinnedTrigger ? 'pinned' : 'schema',
              },
            );
          }
        }
      }
    } else if (flow.trigger.type === 'webhook') {
      const providerMeta = typeof flow.trigger.provider === 'string' ? getWebhookProvider(flow.trigger.provider) : undefined;
      if (providerMeta) {
        const envelopeFields: ReadonlyArray<readonly [string, string]> = [
          ['provider', 'string'],
          ['eventType', 'string'],
          ...(providerMeta.supportsDeliveryId ? ([['deliveryId', 'string']] as const) : []),
          ['receivedAt', 'string'],
          ['verified', 'boolean'],
          ['payload', 'object'],
        ];
        for (const [key, fieldType] of envelopeFields) {
          const sampleValue = pinnedTrigger !== undefined ? readPath(pinnedTrigger, key) : undefined;
          add(`trigger.${key}`, 'typed', fieldType, undefined, {
            sourceId: flow.trigger.id,
            sourceLabel: `${providerMeta.name} webhook`,
            fieldLabel: key,
            ...(sampleValue !== undefined ? { sampleValue, sampleSource: 'pinned' } : {}),
          });
        }
        const samplePayload =
          pinnedTrigger !== undefined && readPath(pinnedTrigger, 'payload') !== undefined
            ? readPath(pinnedTrigger, 'payload')
            : providerMeta.samplePayload;
        const sampleSource: 'pinned' | 'schema' =
          pinnedTrigger !== undefined && readPath(pinnedTrigger, 'payload') !== undefined ? 'pinned' : 'schema';
        const inferred = inferJsonSchemaFromSamples([providerMeta.samplePayload]);
        if (inferred) {
          schema(inferred, 'trigger.payload', {
            sourceId: flow.trigger.id,
            sourceLabel: `${providerMeta.name} webhook`,
            sampleRoot: samplePayload,
            sampleSource,
          });
        }
      } else {
        for (const key of ['body', 'headers', 'query']) {
          const sampleValue = pinnedTrigger !== undefined ? readPath(pinnedTrigger, key) : undefined;
          add(`trigger.${key}`, 'typed', 'object', undefined, {
            sourceId: flow.trigger.id,
            sourceLabel: triggerLabel,
            fieldLabel: key,
            ...(sampleValue !== undefined ? { sampleValue, sampleSource: 'pinned' } : {}),
          });
        }
      }
    } else if (flow.trigger.type === 'form') {
      for (const key of ['submissionId', 'submittedAt']) {
        const sampleValue = pinnedTrigger !== undefined ? readPath(pinnedTrigger, key) : undefined;
        add(`trigger.${key}`, 'typed', 'string', undefined, {
          sourceId: flow.trigger.id,
          sourceLabel: triggerLabel,
          fieldLabel: key,
          ...(sampleValue !== undefined ? { sampleValue, sampleSource: 'pinned' } : {}),
        });
      }
      if (Array.isArray(flow.trigger.fields)) {
        for (const rawField of flow.trigger.fields) {
          if (!rawField || typeof rawField !== 'object') continue;
          const field = rawField as { name?: unknown; label?: unknown; type?: unknown };
          if (typeof field.name !== 'string' || !safeFieldKey(field.name)) continue;
          const rel = `fields.${field.name}`;
          const sampleValue = pinnedTrigger !== undefined ? readPath(pinnedTrigger, rel) : undefined;
          add(`trigger.${rel}`, 'typed', typeof field.type === 'string' ? field.type : 'string', typeof field.label === 'string' ? field.label : undefined, {
            sourceId: flow.trigger.id,
            sourceLabel: triggerLabel,
            fieldLabel: rel,
            ...(sampleValue !== undefined ? { sampleValue, sampleSource: 'pinned' } : {}),
          });
        }
      }
      if (flow.trigger.inputSchema && typeof flow.trigger.inputSchema === 'object') {
        schema(
          flow.trigger.inputSchema,
          'trigger.fields',
          {
            sourceId: flow.trigger.id,
            sourceLabel: triggerLabel,
            sampleRoot: pinnedTrigger !== undefined ? readPath(pinnedTrigger, 'fields') : undefined,
            sampleSource: hasPinnedTrigger ? 'pinned' : 'schema',
          },
        );
      }
    } else if (flow.trigger.type === 'chat') {
      for (const [key, fieldType] of [
        ['messageId', 'string'],
        ['sessionId', 'string'],
        ['message', 'string'],
        ['metadata', 'object'],
      ] as const) {
        const sampleValue = pinnedTrigger !== undefined ? readPath(pinnedTrigger, key) : undefined;
        add(`trigger.${key}`, 'typed', fieldType, undefined, {
          sourceId: flow.trigger.id,
          sourceLabel: triggerLabel,
          fieldLabel: key,
          ...(sampleValue !== undefined ? { sampleValue, sampleSource: 'pinned' } : {}),
        });
      }
    } else if (flow.trigger.type === 'poll') {
      const source = flow.trigger.source && typeof flow.trigger.source === 'object' ? (flow.trigger.source as Record<string, unknown>) : null;
      const pollToolName = source?.kind === 'connect_tool' && typeof source.tool === 'string' ? source.tool : undefined;
      const pollSchemaHash = source?.kind === 'connect_tool' && typeof source.schemaHash === 'string' ? source.schemaHash : undefined;
      const itemsPath = typeof flow.trigger.itemsPath === 'string' ? flow.trigger.itemsPath : undefined;
      if (pollToolName && itemsPath) {
        const outSchema: unknown = resolveStudioToolOutputSchema(
          pollToolName,
          manifests,
          connectTools,
          pollSchemaHash,
        );
        let cursorSchema: unknown = outSchema;
        if (cursorSchema && itemsPath !== '$') {
          for (const seg of itemsPath.split('.')) {
            if (!cursorSchema || typeof cursorSchema !== 'object') { cursorSchema = undefined; break; }
            const props = (cursorSchema as { properties?: Record<string, unknown> }).properties;
            cursorSchema = props && Object.hasOwn(props, seg) ? props[seg] : undefined;
          }
        }
        const itemSchema = cursorSchema && typeof cursorSchema === 'object'
          ? (cursorSchema as { items?: unknown }).items
          : undefined;
        if (itemSchema && typeof itemSchema === 'object') {
          schema(
            itemSchema,
            'trigger',
            {
              sourceId: flow.trigger.id,
              sourceLabel: triggerLabel,
              sampleRoot: pinnedTrigger,
              sampleSource: hasPinnedTrigger ? 'pinned' : 'schema',
            },
          );
        }
      }
      const dedupePath = typeof flow.trigger.dedupeKeyPath === 'string' ? flow.trigger.dedupeKeyPath : undefined;
      if (dedupePath && dedupePath.split('.').every(safeFieldKey)) {
        const sampleValue = pinnedTrigger !== undefined ? readPath(pinnedTrigger, dedupePath) : undefined;
        add(`trigger.${dedupePath}`, 'typed', 'string', 'Poll item deduplication key', {
          sourceId: flow.trigger.id,
          sourceLabel: triggerLabel,
          fieldLabel: dedupePath,
          ...(sampleValue !== undefined ? { sampleValue, sampleSource: 'pinned' } : {}),
        });
      }
    }
    if (hasPinnedTrigger) {
      let effectivePinnedTrigger = pinnedTrigger;
      if (
        flow.trigger.type === 'webhook' &&
        typeof flow.trigger.provider === 'string' &&
        effectivePinnedTrigger &&
        typeof effectivePinnedTrigger === 'object' &&
        !Array.isArray(effectivePinnedTrigger) &&
        Object.hasOwn(effectivePinnedTrigger, 'deliveryId')
      ) {
        const providerMeta = getWebhookProvider(flow.trigger.provider);
        if (providerMeta && !providerMeta.supportsDeliveryId) {
          const sanitized = { ...(effectivePinnedTrigger as Record<string, unknown>) };
          delete sanitized.deliveryId;
          effectivePinnedTrigger = sanitized;
        }
      }
      json(effectivePinnedTrigger, 'trigger', {
        sourceId: flow.trigger.id,
        sourceLabel: triggerLabel,
        sampleSource: 'pinned',
      });
    }
  }

  for (const [index, node] of flow.nodes.entries()) {
    if (!ancestors.has(node.id) || !safeStepKey(node.id)) continue;
    const prefix = `steps.${node.id}.output`;
    const sourceLabel = [node.title, node.name].find((value): value is string =>
      typeof value === 'string' && !!value.trim())?.trim() ?? `Step ${index + 1}`;
    const pinned = isNodePinEligible(node, flow, {
      suppressedPinNodeIds: observedSchemas?.suppressedPinNodeIds,
    });
    let latestStep: StudioRunStep | undefined;
    for (const step of runSteps) {
      if (
        step.nodeId !== node.id ||
        step.usedPinData ||
        step.skippedWrite ||
        step.status === 'skipped' ||
        (step.output &&
          typeof step.output === 'object' &&
          !Array.isArray(step.output) &&
          (step.output as Record<string, unknown>).dryRun === true &&
          (step.output as Record<string, unknown>).simulated === true)
      ) {
        continue;
      }
      if (!latestStep || (step.attempt ?? 1) >= (latestStep.attempt ?? 1)) {
        latestStep = step;
      }
    }
    const recorded = pinned
      ? flow.pinData![node.id]
      : latestStep && isEligibleRecordedStep(latestStep)
        ? latestStep.output
        : undefined;
    const sampleSource: 'pinned' | 'recorded' = pinned ? 'pinned' : 'recorded';

    if (node.type === 'connect_tool' || node.type === 'query' || node.type === 'refresh_entity') {
      let matched = false;
      const resolvedToolOutput =
        typeof node.tool === 'string'
          ? resolveStudioToolOutputSchema(
              node.tool,
              manifests,
              connectTools,
              typeof node.schemaHash === 'string' ? node.schemaHash : undefined,
            )
          : undefined;
      if (hasUsableSchemaProperties(resolvedToolOutput)) {
        schema(resolvedToolOutput, prefix, {
          sourceId: node.id,
          sourceLabel,
          sampleRoot: recorded,
          sampleSource: recorded !== undefined ? sampleSource : 'schema',
        });
        matched = true;
      }
      if (!matched && observedSchemas) {
        const obsProfileMatches =
          !observedSchemas.connectProfileSlug ||
          observedSchemas.connectProfileSlug === flow.tenant?.connectProfileSlug;
        const obsMeta =
          observedSchemas.nodeMetadata && Object.hasOwn(observedSchemas.nodeMetadata, node.id)
            ? observedSchemas.nodeMetadata[node.id]
            : undefined;
        const nodeObsOk =
          obsProfileMatches && (!obsMeta || nodesMatchObservationIdentity(node, obsMeta));
        const hasPin = typeof node.schemaHash === 'string' && node.schemaHash.trim().length > 0;
        const scopedKey =
          typeof node.tool === 'string'
            ? scopedToolObservationKey(
                node.type,
                node.tool,
                typeof node.schemaHash === 'string' ? node.schemaHash : undefined,
              )
            : '';
        const scopedObs =
          obsProfileMatches &&
          scopedKey &&
          observedSchemas.byScopedTool &&
          Object.hasOwn(observedSchemas.byScopedTool, scopedKey)
            ? observedSchemas.byScopedTool[scopedKey]
            : undefined;
        const allowUnscopedToolFallback =
          obsProfileMatches &&
          !hasPin &&
          observedSchemas.byScopedTool === undefined &&
          (!observedSchemas.nodeMetadata ||
            Object.values(observedSchemas.nodeMetadata).every(m => m.tool !== node.tool) ||
            Object.values(observedSchemas.nodeMetadata).some(
              m => m.tool === node.tool && nodesMatchObservationIdentity(node, m),
            ));
        const observed =
          (nodeObsOk && Object.hasOwn(observedSchemas.byNodeId, node.id)
            ? observedSchemas.byNodeId[node.id]
            : undefined) ??
          scopedObs ??
          (allowUnscopedToolFallback &&
          typeof node.tool === 'string' &&
          Object.hasOwn(observedSchemas.byToolName, node.tool)
            ? observedSchemas.byToolName[node.tool]
            : undefined);
        if (observed) {
          schema(observed.schema, prefix, {
            sourceId: node.id,
            sourceLabel,
            sampleRoot: recorded,
            sampleSource: recorded !== undefined ? sampleSource : 'schema',
          });
        }
      }
    }
    let httpPaginated = false;
    if (node.type === 'http_request') {
      httpPaginated =
        node.paginate === true ||
        (Boolean(node.pagination) &&
          typeof node.pagination === 'object' &&
          !Array.isArray(node.pagination) &&
          ['link_header', 'json_cursor', 'offset'].includes(
            String((node.pagination as Record<string, unknown>).mode),
          ));
      const observed = observedSchemas && Object.hasOwn(observedSchemas.byNodeId, node.id)
        ? observedSchemas.byNodeId[node.id]
        : undefined;
      const observedProps =
        observed?.schema && typeof observed.schema === 'object' && !Array.isArray(observed.schema)
          ? (observed.schema as { properties?: Record<string, unknown> }).properties
          : undefined;
      const observedBody =
        observedProps && Object.hasOwn(observedProps, 'body') ? observedProps.body : undefined;
      const observedBodyType =
        observedBody &&
        typeof observedBody === 'object' &&
        !Array.isArray(observedBody) &&
        typeof (observedBody as { type?: unknown }).type === 'string'
          ? (observedBody as { type: string }).type
          : undefined;
      for (const [key, fieldType, desc] of [
        ['status', 'integer', 'HTTP status code'],
        ['headers', 'object', 'HTTP response headers'],
        [
          'body',
          httpPaginated ? 'array' : (observedBodyType ?? 'object'),
          httpPaginated ? 'Array of parsed page bodies' : 'Parsed JSON response body',
        ],
        ['trace', 'object', 'HTTP request trace (retries, redirects, page metrics)'],
      ] as const) {
        const sampleValue = recorded !== undefined ? readPath(recorded, key) : undefined;
        add(`${prefix}.${key}`, 'typed', fieldType, desc, {
          sourceId: node.id,
          sourceLabel,
          fieldLabel: key,
          ...(sampleValue !== undefined && !(httpPaginated && key === 'body' && !Array.isArray(sampleValue))
            ? { sampleValue, sampleSource }
            : {}),
        });
      }
      if (observed) {
        const schemaToWalk =
          httpPaginated && observedProps && Object.hasOwn(observedProps, 'body') && observedBodyType !== 'array'
            ? {
                ...(observed.schema as Record<string, unknown>),
                properties: Object.fromEntries(
                  Object.entries(observedProps).filter(([k]) => k !== 'body'),
                ),
              }
            : observed.schema;
        schema(schemaToWalk, prefix, {
          sourceId: node.id,
          sourceLabel,
          sampleRoot: recorded,
          sampleSource: recorded !== undefined ? sampleSource : 'schema',
        });
      }
    }
    if ((node.type === 'code' || node.type === 'transform' || node.type === 'subflow') && observedSchemas) {
      const observed = Object.hasOwn(observedSchemas.byNodeId, node.id)
        ? observedSchemas.byNodeId[node.id]
        : undefined;
      if (observed) {
        schema(observed.schema, prefix, {
          sourceId: node.id,
          sourceLabel,
          sampleRoot: recorded,
          sampleSource: recorded !== undefined ? sampleSource : 'schema',
        });
      }
    }
    if (node.type === 'approval') {
      add(`${prefix}.decision`, 'typed', 'string', 'Approval decision (approved, rejected, or expired)', {
        sourceId: node.id,
        sourceLabel,
        fieldLabel: 'decision',
        sampleValue: recorded !== undefined ? readPath(recorded, 'decision') : 'approved',
        sampleSource: recorded !== undefined ? sampleSource : 'schema',
      });
      add(`${prefix}.actionId`, 'typed', 'string', 'Action Ledger action identifier', {
        sourceId: node.id,
        sourceLabel,
        fieldLabel: 'actionId',
        sampleValue: recorded !== undefined ? readPath(recorded, 'actionId') : 'act_preview_001',
        sampleSource: recorded !== undefined ? sampleSource : 'schema',
      });
      add(`${prefix}.receiptId`, 'typed', 'string', 'Action Ledger receipt identifier', {
        sourceId: node.id,
        sourceLabel,
        fieldLabel: 'receiptId',
        sampleValue: recorded !== undefined ? readPath(recorded, 'receiptId') : 'rcpt_preview_001',
        sampleSource: recorded !== undefined ? sampleSource : 'schema',
      });
      add(`${prefix}.warrant.actionId`, 'typed', 'string', 'Signed Action Ledger warrant action ID', {
        sourceId: node.id,
        sourceLabel,
        fieldLabel: 'warrant.actionId',
        sampleValue: recorded !== undefined ? readPath(recorded, 'warrant.actionId') : 'act_preview_001',
        sampleSource: recorded !== undefined ? sampleSource : 'schema',
      });
      add(`${prefix}.warrant.warrantId`, 'typed', 'string', 'Signed Action Ledger warrant ID', {
        sourceId: node.id,
        sourceLabel,
        fieldLabel: 'warrant.warrantId',
        sampleValue: recorded !== undefined ? readPath(recorded, 'warrant.warrantId') : 'war_preview_001',
        sampleSource: recorded !== undefined ? sampleSource : 'schema',
      });
    }
    if (node.type === 'agent' || node.type === 'llm') {
      const nestedLlm =
        node.llm && typeof node.llm === 'object' && !Array.isArray(node.llm)
          ? (node.llm as Record<string, unknown>)
          : undefined;
      const outSchema = node.outputSchema ?? nestedLlm?.responseSchema ?? nestedLlm?.outputSchema;
      schema(outSchema, prefix, {
        sourceId: node.id,
        sourceLabel,
        sampleRoot: recorded,
        sampleSource: recorded !== undefined ? sampleSource : 'schema',
      });
    }
    if (recorded !== undefined) {
      const sampleForJson =
        httpPaginated &&
        recorded &&
        typeof recorded === 'object' &&
        !Array.isArray(recorded) &&
        Object.hasOwn(recorded, 'body') &&
        !Array.isArray((recorded as Record<string, unknown>).body)
          ? Object.fromEntries(
              Object.entries(recorded as Record<string, unknown>).filter(([k]) => k !== 'body'),
            )
          : recorded;
      json(sampleForJson, prefix, { sourceId: node.id, sourceLabel, sampleSource });
    }
  }

  for (const name of KERNEL_EXPR_FUNCTIONS) {
    add(`${name}()`, 'functions', undefined, undefined, {
      sourceId: '__functions__',
      sourceLabel: 'Functions',
      fieldLabel: `${name}()`,
    });
  }
  return result;
}

export function validateExpressionPreview(
  source: string,
  allowedUpstreamIds: Iterable<string>,
): { ok: boolean; error?: string } {
  try {
    const allowed = new Set(allowedUpstreamIds);
    const parsed = parseKernelExpr(source);
    for (const path of parsed.paths) {
      if (path[0] === 'steps' && (!path[1] || !allowed.has(path[1]))) {
        throw new Error(`Unknown upstream step: ${path[1] ?? ''}`);
      }
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Invalid expression' };
  }
}
