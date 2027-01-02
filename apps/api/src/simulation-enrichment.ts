import { canonicalizeJson, parseKernelExpr, scanRawSecrets, simulateFlowDryRun } from '@archwayai/flows-config';
import { computeSimulationVerificationSummary, type SimulationVerificationSummary } from '@archwayai/flows-extensions';
import { isEvaluableSimulationCodeNode, type SimulationCodeEvaluator } from './simulation-code-evaluator.js';

type ObjectValue = Record<string, unknown>;

function object(value: unknown): value is ObjectValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export type SimulationExecutionKind =
  | 'executed'
  | 'simulated'
  | 'pinned'
  | 'suppressed'
  | 'skipped';

export interface SimulationProvenanceSummary {
  readonly executed: number;
  readonly simulated: number;
  readonly pinned: number;
  readonly suppressed: number;
  readonly skipped: number;
  readonly executed_external_writes: number;
  readonly inconclusive: string[];
}

type WithEnrichedSteps<T extends object> = T extends { readonly steps: readonly (infer S)[] }
  ? Omit<T, 'steps'> & { readonly steps: Array<S & { readonly execution_kind: SimulationExecutionKind }> }
  : T;

type WithEnrichedTrace<T extends object> = T extends { readonly trace: readonly (infer S)[] }
  ? Omit<T, 'trace'> & { readonly trace: Array<S & { readonly execution_kind: SimulationExecutionKind }> }
  : T;

export type EnrichedSimulationResponse<T extends object> = WithEnrichedTrace<WithEnrichedSteps<T>> &
  SimulationVerificationSummary & {
    readonly provenance_summary: SimulationProvenanceSummary;
  };

const SIMULATION_EXECUTION_KINDS: ReadonlySet<string> = new Set<SimulationExecutionKind>([
  'executed',
  'simulated',
  'pinned',
  'suppressed',
  'skipped',
]);

const SYNTHETIC_SIMULATED_NODE_TYPES: ReadonlySet<string> = new Set([
  'query',
  'refresh_entity',
  'llm',
  'approval',
  'hold_until',
  'wait',
]);

export const SIMULATION_FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const SIMULATION_NODE_METADATA_KEYS: ReadonlySet<string> = new Set([
  'id', 'type', 'title', 'description', 'code', 'language', 'body', 'definition', 'ui',
  'onError', 'limits', 'runMode', 'sideEffects', 'schemaHash', 'tool', 'governance', 'warrantRef',
]);
export const MAX_FALLBACK_CODE_EVAL_PASSES = 32;

