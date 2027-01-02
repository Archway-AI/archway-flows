import { canonicalizeJson } from './canonical-json.js';

export type FlowRiskFlagKind =
  | 'new_external_write'
  | 'external_write_activated'
  | 'external_write_modified'
  | 'removed_approval_gate'
  | 'approval_gate_modified'
  | 'tool_schema_pin_changed'
  | 'error_handling_weakened'
  | 'trigger_changed'
  | 'code_node_modified'
  | 'subflow_changed'
  | 'connector_changed';

export type FlowRiskSeverity = 'high' | 'medium';

export interface FlowRiskFlag {
  readonly kind: FlowRiskFlagKind;
  readonly severity: FlowRiskSeverity;
  readonly target: string;
  readonly message: string;
  readonly before?: unknown;
  readonly after?: unknown;
}

export interface FlowFieldChange {
  readonly field: string;
  readonly before?: unknown;
  readonly after?: unknown;
}

export interface FlowNodeSummary {
  readonly id: string;
  readonly type: string;
  readonly tool?: string;
  readonly sideEffects?: string;
}

export interface FlowModifiedNode {
  readonly id: string;
  readonly beforeType: string;
  readonly afterType: string;
  readonly changedFields: readonly FlowFieldChange[];
}

export interface FlowEdgeKey {
  readonly from: string;
  readonly to: string;
  readonly port: string;
  readonly label: string;
}

export interface FlowMetadataDiff {
  readonly changes: readonly FlowFieldChange[];
  readonly triggerChanges: readonly FlowFieldChange[];
  readonly layoutChanged: boolean;
}

export interface FlowDiffSummary {
  readonly hasChanges: boolean;
  readonly hasRiskFlags: boolean;
  readonly addedNodes: number;
  readonly removedNodes: number;
  readonly modifiedNodes: number;
  readonly addedEdges: number;
  readonly removedEdges: number;
  readonly metadataChanges: number;
  readonly triggerChanges: number;
  readonly riskCount: number;
}

export interface FlowDiffOptions {
  readonly includeLayout?: boolean;
}

export interface FlowSemanticDiff {
  readonly includeLayout: boolean;
  readonly metadata: FlowMetadataDiff;
  readonly nodes: {
    readonly added: readonly FlowNodeSummary[];
    readonly removed: readonly FlowNodeSummary[];
    readonly modified: readonly FlowModifiedNode[];
  };
  readonly edges: {
    readonly added: readonly FlowEdgeKey[];
    readonly removed: readonly FlowEdgeKey[];
  };
  readonly riskFlags: readonly FlowRiskFlag[];
  readonly summary: FlowDiffSummary;
}

const CONFIG_ENVELOPE_SCHEMA_ID = 'archway.flows.config.v1';
const INACTIVE_FLOW_STATUSES = new Set([
  'draft',
  'disabled',
  'inactive',
  'paused',
  'archived',
  'suspended',
]);
const EMPTY_FLOW_DEF: Record<string, unknown> = Object.freeze({ nodes: [], edges: [] });
const MAX_TRAVERSAL_DEPTH = 16;
const LAYOUT_FIELD_KEYS = new Set(['ui', 'position']);
const COSMETIC_NODE_FIELD_KEYS = new Set([
  'id',
  'ui',
  'position',
  'label',
  'title',
  'description',
  'notes',
  'note',
  'comment',
  'comments',
  'color',
  'icon',
  'documentation',
]);
const SEPARATELY_GOVERNED_WRITE_FIELD_KEYS = new Set([
  'runMode',
  'onError',
  'retry',
  'approval',
  'requireApproval',
  'warrantRef',
  'warrants',
  'schemaHash',
  'governedSchemaHash',
  'schemaHashes',
  'toolPins',
  'approvals',
  'tools',
]);
const READ_ONLY_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const CODE_BODY_FIELDS = ['code', 'language', 'wasmBase64', 'transformSpec'] as const;
const APPROVAL_INPUT_PIN_FIELDS = ['governedSchemaHash', 'schemaHash', '_governed_schema_hash'] as const;
const ARRAY_PIN_CONTAINERS = ['tools', 'approvals', 'toolPins'] as const;

type SkippedRunMode = 'draft' | 'dry_run' | 'shadow';
export type FlowEffectiveRunMode = 'live' | 'manual' | SkippedRunMode;

type EffectiveOnErrorStrategy = 'fail' | 'route' | 'continue' | 'custom';

const ON_ERROR_STRICTNESS: Readonly<Record<EffectiveOnErrorStrategy, number>> = {
  fail: 2,
  route: 1,
  custom: 1,
  continue: 0,
};

interface CollectedFlowGraph {
  readonly nodes: Map<string, Record<string, unknown>>;
  readonly effectiveRunModes: Map<string, FlowEffectiveRunMode>;
  readonly reachableNodeIds: ReadonlySet<string>;
  readonly triggers: Map<string, Record<string, unknown>>;
  readonly tenants: Map<string, Record<string, unknown>>;
  readonly errorRouteTargets: Map<string, Set<string>>;
}

interface MutableCollectedFlowGraph extends CollectedFlowGraph {
  readonly reachableNodeIds: Set<string>;
}

type ScopeEntry =
  | { readonly kind: 'definition'; readonly triggerId: string | null }
  | { readonly kind: 'inline_sequence' }
  | { readonly kind: 'inline_graph'; readonly loopNodeId: string; readonly explicitEntry: string | null };

interface ExtractedSchemaPin {
  readonly scope: string;
  readonly toolIdentity: string;
  readonly label: string;
  readonly value: unknown;
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeJsonValue(value: unknown, active: Set<object>, depth: number): unknown {
  if (depth > 64) throw new Error('Flow diff input exceeds nesting depth limit');
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Flow diff input contains non-finite number');
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value !== 'object') throw new Error('Flow diff input must be plain JSON data');
  if (active.has(value)) throw new Error('Flow diff input contains cyclic reference');
  active.add(value);
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        const desc = Object.getOwnPropertyDescriptor(value, String(i));
        if (!desc || !('value' in desc)) throw new Error('Flow diff input forbids array holes and accessors');
        out.push(normalizeJsonValue(desc.value, active, depth + 1));
      }
      return out;
    }
    if (!isPlainRecord(value)) throw new Error('Flow diff input must contain plain JSON objects');
    const keys = Reflect.ownKeys(value);
    if (keys.some(k => typeof k !== 'string')) throw new Error('Flow diff input forbids symbol keys');
    const sortedKeys = (keys as string[]).sort(compareLex);
    const out: Record<string, unknown> = {};
    for (const key of sortedKeys) {
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !('value' in desc) || !desc.enumerable) {
        throw new Error('Flow diff input forbids accessors and non-enumerable properties');
      }
      if (desc.value === undefined) continue;
      out[key] = normalizeJsonValue(desc.value, active, depth + 1);
    }
    return out;
  } finally {
    active.delete(value);
  }
}

function normalizeRootFlow(raw: unknown, label: string): Record<string, unknown> {
  if (!isPlainRecord(raw)) {
    throw new Error(`Flow diff expects ${label} to be a plain JSON object`);
  }
  return normalizeJsonValue(raw, new Set<object>(), 0) as Record<string, unknown>;
}

function canonicalKey(value: unknown): string {
  if (value === undefined) return 'undefined';
  return canonicalizeJson(value);
}

function stripNodeLayout(node: unknown, depth = 0): unknown {
  if (depth > MAX_TRAVERSAL_DEPTH || !isPlainRecord(node)) return node;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(node)) {
    if (LAYOUT_FIELD_KEYS.has(key)) continue;
    if (key === 'body' && node.type === 'for_each') {
      out[key] = stripForEachBodyLayout(node[key], depth + 1);
    } else if (key === 'definition' && node.type === 'subflow') {
      out[key] = stripDefinitionLayout(node[key], depth + 1);
    } else {
      out[key] = node[key];
    }
  }
  return out;
}

function stripForEachBodyLayout(body: unknown, depth = 0): unknown {
  if (depth > MAX_TRAVERSAL_DEPTH) return body;
  if (Array.isArray(body)) {
    return body.map(child => stripNodeLayout(child, depth + 1));
  }
  if (isPlainRecord(body)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(body)) {
      if (LAYOUT_FIELD_KEYS.has(key)) continue;
      out[key] = key === 'nodes' && Array.isArray(body.nodes)
        ? body.nodes.map(child => stripNodeLayout(child, depth + 1))
        : body[key];
    }
    return out;
  }
  return body;
}

function stripDefinitionLayout(def: unknown, depth = 0): unknown {
  if (depth > MAX_TRAVERSAL_DEPTH || !isPlainRecord(def)) return def;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(def)) {
    if (LAYOUT_FIELD_KEYS.has(key)) continue;
    if (key === 'trigger' && isPlainRecord(def.trigger)) {
      out[key] = stripNodeLayout(def.trigger, depth + 1);
    } else if (key === 'nodes' && Array.isArray(def.nodes)) {
      out[key] = def.nodes.map(child => stripNodeLayout(child, depth + 1));
    } else {
      out[key] = def[key];
    }
  }
  return out;
}

function valuesEqual(before: unknown, after: unknown): boolean {
  if (before === undefined && after === undefined) return true;
  if (before === undefined || after === undefined) return false;
  return canonicalKey(before) === canonicalKey(after);
}

function makeFieldChange(field: string, before: unknown, after: unknown): FlowFieldChange {
  return {
    field,
    ...(before !== undefined ? { before } : {}),
    ...(after !== undefined ? { after } : {}),
  };
}

function summarizeNode(node: Record<string, unknown>): FlowNodeSummary {
  const id = typeof node.id === 'string' ? node.id : '';
  const type = typeof node.type === 'string' ? node.type : 'unknown';
  const tool = typeof node.tool === 'string' ? node.tool : undefined;
  const sideEffects = typeof node.sideEffects === 'string' ? node.sideEffects : undefined;
  return {
    id,
    type,
    ...(tool !== undefined ? { tool } : {}),
    ...(sideEffects !== undefined ? { sideEffects } : {}),
  };
}

function indexTopLevelNodes(flow: Record<string, unknown>): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  if (!Array.isArray(flow.nodes)) return map;
  for (const entry of flow.nodes) {
    if (isPlainRecord(entry) && typeof entry.id === 'string' && entry.id.length > 0) {
      map.set(entry.id, entry);
    }
  }
  return map;
}

function qualifyScope(scopePrefix: string, segment: string): string {
  return scopePrefix.length > 0 ? `${scopePrefix} > ${segment}` : segment;
}

function collectErrorRouteEdges(
  rawEdges: unknown,
  scopePrefix: string,
  out: Map<string, Set<string>>,
): void {
  if (!Array.isArray(rawEdges)) return;
  for (const entry of rawEdges) {
    if (
      !isPlainRecord(entry) ||
      typeof entry.from !== 'string' ||
      typeof entry.to !== 'string' ||
      entry.port !== 'error'
    ) {
      continue;
    }
    const fromScoped = qualifyScope(scopePrefix, entry.from);
    let targets = out.get(fromScoped);
    if (!targets) {
      targets = new Set<string>();
      out.set(fromScoped, targets);
    }
    targets.add(entry.to);
  }
}

