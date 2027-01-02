import { canonicalizeJson, scanRawSecrets, simulateFlowDryRun } from '@archwayai/flows-config';
import {
  analyzeSimulationInconclusiveProvenance,
  buildSimulationGraphIndex,
  computeSimulationVerificationSummary,
  SIMULATION_PROVENANCE_FORBIDDEN_KEYS,
  type SimulationGraphIndex,
  type SimulationInconclusiveProvenanceAnalysis,
  type SimulationVerificationSummary,
} from '@archwayai/flows-extensions';
import { isEvaluableSimulationCodeNode, type SimulationCodeEvaluator } from './simulation-code-evaluator.js';

export { buildSimulationGraphIndex, type SimulationGraphIndex };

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
    readonly requiredFixtures: readonly string[];
  };

const SIMULATION_EXECUTION_KINDS: ReadonlySet<string> = new Set<SimulationExecutionKind>([
  'executed',
  'simulated',
  'pinned',
  'suppressed',
  'skipped',
]);

const SYNTHETIC_SIMULATED_NODE_TYPES: ReadonlySet<string> = new Set([
  'connect_tool',
  'query',
  'refresh_entity',
  'http_request',
  'llm',
  'agent',
  'agent_loop',
  'approval',
  'hold_until',
  'wait',
  'subflow',
  'file_transform',
  'cli',
]);

export const SIMULATION_FORBIDDEN_KEYS: ReadonlySet<string> = SIMULATION_PROVENANCE_FORBIDDEN_KEYS;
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
    if (item.length > 0 && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function collectExplicitStrings(sources: readonly unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const arr = extractStringArray(source);
    if (!arr) continue;
    for (const item of arr) {
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out;
}

function analyzeSimulationResultProvenance(
  result: ObjectValue,
  enrichedItems: readonly unknown[],
  definition?: unknown,
): SimulationInconclusiveProvenanceAnalysis {
  const rawSummary = object(result.provenanceSummary)
    ? result.provenanceSummary
    : object(result.provenance_summary)
      ? result.provenance_summary
      : null;
  const rawProvenance = object(result.provenance) ? result.provenance : null;
  const explicitInconclusive = collectExplicitStrings([
    rawSummary?.inconclusive,
    object(result.provenance_summary) ? result.provenance_summary.inconclusive : undefined,
    rawProvenance?.inconclusive,
    result.inconclusive,
  ]);
  const explicitMissingFixtures = collectExplicitStrings([
    rawSummary?.missingFixtures,
    object(result.provenance_summary) ? result.provenance_summary.missingFixtures : undefined,
    rawProvenance?.missingFixtures,
    result.missingFixtures,
  ]);
  return analyzeSimulationInconclusiveProvenance({
    definition,
    steps: enrichedItems,
    resolveExecutionKind: entry => classifySimulationStepExecutionKind(entry),
    explicitInconclusive,
    explicitMissingFixtures,
  });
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

function resolveProvenanceSummaryWithAnalysis(
  result: ObjectValue,
  enrichedItems: readonly unknown[],
  analysis: SimulationInconclusiveProvenanceAnalysis,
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
  const inconclusive = [...analysis.inconclusive];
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

export function resolveSimulationProvenanceSummary(
  result: ObjectValue,
  enrichedItems: readonly unknown[],
  definition?: unknown,
): SimulationProvenanceSummary {
  const analysis = analyzeSimulationResultProvenance(result, enrichedItems, definition);
  return resolveProvenanceSummaryWithAnalysis(result, enrichedItems, analysis);
}

function stampInconclusiveSteps(
  items: readonly unknown[] | undefined,
  inconclusiveSet: ReadonlySet<string>,
): unknown[] | undefined {
  if (items === undefined) return undefined;
  if (inconclusiveSet.size === 0) return [...items];
  return items.map(entry => {
    if (!object(entry) || typeof entry.nodeId !== 'string' || !inconclusiveSet.has(entry.nodeId)) {
      return entry;
    }
    return entry.inconclusive === true ? entry : { ...entry, inconclusive: true };
  });
}

export function enrichSimulationResponse<T extends object>(
  result: T,
  definition?: unknown,
): EnrichedSimulationResponse<T> {
  const raw = result as ObjectValue;
  const baseSteps = Array.isArray(raw.steps)
    ? enrichSimulationTraceItems(raw.steps)
    : undefined;
  const baseTrace = Array.isArray(raw.trace)
    ? enrichSimulationTraceItems(raw.trace)
    : undefined;
  const summarySource =
    baseSteps && (baseSteps.length > 0 || !baseTrace)
      ? baseSteps
      : (baseTrace ?? []);
  const analysis = analyzeSimulationResultProvenance(raw, summarySource, definition);
  const provenance_summary = resolveProvenanceSummaryWithAnalysis(raw, summarySource, analysis);
  const inconclusiveSet = new Set(provenance_summary.inconclusive);
  const enrichedSteps = stampInconclusiveSteps(baseSteps, inconclusiveSet);
  const enrichedTrace = stampInconclusiveSteps(baseTrace, inconclusiveSet);
  const syncedProvenanceSummary =
    object(raw.provenanceSummary) && provenance_summary.inconclusive.length > 0
      ? { ...raw.provenanceSummary, inconclusive: [...provenance_summary.inconclusive] }
      : undefined;
  const requiredFixtures = [...analysis.requiredFixtures];
  const verification = computeSimulationVerificationSummary({
    ...raw,
    ...(enrichedSteps !== undefined ? { steps: enrichedSteps } : {}),
    ...(enrichedTrace !== undefined ? { trace: enrichedTrace } : {}),
    ...(syncedProvenanceSummary !== undefined ? { provenanceSummary: syncedProvenanceSummary } : {}),
    provenance_summary,
  });
  return {
    ...result,
    ...(enrichedSteps !== undefined ? { steps: enrichedSteps } : {}),
    ...(enrichedTrace !== undefined ? { trace: enrichedTrace } : {}),
    ...(syncedProvenanceSummary !== undefined ? { provenanceSummary: syncedProvenanceSummary } : {}),
    provenance_summary,
    requiredFixtures,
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