function isSimulationExecutionKind(value: unknown): value is SimulationExecutionKind {
  return typeof value === 'string' && SIMULATION_EXECUTION_KINDS.has(value);
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function extractStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') return null;
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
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

function collectExprDependencies(
  expr: string,
  stepRefs: Set<string>,
  flags: { readsLoopItem: boolean },
): void {
  try {
    const parsed = parseKernelExpr(expr);
    for (const ref of parsed.stepRefs) {
      stepRefs.add(ref.stepId);
    }
    for (const path of parsed.paths) {
      if (path[0] === 'loop' && path[1] === 'item') {
        flags.readsLoopItem = true;
      }
    }
    return;
  } catch {
    // Non-kernel comparison expressions (e.g. legacy simulator syntax) fall back to string-safe scan.
  }
  const stripped = stripQuotedStringLiterals(expr);
  for (const match of stripped.matchAll(/\bsteps\.([A-Za-z_][A-Za-z0-9_-]*)\b/g)) {
    const stepId = match[1];
    if (stepId && !SIMULATION_FORBIDDEN_KEYS.has(stepId)) stepRefs.add(stepId);
  }
  if (/\bloop\.item\b/.test(stripped)) {
    flags.readsLoopItem = true;
  }
}

function collectValueDependencies(
  value: unknown,
  stepRefs: Set<string>,
  flags: { readsLoopItem: boolean },
  depth = 0,
): void {
  if (depth > 32 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (value.startsWith('steps.')) {
      const stepId = value.split('.')[1];
      if (stepId && !SIMULATION_FORBIDDEN_KEYS.has(stepId)) stepRefs.add(stepId);
    } else if (value === 'loop.item' || value.startsWith('loop.item.')) {
      flags.readsLoopItem = true;
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectValueDependencies(entry, stepRefs, flags, depth + 1);
    }
    return;
  }
  if (!object(value)) return;
  if (Object.hasOwn(value, '$expr') && typeof value.$expr === 'string') {
    collectExprDependencies(value.$expr, stepRefs, flags);
    return;
  }
  if (typeof value.op === 'string') {
    if (typeof value.path === 'string') {
      if (value.path.startsWith('steps.')) {
        const stepId = value.path.split('.')[1];
        if (stepId && !SIMULATION_FORBIDDEN_KEYS.has(stepId)) stepRefs.add(stepId);
      } else if (value.path === 'loop.item' || value.path.startsWith('loop.item.')) {
        flags.readsLoopItem = true;
      }
    }
    if (Array.isArray(value.children)) collectValueDependencies(value.children, stepRefs, flags, depth + 1);
    if (value.child !== undefined) collectValueDependencies(value.child, stepRefs, flags, depth + 1);
    if (value.where !== undefined) collectValueDependencies(value.where, stepRefs, flags, depth + 1);
    return;
  }
  for (const child of Object.values(value)) {
    collectValueDependencies(child, stepRefs, flags, depth + 1);
  }
}

export interface SimulationGraphIndex {
  readonly nodesById: Map<string, ObjectValue>;
  readonly incomingByNodeId: Map<string, Set<string>>;
  readonly parentLoopByNodeId: Map<string, string>;
}

export function buildSimulationGraphIndex(definition: unknown): SimulationGraphIndex {
  const nodesById = new Map<string, ObjectValue>();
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
  const visitScope = (nodesRaw: unknown, edgesRaw: unknown, parentLoopId: string | undefined, depth: number): void => {
    if (depth > 16 || !Array.isArray(nodesRaw)) return;
    const scopeNodes: ObjectValue[] = [];
    for (const raw of nodesRaw) {
      if (!object(raw) || typeof raw.id !== 'string' || !raw.id) continue;
      scopeNodes.push(raw);
      nodesById.set(raw.id, raw);
      if (parentLoopId !== undefined) parentLoopByNodeId.set(raw.id, parentLoopId);
    }
    const scopeEdges: Array<{ from: string; to: string; port: string }> = [];
    if (Array.isArray(edgesRaw)) {
      for (const rawEdge of edgesRaw) {
        if (!object(rawEdge) || typeof rawEdge.from !== 'string' || typeof rawEdge.to !== 'string') continue;
        const port = typeof rawEdge.port === 'string' ? rawEdge.port : 'out';
        scopeEdges.push({ from: rawEdge.from, to: rawEdge.to, port });
        addIncoming(rawEdge.from, rawEdge.to);
      }
    }
    for (const node of scopeNodes) {
      if (node.type !== 'for_each') continue;
      const loopId = node.id as string;
      if (Array.isArray(node.body)) {
        const linearEdges = node.body
          .slice(1)
          .map((child, idx) => {
            const prev = (node.body as unknown[])[idx];
            return object(prev) && typeof prev.id === 'string' && object(child) && typeof child.id === 'string'
              ? { from: prev.id, to: child.id, port: 'out' }
              : null;
          })
          .filter((e): e is { from: string; to: string; port: string } => e !== null);
        visitScope(node.body, linearEdges, loopId, depth + 1);
      } else if (object(node.body) && Array.isArray(node.body.nodes)) {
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
        for (const bodyNodeId of reachable) {
          parentLoopByNodeId.set(bodyNodeId, loopId);
        }
      }
    }
  };
  if (object(definition)) {
    visitScope(definition.nodes, definition.edges, undefined, 0);
  }
  return { nodesById, incomingByNodeId, parentLoopByNodeId };
}

function collectNodeDependencies(
  nodeDef: ObjectValue,
  graph: SimulationGraphIndex,
): { readonly stepRefs: Set<string>; readonly readsLoopItem: boolean } {
  const stepRefs = new Set<string>();
  const flags = { readsLoopItem: false };
  const type = typeof nodeDef.type === 'string' ? nodeDef.type : '';
  if (type === 'branch') {
    collectValueDependencies(nodeDef.condition, stepRefs, flags);
  } else if (type === 'switch') {
    if (Array.isArray(nodeDef.cases)) {
      for (const entry of nodeDef.cases) {
        if (!object(entry)) continue;
        if (entry.condition !== undefined) collectValueDependencies(entry.condition, stepRefs, flags);
        if (entry.when !== undefined) collectValueDependencies(entry.when, stepRefs, flags);
      }
    }
  } else if (type === 'merge') {
    const incoming = graph.incomingByNodeId.get(String(nodeDef.id ?? ''));
    if (incoming) {
      for (const pred of incoming) stepRefs.add(pred);
    }
  } else {
    for (const [key, val] of Object.entries(nodeDef)) {
      if (SIMULATION_NODE_METADATA_KEYS.has(key)) continue;
      collectValueDependencies(val, stepRefs, flags);
    }
  }
  return { stepRefs, readsLoopItem: flags.readsLoopItem };
}

function deriveInconclusiveSteps(
  definition: unknown,
  enrichedItems: readonly unknown[],
): string[] {
  const inconclusive: string[] = [];
  const seenInconclusive = new Set<string>();
  const markInconclusive = (nodeId: string) => {
    if (!seenInconclusive.has(nodeId)) {
      seenInconclusive.add(nodeId);
      inconclusive.push(nodeId);
    }
  };

  const hasDefinition = object(definition) && Array.isArray(definition.nodes);
  const graph = hasDefinition ? buildSimulationGraphIndex(definition) : null;
  const taintedStepIds = new Set<string>();

  const isEnclosingLoopTainted = (nodeId: string): boolean => {
    if (!graph) return false;
    let cursor = graph.parentLoopByNodeId.get(nodeId);
    const visited = new Set<string>();
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      if (taintedStepIds.has(cursor)) return true;
      const loopNode = graph.nodesById.get(cursor);
      if (loopNode) {
        const loopDeps = collectNodeDependencies(loopNode, graph);
        for (const ref of loopDeps.stepRefs) {
          if (taintedStepIds.has(ref)) return true;
        }
      }
      cursor = graph.parentLoopByNodeId.get(cursor);
    }
    return false;
  };

  for (const rawItem of enrichedItems) {
    if (!object(rawItem) || typeof rawItem.nodeId !== 'string' || !rawItem.nodeId) continue;
    const nodeId = rawItem.nodeId;
    if (rawItem.inconclusive === true) {
      markInconclusive(nodeId);
    }
    const kind = rawItem.execution_kind;
    if (kind === 'pinned') {
      taintedStepIds.delete(nodeId);
      continue;
    }
    if (kind === 'simulated' || kind === 'suppressed') {
      taintedStepIds.add(nodeId);
      continue;
    }
    if (kind === 'skipped') {
      if (object(rawItem.output) && rawItem.output.dryRun === true) {
        taintedStepIds.add(nodeId);
      }
      continue;
    }
    if (kind !== 'executed' || !graph) continue;
    const nodeDef = graph.nodesById.get(nodeId);
    if (!nodeDef) continue;
    const deps = collectNodeDependencies(nodeDef, graph);
    let dependsOnSynthetic = false;
    for (const refId of deps.stepRefs) {
      if (taintedStepIds.has(refId)) {
        dependsOnSynthetic = true;
        break;
      }
    }
    if (!dependsOnSynthetic && deps.readsLoopItem && isEnclosingLoopTainted(nodeId)) {
      dependsOnSynthetic = true;
    }
    if (dependsOnSynthetic) {
      if (rawItem.type === 'branch' || rawItem.type === 'switch') {
        markInconclusive(nodeId);
      } else {
        taintedStepIds.add(nodeId);
      }
    }
  }

  return inconclusive;
}

