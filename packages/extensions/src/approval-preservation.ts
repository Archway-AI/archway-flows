import { canonicalizeJson } from '@archwayai/flows-config';
import type { CopilotCatalog } from './copilot.js';
import { isObject } from './json-schema.js';

type FlowNode = Record<string, unknown> & { readonly id: string; readonly type: string };

export interface CandidateNode {
  readonly node: Record<string, unknown>;
  readonly path: string;
}

interface BaselineWrite {
  readonly id: string;
  readonly action: string;
  readonly args: string;
  readonly governed: boolean;
}

interface NodeScope {
  readonly nodes: readonly FlowNode[];
  readonly edges: readonly { readonly from: string; readonly to: string; readonly port: string }[];
}

const DECLINED_PORTS: ReadonlySet<unknown> = new Set(['rejected', 'expired']);
const READ_ONLY_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

function isFlowNode(value: unknown): value is FlowNode {
  return isObject(value) && typeof value.id === 'string' && typeof value.type === 'string';
}

function scopeOf(rawNodes: readonly unknown[], rawEdges: unknown): NodeScope {
  const nodes = rawNodes.filter(isFlowNode);
  const edges = Array.isArray(rawEdges)
    ? rawEdges.filter(isObject).map(edge => ({ from: String(edge.from), to: String(edge.to), port: String(edge.port) }))
    : nodes.slice(1).map((node, index) => ({ from: nodes[index]!.id, to: node.id, port: 'out' }));
  return { nodes, edges };
}

function childScopes(value: unknown): NodeScope[] {
  if (Array.isArray(value)) return value.some(isFlowNode) ? [scopeOf(value, undefined)] : value.flatMap(childScopes);
  if (!isObject(value)) return [];
  return Array.isArray(value.nodes) ? [scopeOf(value.nodes, value.edges)] : Object.values(value).flatMap(childScopes);
}

function approvedNodeIds(scope: NodeScope): Set<string> {
  const targets = new Map<string, string[]>();
  for (const edge of scope.edges) {
    const known = targets.get(edge.from);
    if (known) known.push(edge.to);
    else targets.set(edge.from, [edge.to]);
  }
  const approvals = new Set(scope.nodes.filter(node => node.type === 'approval').map(node => node.id));
  const pending = scope.edges.filter(edge => approvals.has(edge.from) && !DECLINED_PORTS.has(edge.port)).map(edge => edge.to);
  const reached = new Set<string>();
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (reached.has(id)) continue;
    reached.add(id);
    pending.push(...(targets.get(id) ?? []));
  }
  return reached;
}

function isBaselineWrite(node: FlowNode, catalog: CopilotCatalog): boolean {
  if (node.type === 'approval') return false;
  if (node.warrantRef !== undefined || node.sideEffects === 'idempotent' || node.sideEffects === 'non_idempotent') return true;
  if (node.type === 'connect_tool') return catalog.tools.get(String(node.tool))?.sideEffects !== 'none';
  if (node.type === 'http_request') return !READ_ONLY_METHODS.has(String(node.method ?? 'GET').toUpperCase());
  return node.type === 'subflow' && !isObject(node.definition);
}

function actionOf(node: Record<string, unknown>): string {
  return typeof node.tool === 'string' ? `tool:${node.tool}` : `type:${String(node.type)}`;
}

function collectBaselineWrites(scope: NodeScope, catalog: CopilotCatalog, inherited: boolean): BaselineWrite[] {
  const approved = approvedNodeIds(scope);
  return scope.nodes.flatMap(node => {
    const governed = inherited || approved.has(node.id) || node.warrantRef !== undefined;
    const nested = Object.values(node).flatMap(childScopes).flatMap(child => collectBaselineWrites(child, catalog, governed));
    if (!isBaselineWrite(node, catalog)) return nested;
    return [{ id: node.id, action: actionOf(node), args: canonicalizeJson(node.args ?? {}), governed }, ...nested];
  });
}

export function findUngatedGovernedWrites(
  currentFlow: Record<string, unknown>,
  catalog: CopilotCatalog,
  candidateNodes: readonly CandidateNode[],
  gatedNodes: ReadonlySet<Record<string, unknown>>,
): CandidateNode[] {
  const baseline = childScopes(currentFlow).flatMap(scope => collectBaselineWrites(scope, catalog, false));
  const governed = baseline.filter(write => write.governed);
  if (governed.length === 0) return [];
  const governedIds = new Set(governed.map(write => write.id));
  const governedActions = new Set(governed.map(write => write.action));
  const gated = candidateNodes.filter(({ node }) => gatedNodes.has(node));
  const hasMissingWrite = governed.some(
    write => !gated.some(({ node }) => node.id === write.id || actionOf(node) === write.action),
  );
  return candidateNodes.filter(({ node }) => {
    if (gatedNodes.has(node) || node.type !== 'connect_tool') return false;
    if (catalog.tools.get(String(node.tool))?.sideEffects === 'none') return false;
    const action = actionOf(node);
    const wasUngoverned = baseline.some(
      write =>
        !write.governed &&
        write.id === node.id &&
        write.action === action &&
        (!governedActions.has(action) || write.args === canonicalizeJson(node.args ?? {})),
    );
    return !wasUngoverned && (hasMissingWrite || governedIds.has(String(node.id)) || governedActions.has(action));
  });
}