function normalizeRunMode(node: Record<string, unknown>): FlowEffectiveRunMode {
  const raw = node.runMode;
  if (raw === 'draft' || raw === 'dry_run' || raw === 'shadow' || raw === 'manual') {
    return raw;
  }
  return 'live';
}

function isSkippedRunMode(mode: FlowEffectiveRunMode): mode is SkippedRunMode {
  return mode === 'draft' || mode === 'dry_run' || mode === 'shadow';
}

function describeExternalWriteNode(node: Record<string, unknown>): string {
  const type = typeof node.type === 'string' ? node.type : 'unknown';
  if (typeof node.tool === 'string') {
    return `${type} (${node.tool})`;
  }
  if (type === 'http_request' && typeof node.method === 'string') {
    return `${type} ${node.method.toUpperCase()}`;
  }
  return type;
}

function hasInlineForEachBody(node: Record<string, unknown>): boolean {
  return Array.isArray(node.body) || (isPlainRecord(node.body) && Array.isArray(node.body.nodes));
}

function isUnskippableControlFlowNode(node: Record<string, unknown>): boolean {
  return node.type === 'branch' || node.type === 'switch' || node.type === 'parallel';
}

function isEffectivelySkippedNode(
  node: Record<string, unknown>,
  ownMode: FlowEffectiveRunMode,
): boolean {
  return isSkippedRunMode(ownMode) && !isUnskippableControlFlowNode(node);
}

function collectDeclaredSwitchCasePorts(node: Record<string, unknown>): ReadonlySet<string> | null {
  if (!Array.isArray(node.cases)) return null;
  const ports = new Set<string>();
  for (const entry of node.cases) {
    if (typeof entry === 'string') {
      ports.add(entry);
    } else if (isPlainRecord(entry)) {
      if (typeof entry.port === 'string') ports.add(entry.port);
      if (typeof entry.name === 'string') ports.add(entry.name);
    }
  }
  return ports;
}

function canTraverseOutgoingPort(
  node: Record<string, unknown>,
  ownMode: FlowEffectiveRunMode,
  port: string,
  declaredSwitchCasePorts?: ReadonlySet<string> | null,
): boolean {
  // Skipped non-control-flow nodes short-circuit and emit Output::out ("out") only
  // (crates/flows-worker/src/workflow/run_mode.rs, packages/config/src/simulator.ts).
  if (isEffectivelySkippedNode(node, ownMode)) {
    return port === 'out';
  }

  const onError = extractEffectiveOnErrorStrategy(node).effective;
  if (port === 'error') {
    return onError === 'route';
  }

  const type = typeof node.type === 'string' ? node.type : '';
  switch (type) {
    case 'for_each':
      // Live for_each finishes on after_loop, which activates after_loop, done, and out.
      // Edge-defined loops (without an inline body) also execute their loop body via item/body.
      return (
        port === 'after_loop' ||
        port === 'done' ||
        port === 'out' ||
        (!hasInlineForEachBody(node) && (port === 'item' || port === 'body'))
      );
    case 'branch':
      return port === 'true' || port === 'false' || (onError === 'continue' && port === 'out');
    case 'switch':
      return (
        port === 'default' ||
        (onError === 'continue' && port === 'out') ||
        declaredSwitchCasePorts === null ||
        (declaredSwitchCasePorts !== undefined && declaredSwitchCasePorts.has(port))
      );
    case 'approval':
      return (
        port === 'approved' ||
        port === 'rejected' ||
        port === 'expired' ||
        (onError === 'continue' && port === 'out')
      );
    case 'hold_until':
      return port === 'matched' || port === 'timeout' || (onError === 'continue' && port === 'out');
    case 'stop_and_error':
      return onError === 'continue' && port === 'out';
    case 'parallel':
      return true;
    default:
      return port === 'out';
  }
}

function computeScopeReachableNodeIds(
  scopeNodes: ReadonlyMap<string, Record<string, unknown>>,
  orderedNodeIds: readonly string[],
  rawEdges: unknown,
  entry: ScopeEntry,
): Set<string> {
  const reachable = new Set<string>();
  if (scopeNodes.size === 0) return reachable;

  const outgoing = new Map<string, Array<{ readonly port: string; readonly to: string }>>();
  const addEdge = (from: string, port: string, to: string): void => {
    let list = outgoing.get(from);
    if (!list) {
      list = [];
      outgoing.set(from, list);
    }
    list.push({ port, to });
  };

  const roots: string[] = [];
  const addRoot = (id: string): void => {
    if (scopeNodes.has(id) && !reachable.has(id)) {
      reachable.add(id);
      roots.push(id);
    }
  };

  if (entry.kind === 'inline_sequence' || (entry.kind === 'inline_graph' && !Array.isArray(rawEdges))) {
    for (let i = 1; i < orderedNodeIds.length; i++) {
      addEdge(orderedNodeIds[i - 1]!, 'out', orderedNodeIds[i]!);
    }
    if (entry.kind === 'inline_graph' && entry.explicitEntry !== null) {
      addRoot(entry.explicitEntry);
    } else if (orderedNodeIds.length > 0) {
      addRoot(orderedNodeIds[0]!);
    }
  } else if (entry.kind === 'definition' && (!Array.isArray(rawEdges) || entry.triggerId === null)) {
    for (const id of scopeNodes.keys()) {
      reachable.add(id);
    }
    return reachable;
  } else if (Array.isArray(rawEdges)) {
    const explicitInlineEntryTargets: string[] = [];
    for (const raw of rawEdges) {
      if (!isPlainRecord(raw) || typeof raw.from !== 'string' || typeof raw.to !== 'string') continue;
      if (raw.port !== undefined && typeof raw.port !== 'string') continue;
      const port = raw.port ?? 'out';
      if (!scopeNodes.has(raw.to)) continue;
      if (entry.kind === 'definition' && raw.from === entry.triggerId) {
        if (port === 'out') addRoot(raw.to);
        continue;
      }
      if (entry.kind === 'inline_graph' && raw.from === entry.loopNodeId) {
        if (port === 'item' || port === 'out' || port === 'body') {
          explicitInlineEntryTargets.push(raw.to);
        }
        continue;
      }
      if (scopeNodes.has(raw.from)) {
        addEdge(raw.from, port, raw.to);
      }
    }

    if (entry.kind === 'inline_graph') {
      if (explicitInlineEntryTargets.length > 0) {
        for (const target of explicitInlineEntryTargets) addRoot(target);
      } else if (entry.explicitEntry !== null) {
        addRoot(entry.explicitEntry);
      } else if (orderedNodeIds.length > 0) {
        addRoot(orderedNodeIds[0]!);
      }
    }
  }

  const switchCasePortsByNodeId = new Map<string, ReadonlySet<string> | null>();
  for (const [id, node] of scopeNodes) {
    if (node.type === 'switch') {
      switchCasePortsByNodeId.set(id, collectDeclaredSwitchCasePorts(node));
    }
  }

  let head = 0;
  while (head < roots.length) {
    const currentId = roots[head++]!;
    const currentNode = scopeNodes.get(currentId);
    if (!currentNode) continue;
    const edges = outgoing.get(currentId);
    if (!edges) continue;
    const ownMode = normalizeRunMode(currentNode);
    const declaredSwitchCasePorts =
      currentNode.type === 'switch' ? (switchCasePortsByNodeId.get(currentId) ?? null) : undefined;
    for (const edge of edges) {
      if (reachable.has(edge.to)) continue;
      if (!canTraverseOutgoingPort(currentNode, ownMode, edge.port, declaredSwitchCasePorts)) continue;
      reachable.add(edge.to);
      roots.push(edge.to);
    }
  }

  return reachable;
}

function collectNodeList(
  rawNodes: unknown,
  rawEdges: unknown,
  scopePrefix: string,
  entrySpec: ScopeEntry,
  inheritedSkippedMode: SkippedRunMode | null,
  scopeReachable: boolean,
  out: MutableCollectedFlowGraph,
  active: Set<object>,
  depth: number,
): void {
  if (depth > MAX_TRAVERSAL_DEPTH || !Array.isArray(rawNodes)) return;

  const scopeNodes = new Map<string, Record<string, unknown>>();
  const orderedNodeIds: string[] = [];
  for (const entry of rawNodes) {
    if (!isPlainRecord(entry) || typeof entry.id !== 'string' || entry.id.length === 0) continue;
    if (!scopeNodes.has(entry.id)) {
      scopeNodes.set(entry.id, entry);
      orderedNodeIds.push(entry.id);
    }
  }

  const scopeReachableIds = scopeReachable
    ? computeScopeReachableNodeIds(scopeNodes, orderedNodeIds, rawEdges, entrySpec)
    : new Set<string>();

  for (const entry of rawNodes) {
    if (!isPlainRecord(entry) || typeof entry.id !== 'string' || entry.id.length === 0) continue;
    if (active.has(entry)) continue;
    active.add(entry);
    try {
      const scopedId = qualifyScope(scopePrefix, entry.id);
      const ownMode = normalizeRunMode(entry);
      const effectiveMode: FlowEffectiveRunMode = inheritedSkippedMode ?? ownMode;
      const nodeReachable = scopeReachableIds.has(entry.id);
      const childSkippedMode: SkippedRunMode | null =
        inheritedSkippedMode ?? (!isUnskippableControlFlowNode(entry) && isSkippedRunMode(ownMode) ? ownMode : null);
      const childScopeReachable = nodeReachable && childSkippedMode === null;
      if (!out.nodes.has(scopedId)) {
        out.nodes.set(scopedId, entry);
        out.effectiveRunModes.set(scopedId, effectiveMode);
        if (nodeReachable) {
          out.reachableNodeIds.add(scopedId);
        }
      }
      if (entry.type === 'for_each') {
        const loopPrefix = `${scopedId} > for_each`;
        if (Array.isArray(entry.body)) {
          collectNodeList(
            entry.body,
            undefined,
            loopPrefix,
            { kind: 'inline_sequence' },
            childSkippedMode,
            childScopeReachable,
            out,
            active,
            depth + 1,
          );
        } else if (isPlainRecord(entry.body)) {
          collectErrorRouteEdges(entry.body.edges, loopPrefix, out.errorRouteTargets);
          if (Array.isArray(entry.body.nodes)) {
            const explicitEntry = typeof entry.body.entry === 'string' && entry.body.entry.length > 0
              ? entry.body.entry
              : null;
            collectNodeList(
              entry.body.nodes,
              entry.body.edges,
              loopPrefix,
              { kind: 'inline_graph', loopNodeId: entry.id, explicitEntry },
              childSkippedMode,
              childScopeReachable,
              out,
              active,
              depth + 1,
            );
          }
        }
      } else if (entry.type === 'subflow' && isPlainRecord(entry.definition)) {
        const subflowPrefix = `${scopedId} > subflow`;
        collectDefinitionGraph(
          entry.definition,
          subflowPrefix,
          childSkippedMode,
          childScopeReachable,
          out,
          active,
          depth + 1,
        );
      }
    } finally {
      active.delete(entry);
    }
  }
}