export function classifySimulationStepExecutionKind(entry: object): SimulationExecutionKind {
  const step = entry as ObjectValue;
  if (isSimulationExecutionKind(step.executionKind)) return step.executionKind;
  if (isSimulationExecutionKind(step.execution_kind)) return step.execution_kind;
  if (step.usedPinData === true) return 'pinned';
  const out = object(step.output) ? step.output : null;
  const matchesEntryNodeId = (candidate: ObjectValue): boolean =>
    candidate.nodeId === undefined || candidate.nodeId === step.nodeId;
  if (
    step.status === 'skipped' ||
    step.skipped === true ||
    (out !== null &&
      out.dryRun === true &&
      out.skipped === true &&
      out.runMode === 'draft' &&
      matchesEntryNodeId(out))
  ) {
    return 'skipped';
  }
  if (step.status === 'failed') return 'executed';
  if (
    step.skippedWrite === true ||
    (out !== null && out.dryRun === true && out.skippedWrite === true && matchesEntryNodeId(out))
  ) {
    return 'suppressed';
  }
  if (step.paused === true) return 'simulated';
  if (step.type === 'file_transform') return 'simulated';
  if (
    out !== null &&
    ((typeof step.type === 'string' &&
      SYNTHETIC_SIMULATED_NODE_TYPES.has(step.type) &&
      (out.dryRun === true || out.simulated === true)) ||
      (out.dryRun === true && out.simulated === true && matchesEntryNodeId(out)))
  ) {
    return 'simulated';
  }
  return 'executed';
}

