import { parseKernelExpr } from '@archwayai/flows-config';

export interface SimulationVerificationSummary {
  readonly liveProviderVerified: false;
  readonly simulatedDecisionPathVerified: boolean;
}

export type CanonicalSimulationExecutionKind =
  | 'executed'
  | 'simulated'
  | 'pinned'
  | 'suppressed'
  | 'skipped';

export interface SimulationVerificationStepInput {
  readonly nodeId?: string;
  readonly type?: string;
  readonly status?: string;
  readonly inconclusive?: boolean;
  readonly inconclusiveReasons?: readonly string[];
  readonly missingFixtures?: readonly string[];
  readonly output?: unknown;
  readonly executionKind?: string;
  readonly execution_kind?: string;
}

export interface SimulationVerificationProvenanceInput {
  readonly inconclusive?: readonly string[] | boolean;
  readonly inconclusiveReasons?: readonly string[];
  readonly missingFixtures?: readonly string[];
  readonly executed_external_writes?: number;
  readonly executedExternalWrites?: number;
  readonly externalCallsExecuted?: number;
  readonly steps?: readonly SimulationVerificationStepInput[];
}

export interface ComputeSimulationVerificationInput {
  readonly ok?: unknown;
  readonly finalStatus?: unknown;
  readonly error?: unknown;
  readonly steps?: readonly unknown[];
  readonly trace?: readonly unknown[];
  readonly provenance?: unknown;
  readonly provenance_summary?: unknown;
  readonly provenanceSummary?: unknown;
  readonly inconclusive?: unknown;
  readonly inconclusiveReasons?: unknown;
  readonly missingFixtures?: unknown;
  readonly pinWarnings?: unknown;
  readonly executedExternalWrites?: unknown;
  readonly executed_external_writes?: unknown;
  readonly simulatedDecisionPathVerified?: unknown;
}

export interface SimulationStepRef {
  readonly stepId: string;
  readonly subpath: readonly string[];
}

export interface SimulationGraphIndex {
  readonly nodesById: Map<string, Record<string, unknown>>;
  readonly incomingByNodeId: Map<string, Set<string>>;
  readonly parentLoopByNodeId: Map<string, string>;
}

export interface SimulationInconclusiveProvenanceAnalysis {
  readonly inconclusive: readonly string[];
  readonly inconclusiveByStep: ReadonlyMap<string, readonly string[]>;
  readonly requiredFixtures: readonly string[];
}

export const SIMULATION_PROVENANCE_FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const SIMULATION_NODE_METADATA_KEYS: ReadonlySet<string> = new Set([
  'id', 'type', 'title', 'description', 'code', 'language', 'body', 'definition', 'ui',
  'onError', 'limits', 'runMode', 'sideEffects', 'schemaHash', 'tool', 'governance', 'warrantRef',
  'warrants', 'idempotencyKey', 'retry', 'schemaHashes', 'allowedTools', 'mutationPolicy',
  'writePolicy', 'allowGovernedWrites', 'maxSteps', 'maxTurns', 'maxTokens', 'timeoutMs',
  'timeoutSec', 'timeout', 'outputSchema', 'model', 'taskQueue', 'temperature',
  'maxTotalTokens', 'maxOutputTokens', 'maxToolOutputBytes', 'maxToolCallsPerTurn',
  'preloadToolSchemas', 'toolResultSecretPolicy', 'batchSize', 'maxConcurrency',
]);

const APPROVAL_INPUT_KEYS = [
  'target',
  'governedTool',
  'tool',
  '_governed_tool',
  'governedSchemaHash',
  'schemaHash',
  '_governed_schema_hash',
  'governedArgs',
  '_governed_args',
  'input',
  'args',
  'summary',
  'subject',
  'amountCents',
  'currency',
] as const;

const AGENT_INPUT_KEYS = [
  'input',
  'instructions',
  'args',
  'params',
  'prompt',
  'stopCondition',
  'context',
  'messages',
] as const;

const BARE_STEP_PATH_RE = /^steps\.([A-Za-z_][A-Za-z0-9_-]*)((?:\.[A-Za-z0-9_$-]+|\[\d+\])*)$/;
const BARE_LOOP_PATH_RE = /^loop(?:\.([A-Za-z_][A-Za-z0-9_-]*)(?:\.|$)|$)/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasInconclusiveMarker(value: unknown): boolean {
  if (value === true) return true;
  if (Array.isArray(value)) return value.length > 0;
  return false;
}

function hasNonEmptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

function extractUniqueStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') return null;
    if (item.length > 0 && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function hasNonZeroExternalWrites(value: unknown): boolean {
  if (value === undefined) return false;
  return typeof value !== 'number' || value !== 0;
}

function isCodeExecutionDisabledOutput(output: unknown): boolean {
  if (!isPlainRecord(output)) return false;
  return (
    output.codeExecutionDisabled === true ||
    output.reason === 'code_execution_disabled_in_public_playground'
  );
}

function hasUnverifiedStepGap(entries: unknown): boolean {
  if (!Array.isArray(entries)) return false;
  for (const entry of entries) {
    if (!isPlainRecord(entry)) continue;
    if (entry.status === 'failed') return true;
    if (entry.inconclusive === true) return true;
    if (hasNonEmptyArray(entry.inconclusiveReasons)) return true;
    if (hasNonEmptyArray(entry.missingFixtures)) return true;
    if (isCodeExecutionDisabledOutput(entry.output)) return true;
  }
  return false;
}

function stripQuotedStringLiterals(expr: string): string {
  let out = '';
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      out += ' ';
      i += 1;
      while (i < expr.length) {
        if (expr[i] === '\\') {
          i += 2;
          continue;
        }
        if (expr[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function parseSubpathSegments(tail: string): string[] {
  if (!tail) return [];
  const out: string[] = [];
  for (const rawSeg of tail.split('.')) {
    if (!rawSeg) continue;
    const cleaned = rawSeg.replace(/\[\d+\]/g, '');
    if (cleaned) out.push(cleaned);
  }
  return out;
}

function parseStepPathString(path: string): SimulationStepRef | null {
  const match = BARE_STEP_PATH_RE.exec(path);
  if (!match) return null;
  const stepId = match[1];
  if (!stepId || SIMULATION_PROVENANCE_FORBIDDEN_KEYS.has(stepId)) return null;
  return {
    stepId,
    subpath: parseSubpathSegments(match[2] ?? ''),
  };
}

interface DependencyCollection {
  readonly stepRefs: SimulationStepRef[];
  readsLoopItem: boolean;
  readsLoopAny: boolean;
}

function collectExprDependencies(expr: string, out: DependencyCollection): void {
  try {
    const parsed = parseKernelExpr(expr);
    let sawStepsPath = false;
    for (const path of parsed.paths) {
      if (path[0] === 'steps' && typeof path[1] === 'string' && !SIMULATION_PROVENANCE_FORBIDDEN_KEYS.has(path[1])) {
        sawStepsPath = true;
        out.stepRefs.push({ stepId: path[1], subpath: path.slice(2) });
      } else if (path[0] === 'loop') {
        out.readsLoopAny = true;
        if (path[1] === 'item' || path.length === 1) {
          out.readsLoopItem = true;
        }
      }
    }
    if (!sawStepsPath) {
      for (const ref of parsed.stepRefs) {
        if (!SIMULATION_PROVENANCE_FORBIDDEN_KEYS.has(ref.stepId)) {
          out.stepRefs.push({ stepId: ref.stepId, subpath: ref.isOutput ? ['output'] : [] });
        }
      }
    }
    return;
  } catch {
    // Non-kernel comparison expressions (e.g. legacy simulator syntax) fall back to string-safe scan.
  }
  const stripped = stripQuotedStringLiterals(expr);
  for (const match of stripped.matchAll(
    /(?<![A-Za-z0-9_$.])steps\.([A-Za-z_][A-Za-z0-9_-]*)((?:\.[A-Za-z0-9_$-]+|\[\d+\])*)/g,
  )) {
    const stepId = match[1];
    if (!stepId || SIMULATION_PROVENANCE_FORBIDDEN_KEYS.has(stepId)) continue;
    out.stepRefs.push({ stepId, subpath: parseSubpathSegments(match[2] ?? '') });
  }
  if (/(?<![A-Za-z0-9_$.])loop\.item(?![A-Za-z0-9_])/.test(stripped)) {
    out.readsLoopItem = true;
    out.readsLoopAny = true;
  } else if (/(?<![A-Za-z0-9_$.])loop(?:\.[A-Za-z_][A-Za-z0-9_]*|(?![A-Za-z0-9_]))/.test(stripped)) {
    out.readsLoopAny = true;
  }
}

function collectValueDependencies(
  value: unknown,
  out: DependencyCollection,
  depth = 0,
): void {
  if (depth > 32 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    const stepRef = parseStepPathString(value);
    if (stepRef) {
      out.stepRefs.push(stepRef);
      return;
    }
    const loopMatch = BARE_LOOP_PATH_RE.exec(value);
    if (loopMatch) {
      out.readsLoopAny = true;
      if (loopMatch[1] === undefined || loopMatch[1] === 'item') {
        out.readsLoopItem = true;
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectValueDependencies(entry, out, depth + 1);
    }
    return;
  }
  if (!isPlainRecord(value)) return;
  if (Object.hasOwn(value, '$expr') && typeof value.$expr === 'string') {
    collectExprDependencies(value.$expr, out);
    return;
  }
  if (typeof value.op === 'string') {
    if (typeof value.path === 'string') {
      const stepRef = parseStepPathString(value.path);
      if (stepRef) {
        out.stepRefs.push(stepRef);
      } else {
        const loopMatch = BARE_LOOP_PATH_RE.exec(value.path);
        if (loopMatch) {
          out.readsLoopAny = true;
          if (loopMatch[1] === undefined || loopMatch[1] === 'item') {
            out.readsLoopItem = true;
          }
        }
      }
    }
    if (Array.isArray(value.children)) collectValueDependencies(value.children, out, depth + 1);
    if (value.child !== undefined) collectValueDependencies(value.child, out, depth + 1);
    if (value.where !== undefined) collectValueDependencies(value.where, out, depth + 1);
    if (value.value !== undefined) collectValueDependencies(value.value, out, depth + 1);
    return;
  }
  for (const child of Object.values(value)) {
    collectValueDependencies(child, out, depth + 1);
  }
}

function emptyDeps(): DependencyCollection {
  return { stepRefs: [], readsLoopItem: false, readsLoopAny: false };
}

function isForEachMetadataOnlySubpath(subpath: readonly string[]): boolean {
  if (subpath.length === 2 && subpath[0] === 'output') {
    return subpath[1] === 'count' || subpath[1] === 'batchCount';
  }
  if (subpath.length === 1) {
    return subpath[0] === 'count' || subpath[0] === 'batchCount';
  }
  return false;
}

function isApprovalWarrantSubpath(subpath: readonly string[]): boolean {
  if (subpath.length >= 2 && subpath[0] === 'output' && subpath[1] === 'warrant') {
    return true;
  }
  if (subpath.length >= 1 && subpath[0] === 'warrant') {
    return true;
  }
  return false;
}

export function buildSimulationGraphIndex(definition: unknown): SimulationGraphIndex {
  const nodesById = new Map<string, Record<string, unknown>>();
  const incomingByNodeId = new Map<string, Set<string>>();
  const parentLoopByNodeId = new Map<string, string>();
  const addIncoming = (from: string, to: string) => {
    let set = incomingByNodeId.get(to);
    if (!set) {
      set = new Set();
      incomingByNodeId.set(to, set);
    }
    set.add(from);
  };
  const visitScope = (
    nodesRaw: unknown,
    edgesRaw: unknown,
    parentLoopId: string | undefined,
    depth: number,
  ): void => {
    if (depth > 16 || !Array.isArray(nodesRaw)) return;
    const scopeNodes: Record<string, unknown>[] = [];
    for (const raw of nodesRaw) {
      if (!isPlainRecord(raw) || typeof raw.id !== 'string' || !raw.id) continue;
      scopeNodes.push(raw);
      nodesById.set(raw.id, raw);
      if (parentLoopId !== undefined) parentLoopByNodeId.set(raw.id, parentLoopId);
    }
    const scopeEdges: Array<{ from: string; to: string; port: string }> = [];
    if (Array.isArray(edgesRaw)) {
      for (const rawEdge of edgesRaw) {
        if (!isPlainRecord(rawEdge) || typeof rawEdge.from !== 'string' || typeof rawEdge.to !== 'string') continue;
        const port = typeof rawEdge.port === 'string' ? rawEdge.port : 'out';
        scopeEdges.push({ from: rawEdge.from, to: rawEdge.to, port });
        addIncoming(rawEdge.from, rawEdge.to);
      }
    }
    const edgeLoopReachable: Array<{ readonly loopId: string; readonly reachable: Set<string> }> = [];
    for (const node of scopeNodes) {
      if (node.type !== 'for_each') continue;
      const loopId = node.id as string;
      if (Array.isArray(node.body)) {
        const linearEdges = node.body
          .slice(1)
          .map((child, idx) => {
            const prev = (node.body as unknown[])[idx];
            return isPlainRecord(prev) && typeof prev.id === 'string' && isPlainRecord(child) && typeof child.id === 'string'
              ? { from: prev.id, to: child.id, port: 'out' }
              : null;
          })
          .filter((e): e is { from: string; to: string; port: string } => e !== null);
        visitScope(node.body, linearEdges, loopId, depth + 1);
      } else if (isPlainRecord(node.body) && Array.isArray(node.body.nodes)) {
        visitScope(node.body.nodes, node.body.edges, loopId, depth + 1);
      } else {
        const bodyStarts = scopeEdges
          .filter(e => e.from === loopId && (e.port === 'item' || e.port === 'body'))
          .map(e => e.to);
        const reachable = new Set<string>(bodyStarts);
        const queue = [...bodyStarts];
        while (queue.length > 0) {
          const curr = queue.shift()!;
          for (const e of scopeEdges) {
            if (e.from === curr && e.to !== loopId && !reachable.has(e.to)) {
              reachable.add(e.to);
              queue.push(e.to);
            }
          }
        }
        if (reachable.size > 0) {
          edgeLoopReachable.push({ loopId, reachable });
        }
      }
    }
    // Assign outermost edge-based loops first so innermost loop wins for nested edge-based bodies.
    edgeLoopReachable.sort((a, b) => b.reachable.size - a.reachable.size);
    for (const { loopId, reachable } of edgeLoopReachable) {
      for (const bodyNodeId of reachable) {
        parentLoopByNodeId.set(bodyNodeId, loopId);
      }
    }
  };
  if (isPlainRecord(definition)) {
    visitScope(definition.nodes, definition.edges, undefined, 0);
  }
  return { nodesById, incomingByNodeId, parentLoopByNodeId };
}

function collectConditionDeps(nodeDef: Record<string, unknown>): DependencyCollection {
  const out = emptyDeps();
  const type = typeof nodeDef.type === 'string' ? nodeDef.type : '';
  if (type === 'branch' || type === 'filter') {
    collectValueDependencies(nodeDef.condition, out);
    collectValueDependencies(nodeDef.filter, out);
  } else if (type === 'switch') {
    collectValueDependencies(nodeDef.value, out);
    if (Array.isArray(nodeDef.cases)) {
      for (const entry of nodeDef.cases) {
        if (!isPlainRecord(entry)) continue;
        if (entry.condition !== undefined) collectValueDependencies(entry.condition, out);
        if (entry.when !== undefined) collectValueDependencies(entry.when, out);
      }
    }
  }
  return out;
}

function collectNodeGeneralInputDeps(
  nodeDef: Record<string, unknown>,
  graph: SimulationGraphIndex,
): DependencyCollection {
  const out = emptyDeps();
  const type = typeof nodeDef.type === 'string' ? nodeDef.type : '';
  if (type === 'merge') {
    const incoming = graph.incomingByNodeId.get(String(nodeDef.id ?? ''));
    if (incoming) {
      for (const pred of incoming) {
        if (!SIMULATION_PROVENANCE_FORBIDDEN_KEYS.has(pred)) {
          out.stepRefs.push({ stepId: pred, subpath: ['output'] });
        }
      }
    }
    if (nodeDef.joinKey !== undefined) collectValueDependencies(nodeDef.joinKey, out);
    return out;
  }
  for (const [key, val] of Object.entries(nodeDef)) {
    if (SIMULATION_NODE_METADATA_KEYS.has(key)) continue;
    collectValueDependencies(val, out);
  }
  return out;
}

function collectSelectedKeyDeps(
  nodeDef: Record<string, unknown>,
  keys: readonly string[],
): DependencyCollection {
  const out = emptyDeps();
  for (const key of keys) {
    if (Object.hasOwn(nodeDef, key) && nodeDef[key] !== undefined) {
      collectValueDependencies(nodeDef[key], out);
    }
  }
  return out;
}

/**
 * Authoritative inconclusive provenance & synthetic-taint analyzer shared across
 * CLI (`archway-flows test`), HTTP API (`POST /v1/flows/:slug/simulate`), and
 * MCP (`archway_flows_simulate`).
 *
 * Honors simulator-emitted `step.inconclusive`, `missingFixtures`,
 * `inconclusiveReasons`, and explicit summary `inconclusive` lists first-class,
 * and propagates synthetic taint through transforms, `for_each` body return
 * values (`steps.<loop>.output.results` tainted while `output.count` and
 * `output.batchCount` stay clean when `items` is non-synthetic), and downstream
 * `branch` / `switch` / `filter` / `idempotencyKey` / `approval` / `agent` /
 * `agent_loop` nodes.
 */
export function analyzeSimulationInconclusiveProvenance(options: {
  readonly definition?: unknown;
  readonly steps: readonly unknown[];
  readonly resolveExecutionKind: (step: Record<string, unknown>) => CanonicalSimulationExecutionKind;
  readonly explicitInconclusive?: readonly string[];
  readonly explicitMissingFixtures?: readonly string[];
}): SimulationInconclusiveProvenanceAnalysis {
  const hasDefinition = isPlainRecord(options.definition) && Array.isArray(options.definition.nodes);
  const graph = hasDefinition ? buildSimulationGraphIndex(options.definition) : null;

  const wholeSyntheticSources = new Map<string, Set<string>>();
  const loopResultsSyntheticSources = new Map<string, Set<string>>();
  const approvalNodeIds = new Set<string>();
  const approvalUpstreamSources = new Map<string, Set<string>>();

  const loopCurrentIterSeen = new Map<string, Set<string>>();
  const loopCurrentIterLastStep = new Map<string, { readonly nodeId: string; readonly sources: Set<string> }>();
  const loopInconclusiveBodySources = new Map<string, Set<string>>();

  const inconclusiveOrder: string[] = [];
  const inconclusiveDepsByStep = new Map<string, Set<string>>();
  const requiredFixtures = new Set<string>();
  const simulatedStepIds: string[] = [];
  const seenSimulated = new Set<string>();

  const addAll = (target: Map<string, Set<string>>, key: string, values: Iterable<string>): void => {
    let bucket = target.get(key);
    for (const v of values) {
      if (!v) continue;
      if (!bucket) {
        bucket = new Set<string>();
        target.set(key, bucket);
      }
      bucket.add(v);
    }
  };

  const markInconclusive = (nodeId: string, deps: Iterable<string>): void => {
    let bucket = inconclusiveDepsByStep.get(nodeId);
    if (!bucket) {
      bucket = new Set<string>();
      inconclusiveDepsByStep.set(nodeId, bucket);
      inconclusiveOrder.push(nodeId);
    }
    for (const dep of deps) {
      if (!dep) continue;
      bucket.add(dep);
      requiredFixtures.add(dep);
    }
  };

  const lookupRefSources = (
    ref: SimulationStepRef,
    opts: { readonly allowCleanApprovalWarrant?: boolean } = {},
  ): string[] => {
    if (
      opts.allowCleanApprovalWarrant === true &&
      approvalNodeIds.has(ref.stepId) &&
      isApprovalWarrantSubpath(ref.subpath)
    ) {
      return [...(approvalUpstreamSources.get(ref.stepId) ?? [])];
    }
    const found = new Set<string>();
    const whole = wholeSyntheticSources.get(ref.stepId);
    if (whole) {
      for (const src of whole) found.add(src);
    }
    if (!isForEachMetadataOnlySubpath(ref.subpath)) {
      const results = loopResultsSyntheticSources.get(ref.stepId);
      if (results) {
        for (const src of results) found.add(src);
      }
    }
    return [...found];
  };

  const enclosingLoopSources = (nodeId: string): string[] => {
    if (!graph) return [];
    const found = new Set<string>();
    let cursor = graph.parentLoopByNodeId.get(nodeId);
    const visited = new Set<string>();
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      const loopWhole = wholeSyntheticSources.get(cursor);
      if (loopWhole) {
        for (const src of loopWhole) found.add(src);
      }
      const loopNode = graph.nodesById.get(cursor);
      if (loopNode) {
        const itemsDeps = collectSelectedKeyDeps(loopNode, ['items', 'input']);
        for (const ref of itemsDeps.stepRefs) {
          for (const src of lookupRefSources(ref)) found.add(src);
        }
      }
      cursor = graph.parentLoopByNodeId.get(cursor);
    }
    return [...found];
  };

  const collectRefsSyntheticSources = (
    nodeId: string,
    deps: DependencyCollection,
    opts: { readonly allowCleanApprovalWarrant?: boolean } = {},
  ): string[] => {
    const found = new Set<string>();
    for (const ref of deps.stepRefs) {
      for (const src of lookupRefSources(ref, opts)) found.add(src);
    }
    if (deps.readsLoopItem || deps.readsLoopAny) {
      for (const src of enclosingLoopSources(nodeId)) found.add(src);
    }
    return [...found];
  };

  const flushLoopIteration = (loopId: string, resetBodyStepTaint: boolean): void => {
    const lastStep = loopCurrentIterLastStep.get(loopId);
    if (lastStep && lastStep.sources.size > 0) {
      addAll(loopResultsSyntheticSources, loopId, lastStep.sources);
    }
    if (resetBodyStepTaint) {
      const prevSeen = loopCurrentIterSeen.get(loopId);
      if (prevSeen) {
        for (const bodyStepId of prevSeen) {
          wholeSyntheticSources.delete(bodyStepId);
          loopResultsSyntheticSources.delete(bodyStepId);
        }
      }
    }
    loopCurrentIterLastStep.delete(loopId);
    loopCurrentIterSeen.delete(loopId);
  };

  for (const rawItem of options.steps) {
    if (!isPlainRecord(rawItem) || typeof rawItem.nodeId !== 'string' || !rawItem.nodeId) continue;
    const nodeId = rawItem.nodeId;
    const nodeDef = graph?.nodesById.get(nodeId);
    const stepType =
      typeof rawItem.type === 'string'
        ? rawItem.type
        : typeof nodeDef?.type === 'string'
          ? nodeDef.type
          : '';
    const kind = options.resolveExecutionKind(rawItem);

    if (kind === 'simulated' && !seenSimulated.has(nodeId)) {
      seenSimulated.add(nodeId);
      simulatedStepIds.push(nodeId);
    }

    const parentLoopId = graph?.parentLoopByNodeId.get(nodeId);
    if (parentLoopId !== undefined) {
      let iterSeen = loopCurrentIterSeen.get(parentLoopId);
      if (iterSeen && iterSeen.has(nodeId)) {
        flushLoopIteration(parentLoopId, true);
        iterSeen = undefined;
      }
      if (!iterSeen) {
        iterSeen = new Set<string>();
        loopCurrentIterSeen.set(parentLoopId, iterSeen);
      }
      iterSeen.add(nodeId);
    }

    // 1. Honor simulator-emitted authoritative inconclusive / fixture / reason markers first-class.
    const stepMissingFixtures = extractUniqueStringArray(rawItem.missingFixtures) ?? [];
    const stepInconclusiveReasons = extractUniqueStringArray(rawItem.inconclusiveReasons) ?? [];
    if (
      rawItem.inconclusive === true ||
      stepMissingFixtures.length > 0 ||
      stepInconclusiveReasons.length > 0
    ) {
      markInconclusive(nodeId, stepMissingFixtures);
    }

    if (stepType === 'approval') {
      approvalNodeIds.add(nodeId);
    }

    // 2. Check downstream decisions, filters, idempotency keys, warrants, approvals, and agents reading synthetic data.
    let branchOrSwitchDeps: string[] = [];
    if (nodeDef && kind !== 'pinned' && kind !== 'skipped') {
      if (stepType === 'branch' || stepType === 'switch' || stepType === 'filter') {
        branchOrSwitchDeps = collectRefsSyntheticSources(nodeId, collectConditionDeps(nodeDef));
        if (branchOrSwitchDeps.length > 0) {
          markInconclusive(nodeId, branchOrSwitchDeps);
        }
      }

      if (Object.hasOwn(nodeDef, 'idempotencyKey') && nodeDef.idempotencyKey !== undefined) {
        const keyDeps = collectRefsSyntheticSources(
          nodeId,
          collectSelectedKeyDeps(nodeDef, ['idempotencyKey']),
          { allowCleanApprovalWarrant: true },
        );
        if (keyDeps.length > 0) {
          markInconclusive(nodeId, keyDeps);
        }
      }

      if (
        (Object.hasOwn(nodeDef, 'warrantRef') && nodeDef.warrantRef !== undefined) ||
        (Object.hasOwn(nodeDef, 'warrants') && nodeDef.warrants !== undefined)
      ) {
        const warrantDeps = collectRefsSyntheticSources(
          nodeId,
          collectSelectedKeyDeps(nodeDef, ['warrantRef', 'warrants']),
          { allowCleanApprovalWarrant: true },
        );
        if (warrantDeps.length > 0) {
          markInconclusive(nodeId, warrantDeps);
        }
      }

      if (stepType === 'approval') {
        const approvalDeps = collectRefsSyntheticSources(
          nodeId,
          collectSelectedKeyDeps(nodeDef, APPROVAL_INPUT_KEYS),
        );
        if (approvalDeps.length > 0) {
          approvalUpstreamSources.set(nodeId, new Set(approvalDeps));
          markInconclusive(nodeId, approvalDeps);
        } else {
          approvalUpstreamSources.delete(nodeId);
        }
      }

      if (stepType === 'agent' || stepType === 'agent_loop') {
        const agentDeps = collectRefsSyntheticSources(
          nodeId,
          collectSelectedKeyDeps(nodeDef, AGENT_INPUT_KEYS),
        );
        if (agentDeps.length > 0) {
          markInconclusive(nodeId, agentDeps);
        }
      }
    }

    // 3. Update synthetic output taint for this step.
    if (kind === 'pinned') {
      wholeSyntheticSources.delete(nodeId);
      loopResultsSyntheticSources.delete(nodeId);
      approvalUpstreamSources.delete(nodeId);
      loopCurrentIterSeen.delete(nodeId);
      loopCurrentIterLastStep.delete(nodeId);
      loopInconclusiveBodySources.delete(nodeId);
    } else if (kind === 'simulated' || kind === 'suppressed') {
      const sources = new Set<string>([nodeId]);
      if (stepType === 'approval') {
        const upstream = approvalUpstreamSources.get(nodeId);
        if (upstream) {
          for (const src of upstream) sources.add(src);
        }
      }
      wholeSyntheticSources.set(nodeId, sources);
    } else if (kind === 'skipped') {
      if (isPlainRecord(rawItem.output) && rawItem.output.dryRun === true) {
        wholeSyntheticSources.set(nodeId, new Set([nodeId]));
      }
    } else if (kind === 'executed') {
      if (stepType === 'for_each') {
        flushLoopIteration(nodeId, false);
        const bodyIncSources = loopInconclusiveBodySources.get(nodeId);
        if (bodyIncSources && bodyIncSources.size > 0) {
          addAll(loopResultsSyntheticSources, nodeId, bodyIncSources);
        }
        loopInconclusiveBodySources.delete(nodeId);

        const itemsDeps = nodeDef
          ? collectRefsSyntheticSources(nodeId, collectSelectedKeyDeps(nodeDef, ['items', 'input']))
          : [];
        if (itemsDeps.length > 0) {
          wholeSyntheticSources.set(nodeId, new Set(itemsDeps));
        } else {
          wholeSyntheticSources.delete(nodeId);
        }
      } else if (stepType === 'branch' || stepType === 'switch' || stepType === 'filter') {
        if (branchOrSwitchDeps.length > 0) {
          wholeSyntheticSources.set(nodeId, new Set(branchOrSwitchDeps));
        } else {
          wholeSyntheticSources.delete(nodeId);
        }
      } else if (nodeDef && graph) {
        const inputDeps = collectRefsSyntheticSources(
          nodeId,
          collectNodeGeneralInputDeps(nodeDef, graph),
        );
        if (inputDeps.length > 0) {
          wholeSyntheticSources.set(nodeId, new Set(inputDeps));
        } else {
          wholeSyntheticSources.delete(nodeId);
        }
      }
    }

    // 4. Record this step as the latest body step of its direct enclosing for_each loop.
    if (parentLoopId !== undefined) {
      const effectiveReturnSources = new Set<string>(wholeSyntheticSources.get(nodeId) ?? []);
      if (stepType === 'for_each') {
        const nestedResults = loopResultsSyntheticSources.get(nodeId);
        if (nestedResults) {
          for (const src of nestedResults) effectiveReturnSources.add(src);
        }
      }
      loopCurrentIterLastStep.set(parentLoopId, { nodeId, sources: effectiveReturnSources });
      const ownIncDeps = inconclusiveDepsByStep.get(nodeId);
      if (ownIncDeps) {
        addAll(
          loopInconclusiveBodySources,
          parentLoopId,
          ownIncDeps.size > 0 ? ownIncDeps : [nodeId],
        );
      }
    }
  }

  if (options.explicitInconclusive) {
    for (const id of options.explicitInconclusive) {
      if (typeof id === 'string' && id.length > 0) {
        markInconclusive(id, []);
      }
    }
  }
  if (options.explicitMissingFixtures) {
    for (const id of options.explicitMissingFixtures) {
      if (typeof id === 'string' && id.length > 0) {
        requiredFixtures.add(id);
      }
    }
  }
  if (inconclusiveOrder.length > 0 && requiredFixtures.size === 0) {
    for (const simId of simulatedStepIds) {
      requiredFixtures.add(simId);
    }
  }

  const inconclusiveByStep = new Map<string, readonly string[]>();
  for (const [stepId, deps] of inconclusiveDepsByStep) {
    inconclusiveByStep.set(stepId, [...deps]);
  }

  return {
    inconclusive: inconclusiveOrder,
    inconclusiveByStep,
    requiredFixtures: [...requiredFixtures],
  };
}

/**
 * Computes canonical simulation verification flags shared across the CLI
 * (`archway-flows test --dry-run --strict`), HTTP API (`POST /v1/flows/:slug/simulate`),
 * and MCP control-plane (`archway_flows_simulate`).
 *
 * - `liveProviderVerified` is always `false` for offline dry-run/simulation.
 * - `simulatedDecisionPathVerified` is `true` iff the simulation succeeded with zero
 *   external writes, zero inconclusive branches/steps, zero missing fixtures or
 *   inconclusive reasons, zero shadowed `pinWarnings`, and zero code-execution-disabled
 *   or failed step gaps.
 */
export function computeSimulationVerificationSummary(
  input: ComputeSimulationVerificationInput | Record<string, unknown> | null | undefined,
): SimulationVerificationSummary {
  const unverified: SimulationVerificationSummary = {
    liveProviderVerified: false,
    simulatedDecisionPathVerified: false,
  };

  if (!isPlainRecord(input)) {
    return unverified;
  }

  if (input.ok !== true) {
    return unverified;
  }

  if (input.simulatedDecisionPathVerified === false) {
    return unverified;
  }

  if (typeof input.finalStatus === 'string' && input.finalStatus !== 'succeeded') {
    return unverified;
  }

  if (input.error !== undefined && input.error !== null && input.error !== '') {
    return unverified;
  }

  if (
    hasNonZeroExternalWrites(input.executedExternalWrites) ||
    hasNonZeroExternalWrites(input.executed_external_writes)
  ) {
    return unverified;
  }

  if (
    hasInconclusiveMarker(input.inconclusive) ||
    hasNonEmptyArray(input.inconclusiveReasons) ||
    hasNonEmptyArray(input.missingFixtures)
  ) {
    return unverified;
  }

  if (Array.isArray(input.pinWarnings) && input.pinWarnings.length > 0) {
    return unverified;
  }

  const provenanceObjects = [
    input.provenance,
    input.provenance_summary,
    input.provenanceSummary,
  ].filter(isPlainRecord);

  for (const prov of provenanceObjects) {
    if (
      hasInconclusiveMarker(prov.inconclusive) ||
      hasNonEmptyArray(prov.inconclusiveReasons) ||
      hasNonEmptyArray(prov.missingFixtures)
    ) {
      return unverified;
    }
    if (
      hasNonZeroExternalWrites(prov.executed_external_writes) ||
      hasNonZeroExternalWrites(prov.executedExternalWrites) ||
      hasNonZeroExternalWrites(prov.externalCallsExecuted)
    ) {
      return unverified;
    }
    if (hasUnverifiedStepGap(prov.steps)) {
      return unverified;
    }
  }

  if (hasUnverifiedStepGap(input.steps) || hasUnverifiedStepGap(input.trace)) {
    return unverified;
  }

  return {
    liveProviderVerified: false,
    simulatedDecisionPathVerified: true,
  };
}

export function attachSimulationVerificationSummary<T extends Record<string, unknown>>(
  result: T,
): T & SimulationVerificationSummary {
  const verification = computeSimulationVerificationSummary(result);
  return {
    ...result,
    liveProviderVerified: verification.liveProviderVerified,
    simulatedDecisionPathVerified: verification.simulatedDecisionPathVerified,
  };
}