function collectDefinitionGraph(
  definition: Record<string, unknown>,
  scopePrefix: string,
  inheritedSkippedMode: SkippedRunMode | null,
  scopeReachable: boolean,
  out: MutableCollectedFlowGraph,
  active: Set<object>,
  depth: number,
): void {
  if (depth > MAX_TRAVERSAL_DEPTH || active.has(definition)) return;
  active.add(definition);
  try {
    let triggerId: string | null = null;
    if (isPlainRecord(definition.trigger)) {
      out.triggers.set(qualifyScope(scopePrefix, 'trigger'), definition.trigger);
      if (typeof definition.trigger.id === 'string' && definition.trigger.id.length > 0) {
        triggerId = definition.trigger.id;
      }
    }
    if (isPlainRecord(definition.tenant)) {
      out.tenants.set(qualifyScope(scopePrefix, 'tenant'), definition.tenant);
    }
    collectErrorRouteEdges(definition.edges, scopePrefix, out.errorRouteTargets);
    collectNodeList(
      definition.nodes,
      definition.edges,
      scopePrefix,
      { kind: 'definition', triggerId },
      inheritedSkippedMode,
      scopeReachable,
      out,
      active,
      depth,
    );
  } finally {
    active.delete(definition);
  }
}

function collectFlowGraph(flow: Record<string, unknown>): CollectedFlowGraph {
  const out: MutableCollectedFlowGraph = {
    nodes: new Map<string, Record<string, unknown>>(),
    effectiveRunModes: new Map<string, FlowEffectiveRunMode>(),
    reachableNodeIds: new Set<string>(),
    triggers: new Map<string, Record<string, unknown>>(),
    tenants: new Map<string, Record<string, unknown>>(),
    errorRouteTargets: new Map<string, Set<string>>(),
  };
  collectDefinitionGraph(flow, '', null, true, out, new Set<object>(), 0);
  return out;
}

function normalizeEdges(flow: Record<string, unknown>): Map<string, FlowEdgeKey> {
  const map = new Map<string, FlowEdgeKey>();
  if (!Array.isArray(flow.edges)) return map;
  for (const entry of flow.edges) {
    if (
      !isPlainRecord(entry) ||
      typeof entry.from !== 'string' ||
      typeof entry.to !== 'string' ||
      typeof entry.port !== 'string'
    ) {
      continue;
    }
    const key = `${entry.from}\u0000${entry.to}\u0000${entry.port}`;
    if (!map.has(key)) {
      map.set(key, {
        from: entry.from,
        to: entry.to,
        port: entry.port,
        label: `${entry.from} -> ${entry.to} [${entry.port}]`,
      });
    }
  }
  return map;
}

function isExternalWriteNode(node: Record<string, unknown>): boolean {
  const type = typeof node.type === 'string' ? node.type : '';
  if (typeof node.sideEffects === 'string' && node.sideEffects !== 'none') {
    return true;
  }
  if (type === 'connect_tool') {
    return node.sideEffects !== 'none';
  }
  if (type === 'http_request') {
    const method = typeof node.method === 'string' ? node.method.toUpperCase() : 'GET';
    return !READ_ONLY_HTTP_METHODS.has(method);
  }
  if (type === 'file_transform') {
    return node.operation === 'blob_put';
  }
  if (type === 'cli') {
    return node.sideEffects !== 'none';
  }
  if (type === 'agent_loop') {
    return node.mutationPolicy === 'warrant_required';
  }
  if (type === 'agent') {
    return node.writePolicy === 'warrant_required' || node.allowGovernedWrites === true;
  }
  return false;
}

function findChangedMaterialWriteFields(
  beforeNode: Record<string, unknown>,
  afterNode: Record<string, unknown>,
): string[] {
  const afterType = typeof afterNode.type === 'string' ? afterNode.type : '';
  const keys = new Set<string>([...Object.keys(beforeNode), ...Object.keys(afterNode)]);
  const changed: string[] = [];

  for (const field of [...keys].sort(compareLex)) {
    if (
      field === 'type' ||
      COSMETIC_NODE_FIELD_KEYS.has(field) ||
      SEPARATELY_GOVERNED_WRITE_FIELD_KEYS.has(field)
    ) {
      continue;
    }
    if (afterType === 'http_request' && field === 'method') {
      const beforeMethod = typeof beforeNode.method === 'string' ? beforeNode.method.toUpperCase() : 'GET';
      const afterMethod = typeof afterNode.method === 'string' ? afterNode.method.toUpperCase() : 'GET';
      if (beforeMethod !== afterMethod) changed.push(field);
      continue;
    }
    if ((afterType === 'agent_loop' || afterType === 'agent') && field === 'allowedTools') {
      const beforeTools = new Set(
        Array.isArray(beforeNode.allowedTools)
          ? beforeNode.allowedTools.filter((t): t is string => typeof t === 'string')
          : [],
      );
      const addedTools = Array.isArray(afterNode.allowedTools)
        ? afterNode.allowedTools.filter((t): t is string => typeof t === 'string' && !beforeTools.has(t))
        : [];
      if (addedTools.length > 0) changed.push(field);
      continue;
    }
    if (!valuesEqual(beforeNode[field], afterNode[field])) {
      changed.push(field);
    }
  }

  return changed;
}

function describeWriteModification(
  beforeNode: Record<string, unknown>,
  afterNode: Record<string, unknown>,
): string | null {
  const beforeType = typeof beforeNode.type === 'string' ? beforeNode.type : '';
  const afterType = typeof afterNode.type === 'string' ? afterNode.type : '';
  if (beforeType !== afterType) {
    return `External write node changed type from ${beforeType || 'unknown'} to ${afterType || 'unknown'}`;
  }
  if (afterType === 'connect_tool') {
    if (!valuesEqual(beforeNode.tool, afterNode.tool)) {
      return `External write tool changed from ${String(beforeNode.tool ?? 'unset')} to ${String(afterNode.tool ?? 'unset')}`;
    }
    if (beforeNode.sideEffects === 'idempotent' && afterNode.sideEffects === 'non_idempotent') {
      return 'External write sideEffects escalated from idempotent to non_idempotent';
    }
  } else if (afterType === 'http_request') {
    const beforeMethod = typeof beforeNode.method === 'string' ? beforeNode.method.toUpperCase() : 'GET';
    const afterMethod = typeof afterNode.method === 'string' ? afterNode.method.toUpperCase() : 'GET';
    if (beforeMethod !== afterMethod || !valuesEqual(beforeNode.url, afterNode.url)) {
      return `External write HTTP target changed (${beforeMethod} -> ${afterMethod})`;
    }
  } else if (afterType === 'file_transform') {
    if (!valuesEqual(beforeNode.operation, afterNode.operation)) {
      return 'External write file_transform operation changed';
    }
  } else if (afterType === 'cli') {
    if (!valuesEqual(beforeNode.command, afterNode.command)) {
      return 'External write CLI command changed';
    }
  } else if (afterType === 'agent_loop' || afterType === 'agent') {
    const beforeTools = new Set(
      Array.isArray(beforeNode.allowedTools)
        ? beforeNode.allowedTools.filter((t): t is string => typeof t === 'string')
        : [],
    );
    const addedTools = Array.isArray(afterNode.allowedTools)
      ? afterNode.allowedTools.filter((t): t is string => typeof t === 'string' && !beforeTools.has(t))
      : [];
    if (addedTools.length > 0) {
      return `External write agent allowedTools added: ${addedTools.sort(compareLex).join(', ')}`;
    }
  }
  const changedMaterialFields = findChangedMaterialWriteFields(beforeNode, afterNode);
  if (changedMaterialFields.length > 0) {
    return `External write material inputs changed (${changedMaterialFields.join(', ')})`;
  }
  return null;
}

const DEFAULT_APPROVAL_EXPIRY_SEC = 86_400;
const DEFAULT_APPROVAL_RISK = 'standard';
const APPROVAL_SCHEMA_PIN_KEYS = new Set([
  'schemaHash',
  'governedSchemaHash',
  '_governed_schema_hash',
]);
const APPROVAL_TOP_LEVEL_SPEC_KEYS = new Set([
  'ledgerAction',
  'target',
  'expiresInSec',
  'risk',
  'subject',
  'amountCents',
  'currency',
  'input',
]);
// Exact top-level extra keys promoted into `spec.input` by `crates/flows-worker/src/workflow/approval.rs`
// (`Binding::resolve_with_contract` lines 281-337 and `cli_binding` lines 350-392).
const APPROVAL_PROMOTED_BINDING_KEYS = [
  'governedTool',
  'governedArgs',
  'cliPayloadSha256',
  'governedCliPayloadSha256',
] as const;
const APPROVAL_CLI_COMMAND_KEYS = ['runnerQueue', 'binaryId', 'args'] as const;

/**
 * Normalizes an `approval` node to the exact effective governance specification
 * constructed by `crates/flows-worker/src/workflow/approval.rs` (`decide` +
 * `Binding::resolve_with_contract` + `cli_binding`).
 *
 * - Top-level `ledgerAction`, `target`, `expiresInSec` (default 86400), `risk`
 *   (default "standard"), `subject`, `amountCents`, and `currency` NEVER fall
 *   back to `input.*` or unsupported aliases like `action` / `timeoutSec`.
 * - Only top-level fields actually promoted into `spec.input` by `approval.rs`
 *   (`governedTool`, `governedArgs`, `cliPayloadSha256`, `governedCliPayloadSha256`,
 *   and CLI `runnerQueue`/`binaryId`/`args` when all three are present) normalize
 *   identically across top-level and `input`.
 */