function enrichSimulationTraceItems(items: readonly unknown[]): unknown[] {
  return items.map(entry => {
    if (!object(entry)) return entry;
    const execution_kind = classifySimulationStepExecutionKind(entry);
    return { ...entry, execution_kind };
  });
}

export function resolveSimulationProvenanceSummary(
  result: ObjectValue,
  enrichedItems: readonly unknown[],
  definition?: unknown,
): SimulationProvenanceSummary {
  const executedExternalWrites = isNonNegativeSafeInt(result.executedExternalWrites)
    ? result.executedExternalWrites
    : isNonNegativeSafeInt(result.executed_external_writes)
      ? result.executed_external_writes
      : 0;
  const rawSummary = object(result.provenanceSummary)
    ? result.provenanceSummary
    : object(result.provenance_summary)
      ? result.provenance_summary
      : null;
  const explicitInconclusive =
    (rawSummary !== null ? extractStringArray(rawSummary.inconclusive) : null) ??
    extractStringArray(result.inconclusive);
  const inconclusive = explicitInconclusive ?? deriveInconclusiveSteps(definition, enrichedItems);
  if (
    rawSummary !== null &&
    isNonNegativeSafeInt(rawSummary.executed) &&
    isNonNegativeSafeInt(rawSummary.simulated) &&
    isNonNegativeSafeInt(rawSummary.pinned) &&
    isNonNegativeSafeInt(rawSummary.suppressed) &&
    isNonNegativeSafeInt(rawSummary.skipped)
  ) {
    const summaryWrites = isNonNegativeSafeInt(rawSummary.executedExternalWrites)
      ? rawSummary.executedExternalWrites
      : isNonNegativeSafeInt(rawSummary.executed_external_writes)
        ? rawSummary.executed_external_writes
        : executedExternalWrites;
    return {
      executed: rawSummary.executed,
      simulated: rawSummary.simulated,
      pinned: rawSummary.pinned,
      suppressed: rawSummary.suppressed,
      skipped: rawSummary.skipped,
      executed_external_writes: summaryWrites,
      inconclusive,
    };
  }
  const counts: Record<SimulationExecutionKind, number> = {
    executed: 0,
    simulated: 0,
    pinned: 0,
    suppressed: 0,
    skipped: 0,
  };
  for (const item of enrichedItems) {
    if (object(item) && isSimulationExecutionKind(item.execution_kind)) {
      counts[item.execution_kind] += 1;
    }
  }
  return {
    ...counts,
    executed_external_writes: executedExternalWrites,
    inconclusive,
  };
}

