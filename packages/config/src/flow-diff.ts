import { canonicalizeJson } from './canonical-json.js';

export type FlowRiskFlagKind =
  | 'new_external_write'
  | 'removed_approval_gate'
  | 'tool_schema_pin_changed'
  | 'error_handling_weakened'
  | 'trigger_changed'
  | 'code_node_modified';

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

const LAYOUT_FIELD_KEYS = new Set(['ui', 'position']);
const READ_ONLY_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const CODE_BODY_FIELDS = ['code', 'language', 'wasmBase64', 'transformSpec'] as const;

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

function stripNodeLayoutFromRecord(node: unknown): unknown {
  if (!isPlainRecord(node)) return node;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(node)) {
    if (LAYOUT_FIELD_KEYS.has(key)) continue;
    out[key] = node[key];
  }
  return out;
}

function stripForEachBodyLayout(body: unknown): unknown {
  if (Array.isArray(body)) {
    return body.map(stripNodeLayoutFromRecord);
  }
  if (isPlainRecord(body) && Array.isArray(body.nodes)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(body)) {
      if (LAYOUT_FIELD_KEYS.has(key)) continue;
      out[key] = key === 'nodes' ? (body.nodes as unknown[]).map(stripNodeLayoutFromRecord) : body[key];
    }
    return out;
  }
  return body;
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

function collectAllNodes(
  rawNodes: unknown,
  out: Map<string, Record<string, unknown>>,
  depth = 0,
): void {
  if (depth > 16 || !Array.isArray(rawNodes)) return;
  for (const entry of rawNodes) {
    if (!isPlainRecord(entry) || typeof entry.id !== 'string' || entry.id.length === 0) continue;
    if (!out.has(entry.id)) out.set(entry.id, entry);
    if (entry.type === 'for_each') {
      if (Array.isArray(entry.body)) {
        collectAllNodes(entry.body, out, depth + 1);
      } else if (isPlainRecord(entry.body) && Array.isArray(entry.body.nodes)) {
        collectAllNodes(entry.body.nodes, out, depth + 1);
      }
    }
  }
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
  return false;
}

function hasApprovalGate(node: Record<string, unknown>): boolean {
  if (node.type === 'approval') return true;
  if (node.runMode === 'manual') return true;
  if (node.warrantRef !== undefined && node.warrantRef !== null) return true;
  const approval = node.approval;
  if (approval === true) return true;
  if (typeof approval === 'string' && approval.trim().length > 0 && approval !== 'none' && approval !== 'false') {
    return true;
  }
  if (isPlainRecord(approval)) {
    if (approval.required === false || approval.enabled === false) return false;
    return Object.keys(approval).length > 0;
  }
  return false;
}

function extractOnErrorStrategy(node: Record<string, unknown>): string {
  const onError = node.onError;
  if (onError === undefined || onError === null) return 'unset';
  if (typeof onError === 'string') return onError.trim().toLowerCase() || 'unset';
  if (isPlainRecord(onError) && typeof onError.strategy === 'string') {
    return onError.strategy.trim().toLowerCase() || 'unset';
  }
  return 'custom';
}