function normalizeApprovalBindingForDiff(node: Record<string, unknown>): Record<string, unknown> {
  const rawInput = node.input;
  const inputIsExpr = isPlainRecord(rawInput) && Object.hasOwn(rawInput, '$expr');
  const inputObj = isPlainRecord(rawInput) && !inputIsExpr ? rawInput : undefined;
  const hasNonRecordInput = rawInput !== undefined && inputObj === undefined;

  const normalized: Record<string, unknown> = {
    ledgerAction: node.ledgerAction,
    target: node.target,
    expiresInSec: node.expiresInSec !== undefined ? node.expiresInSec : DEFAULT_APPROVAL_EXPIRY_SEC,
    risk: node.risk !== undefined ? node.risk : DEFAULT_APPROVAL_RISK,
    subject: node.subject,
    amountCents: node.amountCents,
    currency: node.currency,
  };

  const hasCliCommand =
    !hasNonRecordInput &&
    APPROVAL_CLI_COMMAND_KEYS.every(
      key =>
        (Object.hasOwn(node, key) && node[key] !== undefined) ||
        (inputObj !== undefined && Object.hasOwn(inputObj, key) && inputObj[key] !== undefined),
    );
  const promotedTopKeys = new Set<string>();

  if (hasNonRecordInput) {
    normalized.input = rawInput;
  } else {
    const effectiveInput: Record<string, unknown> = {};
    if (inputObj !== undefined) {
      for (const key of Object.keys(inputObj).sort(compareLex)) {
        if (APPROVAL_SCHEMA_PIN_KEYS.has(key)) continue;
        if (inputObj[key] !== undefined) {
          effectiveInput[key] = inputObj[key];
        }
      }
    }
    const keysToPromote: readonly string[] = hasCliCommand
      ? [...APPROVAL_PROMOTED_BINDING_KEYS, ...APPROVAL_CLI_COMMAND_KEYS]
      : APPROVAL_PROMOTED_BINDING_KEYS;
    for (const key of keysToPromote) {
      if (!Object.hasOwn(node, key) || node[key] === undefined) continue;
      promotedTopKeys.add(key);
      if (Object.hasOwn(effectiveInput, key) && !valuesEqual(effectiveInput[key], node[key])) {
        effectiveInput[key] = { __approvalBindingConflict: [effectiveInput[key], node[key]] };
      } else {
        effectiveInput[key] = node[key];
      }
    }
    if (Object.keys(effectiveInput).length > 0) {
      const sortedInput: Record<string, unknown> = {};
      for (const key of Object.keys(effectiveInput).sort(compareLex)) {
        sortedInput[key] = effectiveInput[key];
      }
      normalized.input = sortedInput;
    }
  }

  for (const key of Object.keys(node).sort(compareLex)) {
    if (
      key === 'type' ||
      COSMETIC_NODE_FIELD_KEYS.has(key) ||
      SEPARATELY_GOVERNED_WRITE_FIELD_KEYS.has(key) ||
      APPROVAL_SCHEMA_PIN_KEYS.has(key) ||
      APPROVAL_TOP_LEVEL_SPEC_KEYS.has(key) ||
      promotedTopKeys.has(key)
    ) {
      continue;
    }
    if (node[key] !== undefined) {
      normalized[key] = node[key];
    }
  }

  return normalized;
}

function findChangedApprovalBindingFields(
  beforeNode: Record<string, unknown>,
  afterNode: Record<string, unknown>,
): { readonly fields: string[]; readonly before: Record<string, unknown>; readonly after: Record<string, unknown> } {
  const beforeNorm = normalizeApprovalBindingForDiff(beforeNode);
  const afterNorm = normalizeApprovalBindingForDiff(afterNode);
  const keys = new Set<string>([...Object.keys(beforeNorm), ...Object.keys(afterNorm)]);
  const fields: string[] = [];
  const beforeChanged: Record<string, unknown> = {};
  const afterChanged: Record<string, unknown> = {};
  for (const field of [...keys].sort(compareLex)) {
    if (!valuesEqual(beforeNorm[field], afterNorm[field])) {
      fields.push(field);
      beforeChanged[field] = beforeNorm[field] ?? null;
      afterChanged[field] = afterNorm[field] ?? null;
    }
  }
  return { fields, before: beforeChanged, after: afterChanged };
}

function hasValidWarrantRefValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (isPlainRecord(value)) return Object.keys(value).length > 0;
  return false;
}

function extractWarrantedTools(node: Record<string, unknown>): Set<string> {
  const out = new Set<string>();
  const warrants = node.warrants;
  if (isPlainRecord(warrants)) {
    for (const [tool, entry] of Object.entries(warrants)) {
      if (isPlainRecord(entry) && hasValidWarrantRefValue(entry.warrantRef)) {
        out.add(tool);
      }
    }
  } else if (Array.isArray(warrants)) {
    warrants.forEach((entry, idx) => {
      if (isPlainRecord(entry) && hasValidWarrantRefValue(entry.warrantRef)) {
        const tool = nonEmptyString(entry.tool) ?? nonEmptyString(entry.name) ?? nonEmptyString(entry.governedTool) ?? String(idx);
        out.add(tool);
      }
    });
  }
  return out;
}

function hasApprovalProperty(node: Record<string, unknown>): boolean {
  const approval = node.approval;
  if (approval === true) return true;
  if (typeof approval === 'string') {
    const trimmed = approval.trim().toLowerCase();
    return trimmed.length > 0 && trimmed !== 'none' && trimmed !== 'false';
  }
  if (isPlainRecord(approval)) {
    if (approval.required === false || approval.enabled === false) return false;
    return Object.keys(approval).length > 0;
  }
  return false;
}

function collectRemovedApprovalGateFlags(
  target: string,
  beforeNode: Record<string, unknown>,
  afterNode: Record<string, unknown>,
  beforeMode: FlowEffectiveRunMode,
  afterMode: FlowEffectiveRunMode,
  riskFlags: FlowRiskFlag[],
): void {
  const ownBeforeMode = normalizeRunMode(beforeNode);
  const ownAfterMode = normalizeRunMode(afterNode);
  const afterSkipped = isSkippedRunMode(afterMode);

  if (beforeNode.type === 'approval' && !isSkippedRunMode(ownBeforeMode)) {
    if (afterNode.type !== 'approval') {
      const afterType = typeof afterNode.type === 'string' ? afterNode.type : 'unknown';
      riskFlags.push({
        kind: 'removed_approval_gate',
        severity: 'high',
        target,
        message: `Approval gate node changed type from approval to ${afterType}`,
        before: 'approval',
        after: afterType,
      });
    } else if (isSkippedRunMode(ownAfterMode)) {
      riskFlags.push({
        kind: 'removed_approval_gate',
        severity: 'high',
        target,
        message: `Approval gate node disabled via runMode=${ownAfterMode}`,
        before: 'approval',
        after: ownAfterMode,
      });
    }
  }

  if (beforeNode.type !== 'approval' && afterSkipped) {
    return;
  }

  const beforeManual = beforeMode === 'manual' || ownBeforeMode === 'manual';
  const afterManual = afterMode === 'manual';
  if (beforeManual && !afterManual && !afterSkipped) {
    riskFlags.push({
      kind: 'removed_approval_gate',
      severity: 'high',
      target,
      message: `Removed manual confirmation gate (runMode=manual -> ${afterMode})`,
      before: 'manual',
      after: afterMode,
    });
  }

  if (beforeNode.requireApproval === true && afterNode.requireApproval !== true) {
    riskFlags.push({
      kind: 'removed_approval_gate',
      severity: 'high',
      target,
      message: 'Removed requireApproval gate from node',
      before: beforeNode.requireApproval,
      after: afterNode.requireApproval ?? null,
    });
  }

  if (hasApprovalProperty(beforeNode) && !hasApprovalProperty(afterNode)) {
    riskFlags.push({
      kind: 'removed_approval_gate',
      severity: 'high',
      target,
      message: 'Removed approval requirement from node',
      before: beforeNode.approval,
      after: afterNode.approval ?? null,
    });
  }

  if (hasValidWarrantRefValue(beforeNode.warrantRef) && !hasValidWarrantRefValue(afterNode.warrantRef)) {
    riskFlags.push({
      kind: 'removed_approval_gate',
      severity: 'high',
      target,
      message: 'Removed warrantRef approval binding from node',
      before: beforeNode.warrantRef,
      after: afterNode.warrantRef ?? null,
    });
  }

  const beforeWarranted = extractWarrantedTools(beforeNode);
  const afterWarranted = extractWarrantedTools(afterNode);
  if (beforeWarranted.size > 0) {
    if (afterWarranted.size === 0) {
      riskFlags.push({
        kind: 'removed_approval_gate',
        severity: 'high',
        target,
        message: 'Removed warrant approval bindings from node',
        before: beforeNode.warrants,
        after: afterNode.warrants ?? null,
      });
    } else {
      const hasAllowedToolsList = Array.isArray(afterNode.allowedTools);
      const afterAllowedTools = new Set(
        Array.isArray(afterNode.allowedTools)
          ? afterNode.allowedTools.filter((t): t is string => typeof t === 'string')
          : [],
      );
      for (const tool of [...beforeWarranted].sort(compareLex)) {
        if (
          !afterWarranted.has(tool) &&
          (!hasAllowedToolsList ||
            afterAllowedTools.has(tool) ||
            (isPlainRecord(afterNode.warrants) && Object.hasOwn(afterNode.warrants, tool)))
        ) {
          riskFlags.push({
            kind: 'removed_approval_gate',
            severity: 'high',
            target,
            message: `Removed warrant approval binding for tool ${tool}`,
            before: tool,
            after: null,
          });
        }
      }
    }
  }
}

function extractEffectiveOnErrorStrategy(node: Record<string, unknown>): {
  readonly explicit: string;
  readonly effective: EffectiveOnErrorStrategy;
} {
  const onError = node.onError;
  if (onError === undefined || onError === null) {
    return { explicit: 'unset', effective: 'fail' };
  }
  const raw = typeof onError === 'string'
    ? onError.trim().toLowerCase()
    : isPlainRecord(onError) && typeof onError.strategy === 'string'
      ? onError.strategy.trim().toLowerCase()
      : '';
  if (raw === '' || raw === 'fail') {
    return { explicit: raw || 'unset', effective: 'fail' };
  }
  if (raw === 'route' || raw === 'continue') {
    return { explicit: raw, effective: raw };
  }
  return { explicit: raw || 'custom', effective: 'custom' };
}

function extractRetryAttempts(node: Record<string, unknown>): {
  readonly hasRetry: boolean;
  readonly maxAttempts: number | null;
} {
  const retry = node.retry;
  if (!isPlainRecord(retry) || Object.keys(retry).length === 0) {
    return { hasRetry: false, maxAttempts: null };
  }
  const maxAttempts =
    typeof retry.maxAttempts === 'number' && Number.isFinite(retry.maxAttempts)
      ? retry.maxAttempts
      : null;
  return { hasRetry: true, maxAttempts };
}