export function enrichSimulationResponse<T extends object>(
  result: T,
  definition?: unknown,
): EnrichedSimulationResponse<T> {
  const raw = result as ObjectValue;
  const enrichedSteps = Array.isArray(raw.steps)
    ? enrichSimulationTraceItems(raw.steps)
    : undefined;
  const enrichedTrace = Array.isArray(raw.trace)
    ? enrichSimulationTraceItems(raw.trace)
    : undefined;
  const summarySource =
    enrichedSteps && (enrichedSteps.length > 0 || !enrichedTrace)
      ? enrichedSteps
      : (enrichedTrace ?? []);
  const provenance_summary = resolveSimulationProvenanceSummary(raw, summarySource, definition);
  const verification = computeSimulationVerificationSummary({
    ...raw,
    ...(enrichedSteps !== undefined ? { steps: enrichedSteps } : {}),
    ...(enrichedTrace !== undefined ? { trace: enrichedTrace } : {}),
    provenance_summary,
  });
  return {
    ...result,
    ...(enrichedSteps !== undefined ? { steps: enrichedSteps } : {}),
    ...(enrichedTrace !== undefined ? { trace: enrichedTrace } : {}),
    provenance_summary,
    liveProviderVerified: verification.liveProviderVerified,
    simulatedDecisionPathVerified: verification.simulatedDecisionPathVerified,
  } as EnrichedSimulationResponse<T>;
}

type SimulateFlowOptionsWithCodeEvaluator = NonNullable<Parameters<typeof simulateFlowDryRun>[1]> & {
  readonly codeEvaluator?: SimulationCodeEvaluator;
};

type SimulatedFlowStep = Awaited<ReturnType<typeof simulateFlowDryRun>>['steps'][number];

function assertSafeCanonicalSimulationValue(value: unknown, depth = 0): void {
  if (depth > 64) throw new Error('CODE_INVALID_OUTPUT');
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER || Object.is(value, -0)) {
      throw new Error('CODE_INVALID_OUTPUT');
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertSafeCanonicalSimulationValue(item, depth + 1);
    return;
  }
  if (object(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (SIMULATION_FORBIDDEN_KEYS.has(key)) throw new Error('CODE_UNSAFE_OUTPUT_KEY');
      assertSafeCanonicalSimulationValue(child, depth + 1);
    }
  }
}

function normalizeFallbackEvaluatedCodeSteps(
  steps: readonly SimulatedFlowStep[],
  evaluatedCodeNodeIds: ReadonlySet<string>,
  evaluatedCodeDurations: ReadonlyMap<string, number>,
): Array<SimulatedFlowStep & { readonly executionKind?: SimulationExecutionKind }> {
  return steps.map(step => {
    if (!evaluatedCodeNodeIds.has(step.nodeId)) return step;
    const { skippedWrite: _removedSkippedWrite, ...rest } = step;
    return {
      ...rest,
      usedPinData: false,
      executionKind: 'executed' as const,
      ...(evaluatedCodeDurations.has(step.nodeId) ? { durationMs: evaluatedCodeDurations.get(step.nodeId) } : {}),
    };
  });
}