function extractSchemaPin(node: Record<string, unknown>): { field: 'schemaHash' | 'governedSchemaHash'; value: unknown } | null {
  if (Object.hasOwn(node, 'schemaHash')) return { field: 'schemaHash', value: node.schemaHash };
  if (Object.hasOwn(node, 'governedSchemaHash')) return { field: 'governedSchemaHash', value: node.governedSchemaHash };
  return null;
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

export function diffFlowDefinitions(
  before: unknown,
  after: unknown,
  options: FlowDiffOptions = {},
): FlowSemanticDiff {
  const includeLayout = options.includeLayout === true;
  const beforeFlow = normalizeRootFlow(before, 'before');
  const afterFlow = normalizeRootFlow(after, 'after');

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
  const semanticTriggerChanges = triggerChanges.filter(c => !LAYOUT_FIELD_KEYS.has(c.field));
  if (semanticTriggerChanges.length > 0) {
    const fields = semanticTriggerChanges.map(c => c.field).join(', ');
    riskFlags.push({
      kind: 'trigger_changed',
      severity: 'high',
      target: 'trigger',
      message: `Trigger configuration changed (${fields})`,
      before: Object.fromEntries(semanticTriggerChanges.map(c => [c.field, c.before])),
      after: Object.fromEntries(semanticTriggerChanges.map(c => [c.field, c.after])),
    });
  }

  const allBeforeNodes = new Map<string, Record<string, unknown>>();
  const allAfterNodes = new Map<string, Record<string, unknown>>();
  collectAllNodes(beforeFlow.nodes, allBeforeNodes);
  collectAllNodes(afterFlow.nodes, allAfterNodes);
  const allNodeIds = new Set<string>([...allBeforeNodes.keys(), ...allAfterNodes.keys()]);

  for (const id of [...allNodeIds].sort(compareLex)) {
    const beforeNode = allBeforeNodes.get(id);
    const afterNode = allAfterNodes.get(id);

    if (!beforeNode && afterNode) {
      if (isExternalWriteNode(afterNode)) {
        const descriptor = typeof afterNode.tool === 'string'
          ? `${afterNode.type} (${afterNode.tool})`
          : `${afterNode.type}${typeof afterNode.method === 'string' ? ` ${afterNode.method.toUpperCase()}` : ''}`;
        riskFlags.push({
          kind: 'new_external_write',
          severity: 'high',
          target: id,
          message: `Added external write node ${descriptor}`,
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

    if (!isExternalWriteNode(beforeNode) && isExternalWriteNode(afterNode)) {
      riskFlags.push({
        kind: 'new_external_write',
        severity: 'high',
        target: id,
        message: `Node changed from read-only to external write (${typeof afterNode.type === 'string' ? afterNode.type : 'unknown'})`,
        before: summarizeNode(beforeNode),
        after: summarizeNode(afterNode),
      });
    }

    if (hasApprovalGate(beforeNode) && !hasApprovalGate(afterNode)) {
      riskFlags.push({
        kind: 'removed_approval_gate',
        severity: 'high',
        target: id,
        message: 'Removed approval requirement from node',
        before: beforeNode.type === 'approval' ? 'approval' : (beforeNode.approval ?? beforeNode.warrantRef ?? beforeNode.runMode),
        after: afterNode.type === 'approval' ? 'approval' : (afterNode.approval ?? afterNode.warrantRef ?? afterNode.runMode ?? null),
      });
    }

    const beforePin = extractSchemaPin(beforeNode);
    const afterPin = extractSchemaPin(afterNode);
    if (
      (beforePin !== null || afterPin !== null) &&
      (beforePin?.field !== afterPin?.field || !valuesEqual(beforePin?.value, afterPin?.value))
    ) {
      riskFlags.push({
        kind: 'tool_schema_pin_changed',
        severity: 'high',
        target: id,
        message: `Tool schema pin (${afterPin?.field ?? beforePin?.field}) changed`,
        ...(beforePin ? { before: beforePin.value } : {}),
        ...(afterPin ? { after: afterPin.value } : {}),
      });
    }

    const beforeOnError = extractOnErrorStrategy(beforeNode);
    const afterOnError = extractOnErrorStrategy(afterNode);
    const weakened =
      ((beforeOnError === 'route' || beforeOnError === 'fail') &&
        (afterOnError === 'continue' || afterOnError === 'unset')) ||
      (beforeOnError === 'unset' && afterOnError === 'continue');
    if (weakened) {
      riskFlags.push({
        kind: 'error_handling_weakened',
        severity: 'medium',
        target: id,
        message: `Error handling weakened from ${beforeOnError} to ${afterOnError}`,
        before: beforeNode.onError ?? null,
        after: afterNode.onError ?? null,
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
          message: beforeNode.type !== 'code' ? 'Node converted to code execution node' : 'Code node body or configuration modified',
          ...(beforeNode.code !== undefined ? { before: beforeNode.code } : {}),
          ...(afterNode.code !== undefined ? { after: afterNode.code } : {}),
        });
      }
    }
  }

  riskFlags.sort((a, b) => compareLex(a.target, b.target) || compareLex(a.kind, b.kind));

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