function extractOnErrorTarget(node: Record<string, unknown>): unknown {
  return isPlainRecord(node.onError) ? node.onError.target : undefined;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function addSchemaPin(
  out: Map<string, ExtractedSchemaPin>,
  scope: string,
  toolIdentity: string,
  label: string,
  value: unknown,
): void {
  const key = `${scope}\u0000${toolIdentity}`;
  if (!out.has(key)) {
    out.set(key, { scope, toolIdentity, label, value });
  }
}

function extractNodeSchemaPins(scope: string, node: Record<string, unknown>): Map<string, ExtractedSchemaPin> {
  const out = new Map<string, ExtractedSchemaPin>();

  if (Object.hasOwn(node, 'schemaHash')) {
    const tool = nonEmptyString(node.tool);
    addSchemaPin(
      out,
      scope,
      tool ? `tool:${tool}` : 'node:schemaHash',
      tool ? `schemaHash (${tool})` : 'schemaHash',
      node.schemaHash,
    );
  }

  if (Object.hasOwn(node, 'governedSchemaHash')) {
    const approvalInput = node.type === 'approval' && isPlainRecord(node.input) ? node.input : undefined;
    const tool =
      nonEmptyString(node.governedTool) ??
      nonEmptyString(approvalInput?.governedTool) ??
      nonEmptyString(approvalInput?.tool) ??
      nonEmptyString(approvalInput?._governed_tool);
    addSchemaPin(
      out,
      scope,
      tool ? `governed:${tool}` : 'node:governedSchemaHash',
      tool ? `governedSchemaHash (${tool})` : 'governedSchemaHash',
      node.governedSchemaHash,
    );
  }

  if (node.type === 'approval' && isPlainRecord(node.input)) {
    const inputTool =
      nonEmptyString(node.input.governedTool) ??
      nonEmptyString(node.input.tool) ??
      nonEmptyString(node.input._governed_tool) ??
      nonEmptyString(node.governedTool);
    for (const field of APPROVAL_INPUT_PIN_FIELDS) {
      if (Object.hasOwn(node.input, field)) {
        addSchemaPin(
          out,
          scope,
          inputTool ? `approval_input:${inputTool}:${field}` : `approval_input:${field}`,
          `input.${field}`,
          node.input[field],
        );
      }
    }
  }

  if (isPlainRecord(node.warrants)) {
    for (const tool of Object.keys(node.warrants).sort(compareLex)) {
      const entry = node.warrants[tool];
      if (isPlainRecord(entry) && Object.hasOwn(entry, 'schemaHash')) {
        addSchemaPin(out, scope, `warrant:${tool}`, `warrants[${tool}].schemaHash`, entry.schemaHash);
      } else if (typeof entry === 'string') {
        addSchemaPin(out, scope, `warrant:${tool}`, `warrants[${tool}]`, entry);
      }
    }
  } else if (Array.isArray(node.warrants)) {
    node.warrants.forEach((entry, idx) => {
      if (!isPlainRecord(entry)) return;
      const tool = nonEmptyString(entry.tool) ?? nonEmptyString(entry.name) ?? nonEmptyString(entry.governedTool) ?? String(idx);
      if (Object.hasOwn(entry, 'schemaHash')) {
        addSchemaPin(out, scope, `warrant:${tool}:schemaHash`, `warrants[${tool}].schemaHash`, entry.schemaHash);
      }
      if (Object.hasOwn(entry, 'governedSchemaHash')) {
        addSchemaPin(out, scope, `warrant:${tool}:governedSchemaHash`, `warrants[${tool}].governedSchemaHash`, entry.governedSchemaHash);
      }
    });
  }

  if (isPlainRecord(node.schemaHashes)) {
    for (const tool of Object.keys(node.schemaHashes).sort(compareLex)) {
      addSchemaPin(out, scope, `schemaHashes:${tool}`, `schemaHashes[${tool}]`, node.schemaHashes[tool]);
    }
  }

  for (const container of ARRAY_PIN_CONTAINERS) {
    const arr = node[container];
    if (!Array.isArray(arr)) continue;
    arr.forEach((entry, idx) => {
      if (!isPlainRecord(entry)) return;
      const tool = nonEmptyString(entry.tool) ?? nonEmptyString(entry.governedTool) ?? nonEmptyString(entry.name) ?? String(idx);
      if (Object.hasOwn(entry, 'schemaHash')) {
        addSchemaPin(out, scope, `${container}:${tool}:schemaHash`, `${container}[${tool}].schemaHash`, entry.schemaHash);
      }
      if (Object.hasOwn(entry, 'governedSchemaHash')) {
        addSchemaPin(
          out,
          scope,
          `${container}:${tool}:governedSchemaHash`,
          `${container}[${tool}].governedSchemaHash`,
          entry.governedSchemaHash,
        );
      }
    });
  }

  return out;
}

function extractTriggerSchemaPins(scope: string, trigger: Record<string, unknown>): Map<string, ExtractedSchemaPin> {
  const out = new Map<string, ExtractedSchemaPin>();
  if (isPlainRecord(trigger.source) && Object.hasOwn(trigger.source, 'schemaHash')) {
    const tool = nonEmptyString(trigger.source.tool) ?? 'source';
    addSchemaPin(
      out,
      scope,
      `trigger_source:${tool}`,
      `source.schemaHash (${tool})`,
      trigger.source.schemaHash,
    );
  }
  return out;
}

function compareSchemaPinMaps(
  beforePins: Map<string, ExtractedSchemaPin>,
  afterPins: Map<string, ExtractedSchemaPin>,
  riskFlags: FlowRiskFlag[],
): void {
  const keys = new Set<string>([...beforePins.keys(), ...afterPins.keys()]);
  for (const key of [...keys].sort(compareLex)) {
    const beforePin = beforePins.get(key);
    const afterPin = afterPins.get(key);
    if (!beforePin && afterPin) {
      riskFlags.push({
        kind: 'tool_schema_pin_changed',
        severity: 'high',
        target: afterPin.scope,
        message: `Tool schema pin (${afterPin.label}) added`,
        after: afterPin.value,
      });
    } else if (beforePin && !afterPin) {
      riskFlags.push({
        kind: 'tool_schema_pin_changed',
        severity: 'high',
        target: beforePin.scope,
        message: `Tool schema pin (${beforePin.label}) removed`,
        before: beforePin.value,
      });
    } else if (beforePin && afterPin && !valuesEqual(beforePin.value, afterPin.value)) {
      riskFlags.push({
        kind: 'tool_schema_pin_changed',
        severity: 'high',
        target: afterPin.scope,
        message: `Tool schema pin (${afterPin.label}) changed`,
        before: beforePin.value,
        after: afterPin.value,
      });
    }
  }
}

function extractSubflowRef(node: Record<string, unknown>): {
  readonly slug: string | null;
  readonly versionId: string | null;
  readonly hasEmbeddedDefinition: boolean;
} {
  return {
    slug: nonEmptyString(node.flowSlug) ?? nonEmptyString(node.slug),
    versionId: nonEmptyString(node.flowVersionId),
    hasEmbeddedDefinition: isPlainRecord(node.definition),
  };
}

function nodeBodyChanged(
  beforeNode: Record<string, unknown>,
  afterNode: Record<string, unknown>,
  includeLayout: boolean,
): boolean {
  const beforeBody = includeLayout ? beforeNode.body : stripForEachBodyLayout(beforeNode.body);
  const afterBody = includeLayout ? afterNode.body : stripForEachBodyLayout(afterNode.body);
  return !valuesEqual(beforeBody, afterBody);
}

function subflowDefinitionChanged(
  beforeNode: Record<string, unknown>,
  afterNode: Record<string, unknown>,
  includeLayout: boolean,
): boolean {
  const beforeDef = includeLayout ? beforeNode.definition : stripDefinitionLayout(beforeNode.definition);
  const afterDef = includeLayout ? afterNode.definition : stripDefinitionLayout(afterNode.definition);
  return !valuesEqual(beforeDef, afterDef);
}

function diffSemanticTriggerRecords(
  beforeTrigger: Record<string, unknown>,
  afterTrigger: Record<string, unknown>,
): FlowFieldChange[] {
  const changes: FlowFieldChange[] = [];
  const keys = new Set<string>([...Object.keys(beforeTrigger), ...Object.keys(afterTrigger)]);
  for (const key of [...keys].sort(compareLex)) {
    if (LAYOUT_FIELD_KEYS.has(key)) continue;
    if (!valuesEqual(beforeTrigger[key], afterTrigger[key])) {
      changes.push(makeFieldChange(key, beforeTrigger[key], afterTrigger[key]));
    }
  }
  return changes;
}

interface EnvelopeFlowEntry {
  readonly slug: string;
  readonly definition: Record<string, unknown>;
  readonly entryMeta: Record<string, unknown>;
}

interface ExtractedConfigEnvelope {
  readonly flows: Map<string, EnvelopeFlowEntry>;
  readonly schedules: Map<string, Record<string, unknown>>;
  readonly topMetadata: Record<string, unknown>;
}

export function isFlowsConfigEnvelope(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  if (value.schema === CONFIG_ENVELOPE_SCHEMA_ID || value.version === CONFIG_ENVELOPE_SCHEMA_ID) {
    return true;
  }
  if (!Array.isArray(value.nodes)) {
    if (isPlainRecord(value.resources) && Array.isArray(value.resources.flows)) return true;
    if (Array.isArray(value.flows)) return true;
  }
  return false;
}

function isEmptyFlowSentinel(doc: Record<string, unknown>): boolean {
  if (isFlowsConfigEnvelope(doc)) return false;
  for (const key of Object.keys(doc)) {
    if (key === 'nodes' || key === 'edges') {
      const value = doc[key];
      if (!Array.isArray(value) || value.length > 0) return false;
    } else {
      return false;
    }
  }
  return true;
}

function extractConfigEnvelope(doc: Record<string, unknown>): ExtractedConfigEnvelope {
  const flows = new Map<string, EnvelopeFlowEntry>();
  const schedules = new Map<string, Record<string, unknown>>();
  const topMetadata: Record<string, unknown> = {};

  if (isEmptyFlowSentinel(doc)) {
    return { flows, schedules, topMetadata };
  }

  if (!isFlowsConfigEnvelope(doc)) {
    const slug = nonEmptyString(doc.slug) ?? 'flow_0';
    flows.set(slug, { slug, definition: doc, entryMeta: {} });
    return { flows, schedules, topMetadata };
  }

  for (const key of Object.keys(doc)) {
    if (key === 'resources' || key === 'flows' || key === 'schedules' || key === 'content_sha256') {
      continue;
    }
    topMetadata[key] = doc[key];
  }

  const rawFlows =
    isPlainRecord(doc.resources) && Array.isArray(doc.resources.flows)
      ? doc.resources.flows
      : Array.isArray(doc.flows)
        ? doc.flows
        : [];
  const rawSchedules =
    isPlainRecord(doc.resources) && Array.isArray(doc.resources.schedules)
      ? doc.resources.schedules
      : Array.isArray(doc.schedules)
        ? doc.schedules
        : [];

  rawFlows.forEach((rawEntry, idx) => {
    if (!isPlainRecord(rawEntry)) return;
    let definition: Record<string, unknown>;
    const entryMeta: Record<string, unknown> = {};
    if (isPlainRecord(rawEntry.definition)) {
      definition = rawEntry.definition;
      for (const key of Object.keys(rawEntry)) {
        if (key !== 'definition') entryMeta[key] = rawEntry[key];
      }
    } else {
      definition = rawEntry;
    }
    const baseSlug =
      nonEmptyString(rawEntry.slug) ??
      nonEmptyString(definition.slug) ??
      `flow_${idx}`;
    const slug = flows.has(baseSlug) ? `${baseSlug}#${idx}` : baseSlug;
    flows.set(slug, { slug, definition, entryMeta });
  });

  rawSchedules.forEach((rawSched, idx) => {
    if (!isPlainRecord(rawSched)) return;
    const baseSlug = nonEmptyString(rawSched.slug) ?? `schedule_${idx}`;
    const slug = schedules.has(baseSlug) ? `${baseSlug}#${idx}` : baseSlug;
    schedules.set(slug, rawSched);
  });

  return { flows, schedules, topMetadata };
}

function extractFlowActivationState(
  entryMeta: Record<string, unknown>,
  definition: Record<string, unknown>,
): { readonly inactive: boolean; readonly label: string } {
  const enabled = entryMeta.enabled !== undefined ? entryMeta.enabled : definition.enabled;
  if (enabled === false) return { inactive: true, label: 'enabled=false' };
  const disabled = entryMeta.disabled !== undefined ? entryMeta.disabled : definition.disabled;
  if (disabled === true) return { inactive: true, label: 'disabled=true' };
  const active = entryMeta.active !== undefined ? entryMeta.active : definition.active;
  if (active === false) return { inactive: true, label: 'active=false' };
  const paused = entryMeta.paused !== undefined ? entryMeta.paused : definition.paused;
  if (paused === true) return { inactive: true, label: 'paused=true' };
  const rawStatus = nonEmptyString(entryMeta.status) ?? nonEmptyString(definition.status);
  if (rawStatus !== null) {
    const normalized = rawStatus.toLowerCase();
    if (INACTIVE_FLOW_STATUSES.has(normalized)) {
      return { inactive: true, label: `status=${normalized}` };
    }
    return { inactive: false, label: `status=${normalized}` };
  }
  if (enabled === true) return { inactive: false, label: 'enabled=true' };
  if (disabled === false) return { inactive: false, label: 'disabled=false' };
  if (active === true) return { inactive: false, label: 'active=true' };
  if (paused === false) return { inactive: false, label: 'paused=false' };
  return { inactive: false, label: 'active' };
}

function diffSingleFlowDefinitions(
  beforeFlow: Record<string, unknown>,
  afterFlow: Record<string, unknown>,
  includeLayout: boolean,
): FlowSemanticDiff {

  let layoutChanged = !valuesEqual(beforeFlow.ui, afterFlow.ui);

  const metadataChanges: FlowFieldChange[] = [];
  const topKeys = new Set<string>([...Object.keys(beforeFlow), ...Object.keys(afterFlow)]);
  for (const key of [...topKeys].sort(compareLex)) {
    if (key === 'nodes' || key === 'edges' || key === 'trigger') continue;
    if (key === 'ui' && !includeLayout) continue;
    if (!valuesEqual(beforeFlow[key], afterFlow[key])) {
      metadataChanges.push(makeFieldChange(key, beforeFlow[key], afterFlow[key]));
    }
  }

  const beforeTrigger = isPlainRecord(beforeFlow.trigger) ? beforeFlow.trigger : {};
  const afterTrigger = isPlainRecord(afterFlow.trigger) ? afterFlow.trigger : {};
  const triggerChanges: FlowFieldChange[] = [];
  const triggerKeys = new Set<string>([...Object.keys(beforeTrigger), ...Object.keys(afterTrigger)]);
  for (const key of [...triggerKeys].sort(compareLex)) {
    if (LAYOUT_FIELD_KEYS.has(key)) {
      if (!valuesEqual(beforeTrigger[key], afterTrigger[key])) layoutChanged = true;
      if (!includeLayout) continue;
    }
    if (!valuesEqual(beforeTrigger[key], afterTrigger[key])) {
      triggerChanges.push(makeFieldChange(key, beforeTrigger[key], afterTrigger[key]));
    }
  }

  const beforeTopNodes = indexTopLevelNodes(beforeFlow);
  const afterTopNodes = indexTopLevelNodes(afterFlow);
  const addedNodes: FlowNodeSummary[] = [];
  const removedNodes: FlowNodeSummary[] = [];
  const modifiedNodes: FlowModifiedNode[] = [];

  const topNodeIds = new Set<string>([...beforeTopNodes.keys(), ...afterTopNodes.keys()]);
  for (const id of [...topNodeIds].sort(compareLex)) {
    const beforeNode = beforeTopNodes.get(id);
    const afterNode = afterTopNodes.get(id);
    if (!beforeNode && afterNode) {
      addedNodes.push(summarizeNode(afterNode));
      continue;
    }
    if (beforeNode && !afterNode) {
      removedNodes.push(summarizeNode(beforeNode));
      continue;
    }
    if (!beforeNode || !afterNode) continue;

    const changedFields: FlowFieldChange[] = [];
    const fieldKeys = new Set<string>([...Object.keys(beforeNode), ...Object.keys(afterNode)]);
    for (const field of [...fieldKeys].sort(compareLex)) {
      if (field === 'id') continue;
      if (LAYOUT_FIELD_KEYS.has(field)) {
        if (!valuesEqual(beforeNode[field], afterNode[field])) layoutChanged = true;
        if (!includeLayout) continue;
      }
      if (field === 'body' && beforeNode.type === 'for_each' && afterNode.type === 'for_each') {
        if (!valuesEqual(beforeNode.body, afterNode.body) && !nodeBodyChanged(beforeNode, afterNode, false)) {
          layoutChanged = true;
        }
        if (nodeBodyChanged(beforeNode, afterNode, includeLayout)) {
          changedFields.push(makeFieldChange(field, beforeNode.body, afterNode.body));
        }
        continue;
      }
      if (field === 'definition' && beforeNode.type === 'subflow' && afterNode.type === 'subflow') {
        if (!valuesEqual(beforeNode.definition, afterNode.definition) && !subflowDefinitionChanged(beforeNode, afterNode, false)) {
          layoutChanged = true;
        }
        if (subflowDefinitionChanged(beforeNode, afterNode, includeLayout)) {
          changedFields.push(makeFieldChange(field, beforeNode.definition, afterNode.definition));
        }
        continue;
      }
      if (!valuesEqual(beforeNode[field], afterNode[field])) {
        changedFields.push(makeFieldChange(field, beforeNode[field], afterNode[field]));
      }
    }
    if (changedFields.length > 0) {
      modifiedNodes.push({
        id,
        beforeType: typeof beforeNode.type === 'string' ? beforeNode.type : 'unknown',
        afterType: typeof afterNode.type === 'string' ? afterNode.type : 'unknown',
        changedFields,
      });
    }
  }

  const beforeEdges = normalizeEdges(beforeFlow);
  const afterEdges = normalizeEdges(afterFlow);
  const addedEdges: FlowEdgeKey[] = [];
  const removedEdges: FlowEdgeKey[] = [];
  for (const [key, edge] of afterEdges) {
    if (!beforeEdges.has(key)) addedEdges.push(edge);
  }
  for (const [key, edge] of beforeEdges) {
    if (!afterEdges.has(key)) removedEdges.push(edge);
  }
  addedEdges.sort((a, b) => compareLex(a.label, b.label));
  removedEdges.sort((a, b) => compareLex(a.label, b.label));

  const riskFlags: FlowRiskFlag[] = [];
  const beforeGraph = collectFlowGraph(beforeFlow);
  const afterGraph = collectFlowGraph(afterFlow);

  // Compare triggers across top-level and all embedded subflow scopes
  const allTriggerScopes = new Set<string>([...beforeGraph.triggers.keys(), ...afterGraph.triggers.keys()]);
  for (const triggerTarget of [...allTriggerScopes].sort(compareLex)) {
    const prevTrigger = beforeGraph.triggers.get(triggerTarget);
    const nextTrigger = afterGraph.triggers.get(triggerTarget);
    if (!prevTrigger || !nextTrigger) continue;
    const semanticChanges = diffSemanticTriggerRecords(prevTrigger, nextTrigger);
    if (semanticChanges.length > 0) {
      const fields = semanticChanges.map(c => c.field).join(', ');
      riskFlags.push({
        kind: 'trigger_changed',
        severity: 'high',
        target: triggerTarget,
        message: `Trigger configuration changed (${fields})`,
        before: Object.fromEntries(semanticChanges.map(c => [c.field, c.before])),
        after: Object.fromEntries(semanticChanges.map(c => [c.field, c.after])),
      });
    }
    compareSchemaPinMaps(
      extractTriggerSchemaPins(triggerTarget, prevTrigger),
      extractTriggerSchemaPins(triggerTarget, nextTrigger),
      riskFlags,
    );
  }

  // Compare tenant connector profile changes across top-level and embedded subflows
  const rootAfterConnector = isPlainRecord(afterFlow.tenant)
    ? nonEmptyString(afterFlow.tenant.connectProfileSlug)
    : null;
  const allTenantScopes = new Set<string>([...beforeGraph.tenants.keys(), ...afterGraph.tenants.keys()]);
  for (const tenantTarget of [...allTenantScopes].sort(compareLex)) {
    const prevTenant = beforeGraph.tenants.get(tenantTarget);
    const nextTenant = afterGraph.tenants.get(tenantTarget);
    if (prevTenant && nextTenant) {
      if (!valuesEqual(prevTenant.connectProfileSlug, nextTenant.connectProfileSlug)) {
        riskFlags.push({
          kind: 'connector_changed',
          severity: 'high',
          target: tenantTarget,
          message: 'Tenant Connect profile changed',
          before: prevTenant.connectProfileSlug ?? null,
          after: nextTenant.connectProfileSlug ?? null,
        });
      }
    } else if (!prevTenant && nextTenant && tenantTarget !== 'tenant') {
      const nextConnector = nonEmptyString(nextTenant.connectProfileSlug);
      if (nextConnector !== null && rootAfterConnector !== null && nextConnector !== rootAfterConnector) {
        riskFlags.push({
          kind: 'connector_changed',
          severity: 'high',
          target: tenantTarget,
          message: 'Embedded subflow Connect profile differs from parent flow',
          before: rootAfterConnector,
          after: nextConnector,
        });
      }
    }
  }

  // Compare all nodes across top-level, for_each bodies, and embedded subflows
  const allNodeIds = new Set<string>([...beforeGraph.nodes.keys(), ...afterGraph.nodes.keys()]);
  for (const id of [...allNodeIds].sort(compareLex)) {
    const beforeNode = beforeGraph.nodes.get(id);
    const afterNode = afterGraph.nodes.get(id);

    if (!beforeNode && afterNode) {
      if (isExternalWriteNode(afterNode)) {
        riskFlags.push({
          kind: 'new_external_write',
          severity: 'high',
          target: id,
          message: `Added external write node ${describeExternalWriteNode(afterNode)}`,
          after: summarizeNode(afterNode),
        });
      }
      if (afterNode.type === 'code') {
        riskFlags.push({
          kind: 'code_node_modified',
          severity: 'high',
          target: id,
          message: 'Added code execution node',
          after: afterNode.code ?? afterNode.wasmBase64 ?? afterNode.transformSpec ?? null,
        });
      }
      if (afterNode.type === 'subflow') {
        const ref = extractSubflowRef(afterNode);
        if (!ref.hasEmbeddedDefinition) {
          const refLabel = [ref.slug, ref.versionId].filter(Boolean).join('@') || 'unspecified';
          riskFlags.push({
            kind: 'subflow_changed',
            severity: 'high',
            target: id,
            message: `Added external subflow reference (${refLabel})`,
            after: { flowSlug: ref.slug, flowVersionId: ref.versionId },
          });
        }
      }
      continue;
    }

    if (beforeNode && !afterNode) {
      if (beforeNode.type === 'approval') {
        riskFlags.push({
          kind: 'removed_approval_gate',
          severity: 'high',
          target: id,
          message: 'Removed approval gate node',
          before: summarizeNode(beforeNode),
        });
      }
      continue;
    }

    if (!beforeNode || !afterNode) continue;

    const beforeWrite = isExternalWriteNode(beforeNode);
    const afterWrite = isExternalWriteNode(afterNode);
    const beforeMode = beforeGraph.effectiveRunModes.get(id) ?? normalizeRunMode(beforeNode);
    const afterMode = afterGraph.effectiveRunModes.get(id) ?? normalizeRunMode(afterNode);
    const beforeSkipped = isSkippedRunMode(beforeMode);
    const afterSkipped = isSkippedRunMode(afterMode);
    const beforeReachable = beforeGraph.reachableNodeIds.has(id);
    const afterReachable = afterGraph.reachableNodeIds.has(id);
    const beforeActive = !beforeSkipped && beforeReachable;
    const afterActive = !afterSkipped && afterReachable;

    if (!beforeWrite && afterWrite) {
      riskFlags.push({
        kind: 'new_external_write',
        severity: 'high',
        target: id,
        message: `Node changed from read-only to external write (${typeof afterNode.type === 'string' ? afterNode.type : 'unknown'})`,
        before: summarizeNode(beforeNode),
        after: summarizeNode(afterNode),
      });
    } else if (beforeWrite && afterWrite) {
      if (!beforeActive && afterActive) {
        const activatedByRunMode = beforeSkipped && !afterSkipped;
        riskFlags.push({
          kind: 'external_write_activated',
          severity: 'high',
          target: id,
          message: activatedByRunMode
            ? `Activated previously ${beforeMode} external write (${describeExternalWriteNode(afterNode)}) from ${beforeMode} to ${afterMode}`
            : `Activated previously unreachable external write (${describeExternalWriteNode(afterNode)}) via newly reachable execution path`,
          before: activatedByRunMode
            ? { ...summarizeNode(beforeNode), runMode: beforeMode }
            : { ...summarizeNode(beforeNode), runMode: beforeMode, reachable: false },
          after: activatedByRunMode
            ? { ...summarizeNode(afterNode), runMode: afterMode }
            : { ...summarizeNode(afterNode), runMode: afterMode, reachable: true },
        });
      } else if (!beforeSkipped && !afterSkipped && (beforeReachable || afterReachable)) {
        const writeModMsg = describeWriteModification(beforeNode, afterNode);
        if (writeModMsg !== null) {
          riskFlags.push({
            kind: 'external_write_modified',
            severity: 'high',
            target: id,
            message: writeModMsg,
            before: summarizeNode(beforeNode),
            after: summarizeNode(afterNode),
          });
        }
      }
    }

    collectRemovedApprovalGateFlags(id, beforeNode, afterNode, beforeMode, afterMode, riskFlags);

    if (
      beforeNode.type === 'approval' &&
      afterNode.type === 'approval' &&
      !beforeSkipped &&
      !afterSkipped &&
      (beforeReachable || afterReachable)
    ) {
      const approvalDiff = findChangedApprovalBindingFields(beforeNode, afterNode);
      if (approvalDiff.fields.length > 0) {
        riskFlags.push({
          kind: 'approval_gate_modified',
          severity: 'high',
          target: id,
          message: `Approval gate governance binding modified (${approvalDiff.fields.join(', ')})`,
          before: approvalDiff.before,
          after: approvalDiff.after,
        });
      }
    }

    compareSchemaPinMaps(
      extractNodeSchemaPins(id, beforeNode),
      extractNodeSchemaPins(id, afterNode),
      riskFlags,
    );

    const beforeOnError = extractEffectiveOnErrorStrategy(beforeNode);
    const afterOnError = extractEffectiveOnErrorStrategy(afterNode);
    const beforeRank = ON_ERROR_STRICTNESS[beforeOnError.effective];
    const afterRank = ON_ERROR_STRICTNESS[afterOnError.effective];
    if (afterRank < beforeRank) {
      riskFlags.push({
        kind: 'error_handling_weakened',
        severity: 'medium',
        target: id,
        message: `Error handling weakened from ${beforeOnError.effective} to ${afterOnError.effective}`,
        before: beforeNode.onError ?? null,
        after: afterNode.onError ?? null,
      });
    } else if (beforeOnError.effective === 'route' && afterOnError.effective === 'route') {
      const beforeRouteTargets = beforeGraph.errorRouteTargets.get(id);
      const afterRouteTargets = afterGraph.errorRouteTargets.get(id);
      const droppedRouteEdge =
        (beforeRouteTargets?.size ?? 0) > 0 && (afterRouteTargets?.size ?? 0) === 0;
      const beforeTargetProp = extractOnErrorTarget(beforeNode);
      const afterTargetProp = extractOnErrorTarget(afterNode);
      const droppedTargetProp = beforeTargetProp !== undefined && afterTargetProp === undefined;
      if (droppedRouteEdge || droppedTargetProp) {
        riskFlags.push({
          kind: 'error_handling_weakened',
          severity: 'medium',
          target: id,
          message: 'Error route target removed while onError strategy remains route',
          before: droppedRouteEdge ? [...(beforeRouteTargets ?? [])].sort(compareLex) : beforeTargetProp,
          after: droppedRouteEdge ? [] : null,
        });
      }
    }

    const beforeRetry = extractRetryAttempts(beforeNode);
    const afterRetry = extractRetryAttempts(afterNode);
    if (beforeRetry.hasRetry && !afterRetry.hasRetry) {
      riskFlags.push({
        kind: 'error_handling_weakened',
        severity: 'medium',
        target: id,
        message: 'Removed retry policy from node',
        before: beforeNode.retry ?? null,
        after: null,
      });
    } else if (
      beforeRetry.maxAttempts !== null &&
      beforeRetry.maxAttempts > 1 &&
      afterRetry.maxAttempts !== null &&
      afterRetry.maxAttempts <= 1
    ) {
      riskFlags.push({
        kind: 'error_handling_weakened',
        severity: 'medium',
        target: id,
        message: `Disabled node retries (maxAttempts ${beforeRetry.maxAttempts} -> ${afterRetry.maxAttempts})`,
        before: beforeNode.retry ?? null,
        after: afterNode.retry ?? null,
      });
    }

    if (afterNode.type === 'code') {
      const codeChanged =
        beforeNode.type !== 'code' ||
        CODE_BODY_FIELDS.some(field => !valuesEqual(beforeNode[field], afterNode[field]));
      if (codeChanged) {
        riskFlags.push({
          kind: 'code_node_modified',
          severity: 'high',
          target: id,
          message: beforeNode.type !== 'code'
            ? 'Node converted to code execution node'
            : 'Code node body or configuration modified',
          ...(beforeNode.code !== undefined ? { before: beforeNode.code } : {}),
          ...(afterNode.code !== undefined ? { after: afterNode.code } : {}),
        });
      }
    }

    if (beforeNode.type === 'subflow' || afterNode.type === 'subflow') {
      if (beforeNode.type !== afterNode.type) {
        riskFlags.push({
          kind: 'subflow_changed',
          severity: 'high',
          target: id,
          message: `Node type changed between ${String(beforeNode.type ?? 'unknown')} and ${String(afterNode.type ?? 'unknown')}`,
          before: summarizeNode(beforeNode),
          after: summarizeNode(afterNode),
        });
      } else {
        const beforeRef = extractSubflowRef(beforeNode);
        const afterRef = extractSubflowRef(afterNode);
        const refChanged = beforeRef.slug !== afterRef.slug || beforeRef.versionId !== afterRef.versionId;
        const modeChanged = beforeRef.hasEmbeddedDefinition !== afterRef.hasEmbeddedDefinition;
        if (refChanged || modeChanged) {
          const message = modeChanged
            ? (afterRef.hasEmbeddedDefinition
              ? 'External subflow reference replaced with embedded definition'
              : 'Embedded subflow definition replaced with external subflow reference')
            : 'Subflow reference or pinned version changed';
          riskFlags.push({
            kind: 'subflow_changed',
            severity: 'high',
            target: id,
            message,
            before: {
              flowSlug: beforeRef.slug,
              flowVersionId: beforeRef.versionId,
              embedded: beforeRef.hasEmbeddedDefinition,
            },
            after: {
              flowSlug: afterRef.slug,
              flowVersionId: afterRef.versionId,
              embedded: afterRef.hasEmbeddedDefinition,
            },
          });
        }
      }
    }
  }

  riskFlags.sort(
    (a, b) =>
      compareLex(a.target, b.target) ||
      compareLex(a.kind, b.kind) ||
      compareLex(a.message, b.message),
  );

  const hasChanges =
    metadataChanges.length > 0 ||
    triggerChanges.length > 0 ||
    addedNodes.length > 0 ||
    removedNodes.length > 0 ||
    modifiedNodes.length > 0 ||
    addedEdges.length > 0 ||
    removedEdges.length > 0;

  return {
    includeLayout,
    metadata: {
      changes: metadataChanges,
      triggerChanges,
      layoutChanged,
    },
    nodes: {
      added: addedNodes,
      removed: removedNodes,
      modified: modifiedNodes,
    },
    edges: {
      added: addedEdges,
      removed: removedEdges,
    },
    riskFlags,
    summary: {
      hasChanges,
      hasRiskFlags: riskFlags.length > 0,
      addedNodes: addedNodes.length,
      removedNodes: removedNodes.length,
      modifiedNodes: modifiedNodes.length,
      addedEdges: addedEdges.length,
      removedEdges: removedEdges.length,
      metadataChanges: metadataChanges.length,
      triggerChanges: triggerChanges.length,
      riskCount: riskFlags.length,
    },
  };
}

function diffConfigEnvelopes(
  beforeDoc: Record<string, unknown>,
  afterDoc: Record<string, unknown>,
  includeLayout: boolean,
): FlowSemanticDiff {
  const beforeEnv = extractConfigEnvelope(beforeDoc);
  const afterEnv = extractConfigEnvelope(afterDoc);

  let layoutChanged = false;
  const metadataChanges: FlowFieldChange[] = [];
  const triggerChanges: FlowFieldChange[] = [];
  const addedNodes: FlowNodeSummary[] = [];
  const removedNodes: FlowNodeSummary[] = [];
  const modifiedNodes: FlowModifiedNode[] = [];
  const addedEdges: FlowEdgeKey[] = [];
  const removedEdges: FlowEdgeKey[] = [];
  const riskFlags: FlowRiskFlag[] = [];

  if (!isEmptyFlowSentinel(beforeDoc) && !isEmptyFlowSentinel(afterDoc)) {
    const topKeys = new Set<string>([
      ...Object.keys(beforeEnv.topMetadata),
      ...Object.keys(afterEnv.topMetadata),
    ]);
    for (const key of [...topKeys].sort(compareLex)) {
      if (LAYOUT_FIELD_KEYS.has(key)) {
        if (!valuesEqual(beforeEnv.topMetadata[key], afterEnv.topMetadata[key])) layoutChanged = true;
        if (!includeLayout) continue;
      }
      if (!valuesEqual(beforeEnv.topMetadata[key], afterEnv.topMetadata[key])) {
        metadataChanges.push(makeFieldChange(key, beforeEnv.topMetadata[key], afterEnv.topMetadata[key]));
      }
    }
  }

  const allFlowSlugs = new Set<string>([...beforeEnv.flows.keys(), ...afterEnv.flows.keys()]);
  for (const slug of [...allFlowSlugs].sort(compareLex)) {
    const flowScope = `flow:${slug}`;
    const beforeEntry = beforeEnv.flows.get(slug);
    const afterEntry = afterEnv.flows.get(slug);

    const flowDiff = diffSingleFlowDefinitions(
      beforeEntry ? beforeEntry.definition : EMPTY_FLOW_DEF,
      afterEntry ? afterEntry.definition : EMPTY_FLOW_DEF,
      includeLayout,
    );

    if (flowDiff.metadata.layoutChanged) layoutChanged = true;

    for (const change of flowDiff.metadata.changes) {
      metadataChanges.push({ ...change, field: `${flowScope}.${change.field}` });
    }
    for (const change of flowDiff.metadata.triggerChanges) {
      triggerChanges.push({ ...change, field: `${flowScope}.${change.field}` });
    }
    for (const node of flowDiff.nodes.added) {
      addedNodes.push({ ...node, id: qualifyScope(flowScope, node.id) });
    }
    for (const node of flowDiff.nodes.removed) {
      removedNodes.push({ ...node, id: qualifyScope(flowScope, node.id) });
    }
    for (const mod of flowDiff.nodes.modified) {
      modifiedNodes.push({ ...mod, id: qualifyScope(flowScope, mod.id) });
    }
    for (const edge of flowDiff.edges.added) {
      addedEdges.push({
        from: qualifyScope(flowScope, edge.from),
        to: qualifyScope(flowScope, edge.to),
        port: edge.port,
        label: `[${flowScope}] ${edge.label}`,
      });
    }
    for (const edge of flowDiff.edges.removed) {
      removedEdges.push({
        from: qualifyScope(flowScope, edge.from),
        to: qualifyScope(flowScope, edge.to),
        port: edge.port,
        label: `[${flowScope}] ${edge.label}`,
      });
    }

    const flaggedWriteActivationTargets = new Set<string>();
    for (const flag of flowDiff.riskFlags) {
      const target = qualifyScope(flowScope, flag.target);
      if (flag.kind === 'external_write_activated' || flag.kind === 'new_external_write') {
        flaggedWriteActivationTargets.add(target);
      }
      riskFlags.push({ ...flag, target });
    }

    if (beforeEntry && afterEntry) {
      const metaKeys = new Set<string>([
        ...Object.keys(beforeEntry.entryMeta),
        ...Object.keys(afterEntry.entryMeta),
      ]);
      for (const key of [...metaKeys].sort(compareLex)) {
        if (LAYOUT_FIELD_KEYS.has(key)) {
          if (!valuesEqual(beforeEntry.entryMeta[key], afterEntry.entryMeta[key])) layoutChanged = true;
          if (!includeLayout) continue;
        }
        if (!valuesEqual(beforeEntry.entryMeta[key], afterEntry.entryMeta[key])) {
          const fieldChange = makeFieldChange(`${flowScope}.${key}`, beforeEntry.entryMeta[key], afterEntry.entryMeta[key]);
          metadataChanges.push(fieldChange);
          if (key === 'trigger' || key === 'schedule' || key === 'cron' || key === 'timezone') {
            triggerChanges.push(fieldChange);
            riskFlags.push({
              kind: 'trigger_changed',
              severity: 'high',
              target: qualifyScope(flowScope, key),
              message: `Flow "${slug}" ${key} configuration changed`,
              before: beforeEntry.entryMeta[key] ?? null,
              after: afterEntry.entryMeta[key] ?? null,
            });
          }
        }
      }

      const beforeState = extractFlowActivationState(beforeEntry.entryMeta, beforeEntry.definition);
      const afterState = extractFlowActivationState(afterEntry.entryMeta, afterEntry.definition);
      if (beforeState.inactive && !afterState.inactive) {
        const afterGraph = collectFlowGraph(afterEntry.definition);
        let activatedWriteCount = 0;
        for (const nodeId of [...afterGraph.nodes.keys()].sort(compareLex)) {
          const node = afterGraph.nodes.get(nodeId);
          if (!node || !isExternalWriteNode(node)) continue;
          const mode = afterGraph.effectiveRunModes.get(nodeId) ?? normalizeRunMode(node);
          if (isSkippedRunMode(mode) || !afterGraph.reachableNodeIds.has(nodeId)) continue;
          const target = qualifyScope(flowScope, nodeId);
          activatedWriteCount += 1;
          if (flaggedWriteActivationTargets.has(target)) continue;
          flaggedWriteActivationTargets.add(target);
          riskFlags.push({
            kind: 'external_write_activated',
            severity: 'high',
            target,
            message: `Activated external write (${describeExternalWriteNode(node)}) by activating flow "${slug}" (${beforeState.label} -> ${afterState.label})`,
            before: { ...summarizeNode(node), flowState: beforeState.label },
            after: { ...summarizeNode(node), flowState: afterState.label },
          });
        }
        if (activatedWriteCount === 0) {
          riskFlags.push({
            kind: 'trigger_changed',
            severity: 'high',
            target: qualifyScope(flowScope, 'lifecycle'),
            message: `Activated flow "${slug}" (${beforeState.label} -> ${afterState.label})`,
            before: beforeState.label,
            after: afterState.label,
          });
        }
      }
    }
  }

  const allScheduleSlugs = new Set<string>([...beforeEnv.schedules.keys(), ...afterEnv.schedules.keys()]);
  for (const schedSlug of [...allScheduleSlugs].sort(compareLex)) {
    const schedTarget = `schedule:${schedSlug}`;
    const beforeSched = beforeEnv.schedules.get(schedSlug);
    const afterSched = afterEnv.schedules.get(schedSlug);
    if (!beforeSched && afterSched) {
      const change = makeFieldChange(schedTarget, undefined, afterSched);
      metadataChanges.push(change);
      triggerChanges.push(change);
      if (afterSched.enabled !== false) {
        const flowSlug = nonEmptyString(afterSched.flowSlug) ?? 'unknown';
        const cron = nonEmptyString(afterSched.cron) ?? '';
        const tz = nonEmptyString(afterSched.timezone) ?? '';
        const detail = [cron, tz].filter(Boolean).join(' ');
        riskFlags.push({
          kind: 'trigger_changed',
          severity: 'high',
          target: schedTarget,
          message: `Added active schedule for flow "${flowSlug}"${detail ? ` (${detail})` : ''}`,
          after: afterSched,
        });
      }
    } else if (beforeSched && !afterSched) {
      const change = makeFieldChange(schedTarget, beforeSched, undefined);
      metadataChanges.push(change);
      triggerChanges.push(change);
      const flowSlug = nonEmptyString(beforeSched.flowSlug) ?? 'unknown';
      riskFlags.push({
        kind: 'trigger_changed',
        severity: 'high',
        target: schedTarget,
        message: `Removed schedule for flow "${flowSlug}"`,
        before: beforeSched,
      });
    } else if (beforeSched && afterSched) {
      const normBeforeSched: Record<string, unknown> = { ...beforeSched, enabled: beforeSched.enabled !== false };
      const normAfterSched: Record<string, unknown> = { ...afterSched, enabled: afterSched.enabled !== false };
      if (!valuesEqual(normBeforeSched, normAfterSched)) {
        const changedFields: string[] = [];
        const schedKeys = new Set<string>([...Object.keys(normBeforeSched), ...Object.keys(normAfterSched)]);
        for (const key of [...schedKeys].sort(compareLex)) {
          if (!valuesEqual(normBeforeSched[key], normAfterSched[key])) {
            changedFields.push(key);
          }
        }
        const change = makeFieldChange(schedTarget, beforeSched, afterSched);
        metadataChanges.push(change);
        triggerChanges.push(change);
        const flowSlug = nonEmptyString(afterSched.flowSlug) ?? nonEmptyString(beforeSched.flowSlug) ?? 'unknown';
        const activatedSchedule = normBeforeSched.enabled === false && normAfterSched.enabled === true;
        riskFlags.push({
          kind: 'trigger_changed',
          severity: 'high',
          target: schedTarget,
          message: activatedSchedule
            ? `Activated schedule for flow "${flowSlug}" (${changedFields.join(', ')})`
            : `Schedule for flow "${flowSlug}" changed (${changedFields.join(', ')})`,
          before: beforeSched,
          after: afterSched,
        });
      }
    }
  }

  addedNodes.sort((a, b) => compareLex(a.id, b.id));
  removedNodes.sort((a, b) => compareLex(a.id, b.id));
  modifiedNodes.sort((a, b) => compareLex(a.id, b.id));
  addedEdges.sort((a, b) => compareLex(a.label, b.label));
  removedEdges.sort((a, b) => compareLex(a.label, b.label));
  riskFlags.sort(
    (a, b) =>
      compareLex(a.target, b.target) ||
      compareLex(a.kind, b.kind) ||
      compareLex(a.message, b.message),
  );

  const hasChanges =
    metadataChanges.length > 0 ||
    triggerChanges.length > 0 ||
    addedNodes.length > 0 ||
    removedNodes.length > 0 ||
    modifiedNodes.length > 0 ||
    addedEdges.length > 0 ||
    removedEdges.length > 0;

  return {
    includeLayout,
    metadata: {
      changes: metadataChanges,
      triggerChanges,
      layoutChanged,
    },
    nodes: {
      added: addedNodes,
      removed: removedNodes,
      modified: modifiedNodes,
    },
    edges: {
      added: addedEdges,
      removed: removedEdges,
    },
    riskFlags,
    summary: {
      hasChanges,
      hasRiskFlags: riskFlags.length > 0,
      addedNodes: addedNodes.length,
      removedNodes: removedNodes.length,
      modifiedNodes: modifiedNodes.length,
      addedEdges: addedEdges.length,
      removedEdges: removedEdges.length,
      metadataChanges: metadataChanges.length,
      triggerChanges: triggerChanges.length,
      riskCount: riskFlags.length,
    },
  };
}

export function diffFlowDefinitions(
  before: unknown,
  after: unknown,
  options: FlowDiffOptions = {},
): FlowSemanticDiff {
  const includeLayout = options.includeLayout === true;
  const beforeDoc = normalizeRootFlow(before, 'before');
  const afterDoc = normalizeRootFlow(after, 'after');
  if (isFlowsConfigEnvelope(beforeDoc) || isFlowsConfigEnvelope(afterDoc)) {
    return diffConfigEnvelopes(beforeDoc, afterDoc, includeLayout);
  }
  return diffSingleFlowDefinitions(beforeDoc, afterDoc, includeLayout);
}

export function diffFlowDocuments(
  before: unknown,
  after: unknown,
  options: FlowDiffOptions = {},
): FlowSemanticDiff {
  return diffFlowDefinitions(before, after, options);
}