export async function runSimulationWithCodeEvaluator(
  definition: ObjectValue,
  baseOptions: NonNullable<Parameters<typeof simulateFlowDryRun>[1]>,
  codeEvaluator: SimulationCodeEvaluator,
): Promise<Awaited<ReturnType<typeof simulateFlowDryRun>>> {
  let nativeCodeEvaluatorInvoked = false;
  const trackedCodeEvaluator: SimulationCodeEvaluator = async (node, input) => {
    nativeCodeEvaluatorInvoked = true;
    return codeEvaluator(node, input);
  };

  const invokeDryRun = (pinData: Record<string, unknown>) =>
    simulateFlowDryRun(definition, {
      ...baseOptions,
      pinData,
      codeEvaluator: trackedCodeEvaluator,
    } as SimulateFlowOptionsWithCodeEvaluator);

  const workingPinData: Record<string, unknown> = { ...(baseOptions.pinData ?? {}) };
  let simulationResult = await invokeDryRun(workingPinData);
  if (nativeCodeEvaluatorInvoked) {
    return simulationResult;
  }

  // Fallback for base simulateFlowDryRun (before PR #90 adds native codeEvaluator hook):
  // detect stubbed unpinned live JS code steps, evaluate them via the bounded evaluator,
  // and replay cleanly with evaluated outputs while preserving executed provenance.
  const graph = buildSimulationGraphIndex(definition);
  const evaluatedCodeNodeIds = new Set<string>();
  const evaluatedCodeDurations = new Map<string, number>();

  for (let pass = 0; pass < MAX_FALLBACK_CODE_EVAL_PASSES; pass += 1) {
    if (nativeCodeEvaluatorInvoked) break;
    const stubIndex = simulationResult.steps.findIndex(step => {
      if (step.type !== 'code' || step.usedPinData === true || step.status !== 'succeeded') return false;
      if (evaluatedCodeNodeIds.has(step.nodeId) || SIMULATION_FORBIDDEN_KEYS.has(step.nodeId)) return false;
      if (
        !object(step.output) ||
        step.output.dryRun !== true ||
        step.output.skippedWrite !== true ||
        step.output.nodeId !== step.nodeId
      ) {
        return false;
      }
      const nodeDef = graph.nodesById.get(step.nodeId);
      if (!nodeDef || !isEvaluableSimulationCodeNode(nodeDef)) return false;
      const occurrences = simulationResult.steps.filter(s => s.nodeId === step.nodeId).length;
      return occurrences === 1;
    });
    if (stubIndex === -1) break;

    const stubStep = simulationResult.steps[stubIndex]!;
    const nodeDef = graph.nodesById.get(stubStep.nodeId)!;
    const stubInput = object(stubStep.output) && Object.hasOwn(stubStep.output, 'args') ? stubStep.output.args : {};
    const startedAt = Date.now();
    try {
      const evaluated = await codeEvaluator(nodeDef, stubInput);
      const durationMs = Math.max(0, Date.now() - startedAt);
      if (scanRawSecrets(evaluated).length > 0) {
        throw new Error('RAW_SECRET_IN_CODE_OUTPUT');
      }
      assertSafeCanonicalSimulationValue(evaluated);
      canonicalizeJson(evaluated);
      Object.defineProperty(workingPinData, stubStep.nodeId, {
        value: evaluated,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      evaluatedCodeNodeIds.add(stubStep.nodeId);
      evaluatedCodeDurations.set(stubStep.nodeId, durationMs);
    } catch (err) {
      const durationMs = Math.max(0, Date.now() - startedAt);
      const errorCode =
        err instanceof Error && err.message.trim().length > 0 ? err.message.trim() : 'CODE_EVALUATION_FAILED';
      const priorSteps = normalizeFallbackEvaluatedCodeSteps(
        simulationResult.steps.slice(0, stubIndex),
        evaluatedCodeNodeIds,
        evaluatedCodeDurations,
      );
      return {
        ok: false,
        dryRun: true,
        executedExternalWrites: 0,
        executedReadOnlyHooks: simulationResult.executedReadOnlyHooks,
        finalStatus: 'failed',
        steps: [
          ...priorSteps,
          {
            nodeId: stubStep.nodeId,
            type: stubStep.type,
            status: 'failed',
            usedPinData: false,
            durationMs,
            error: errorCode,
          },
        ],
        error: errorCode,
      };
    }

    simulationResult = await invokeDryRun(workingPinData);
  }

  if (evaluatedCodeNodeIds.size === 0) {
    return simulationResult;
  }

  return {
    ...simulationResult,
    steps: normalizeFallbackEvaluatedCodeSteps(
      simulationResult.steps,
      evaluatedCodeNodeIds,
      evaluatedCodeDurations,
    ),
  };
}
