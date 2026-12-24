import { canonicalizeJson } from '@archwayai/flows-config';
import { latestStepByNode } from './test-path';
import type { StudioRun, StudioRunStep } from './types';

export type RunStepDiffKind =
  | 'unchanged'
  | 'status_changed'
  | 'output_changed'
  | 'error_changed'
  | 'only_in_base'
  | 'only_in_compare';

export interface RunStepDiffEntry {
  readonly nodeId: string;
  readonly kind: RunStepDiffKind;
  readonly baseStep?: StudioRunStep;
  readonly compareStep?: StudioRunStep;
  readonly durationDeltaMs?: number;
}

export interface RunDiffSummary {
  readonly totalNodes: number;
  readonly unchangedCount: number;
  readonly changedCount: number;
  readonly statusChangedCount: number;
  readonly outputChangedCount: number;
  readonly errorChangedCount: number;
  readonly onlyInBaseCount: number;
  readonly onlyInCompareCount: number;
  readonly totalDurationDeltaMs?: number;
}

export interface RunDiffResult {
  readonly baseRun: StudioRun;
  readonly compareRun: StudioRun;
  readonly entries: readonly RunStepDiffEntry[];
  readonly divergedByNode: ReadonlyMap<string, RunStepDiffKind>;
  readonly summary: RunDiffSummary;
}

function safeCanonical(value: unknown): string {
  if (value === undefined) return '__undefined__';
  try {
    return canonicalizeJson(value);
  } catch {
    return JSON.stringify(value) ?? String(value);
  }
}

function stepOutputMatches(baseStep: StudioRunStep, compareStep: StudioRunStep): boolean {
  if (Boolean(baseStep.outputTruncated) !== Boolean(compareStep.outputTruncated)) return false;
  if (Boolean(baseStep.outputCleared) !== Boolean(compareStep.outputCleared)) return false;
  if (
    (baseStep.outputTruncated && baseStep.output === undefined) ||
    (compareStep.outputTruncated && compareStep.output === undefined)
  ) {
    return false;
  }
  if ((baseStep.output === undefined) !== (compareStep.output === undefined)) return false;
  if (baseStep.output === undefined && compareStep.output === undefined) return true;
  return safeCanonical(baseStep.output) === safeCanonical(compareStep.output);
}

function classifyStepDiff(baseStep: StudioRunStep | undefined, compareStep: StudioRunStep | undefined): RunStepDiffKind {
  if (baseStep && !compareStep) return 'only_in_base';
  if (!baseStep && compareStep) return 'only_in_compare';
  if (!baseStep || !compareStep) return 'unchanged';
  if (baseStep.status !== compareStep.status) return 'status_changed';
  if ((baseStep.error ?? '') !== (compareStep.error ?? '')) return 'error_changed';
  if (!stepOutputMatches(baseStep, compareStep)) return 'output_changed';
  return 'unchanged';
}

function sumStepDurations(steps: ReadonlyMap<string, StudioRunStep>): number | undefined {
  let sum = 0;
  let count = 0;
  for (const step of steps.values()) {
    if (typeof step.durationMs === 'number' && Number.isFinite(step.durationMs)) {
      sum += step.durationMs;
      count += 1;
    }
  }
  return count > 0 ? sum : undefined;
}

function resolveOrderedNodeIds(
  baseSteps: readonly StudioRunStep[],
  compareSteps: readonly StudioRunStep[],
  baseByNode: ReadonlyMap<string, StudioRunStep>,
  compareByNode: ReadonlyMap<string, StudioRunStep>,
  nodeOrder?: readonly string[],
): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const addIfPresent = (nodeId: string) => {
    if (seen.has(nodeId)) return;
    if (!baseByNode.has(nodeId) && !compareByNode.has(nodeId)) return;
    seen.add(nodeId);
    ordered.push(nodeId);
  };
  if (nodeOrder) {
    for (const nodeId of nodeOrder) addIfPresent(nodeId);
  }
  for (const step of baseSteps) addIfPresent(step.nodeId);
  for (const step of compareSteps) addIfPresent(step.nodeId);
  return ordered;
}

export function computeRunDiff(
  baseRun: StudioRun,
  baseSteps: readonly StudioRunStep[],
  compareRun: StudioRun,
  compareSteps: readonly StudioRunStep[],
  nodeOrder?: readonly string[],
): RunDiffResult {
  const baseByNode = latestStepByNode(baseSteps);
  const compareByNode = latestStepByNode(compareSteps);
  const orderedIds = resolveOrderedNodeIds(baseSteps, compareSteps, baseByNode, compareByNode, nodeOrder);

  const entries: RunStepDiffEntry[] = [];
  const divergedByNode = new Map<string, RunStepDiffKind>();
  let unchangedCount = 0;
  let statusChangedCount = 0;
  let outputChangedCount = 0;
  let errorChangedCount = 0;
  let onlyInBaseCount = 0;
  let onlyInCompareCount = 0;

  for (const nodeId of orderedIds) {
    const baseStep = baseByNode.get(nodeId);
    const compareStep = compareByNode.get(nodeId);
    const kind = classifyStepDiff(baseStep, compareStep);
    const durationDeltaMs =
      typeof baseStep?.durationMs === 'number' &&
      Number.isFinite(baseStep.durationMs) &&
      typeof compareStep?.durationMs === 'number' &&
      Number.isFinite(compareStep.durationMs)
        ? compareStep.durationMs - baseStep.durationMs
        : undefined;

    entries.push({
      nodeId,
      kind,
      ...(baseStep ? { baseStep } : {}),
      ...(compareStep ? { compareStep } : {}),
      ...(durationDeltaMs !== undefined ? { durationDeltaMs } : {}),
    });

    if (kind === 'unchanged') {
      unchangedCount += 1;
    } else {
      divergedByNode.set(nodeId, kind);
      if (kind === 'status_changed') statusChangedCount += 1;
      else if (kind === 'output_changed') outputChangedCount += 1;
      else if (kind === 'error_changed') errorChangedCount += 1;
      else if (kind === 'only_in_base') onlyInBaseCount += 1;
      else if (kind === 'only_in_compare') onlyInCompareCount += 1;
    }
  }

  let totalDurationDeltaMs: number | undefined;
  if (
    typeof baseRun.durationMs === 'number' &&
    Number.isFinite(baseRun.durationMs) &&
    typeof compareRun.durationMs === 'number' &&
    Number.isFinite(compareRun.durationMs)
  ) {
    totalDurationDeltaMs = compareRun.durationMs - baseRun.durationMs;
  } else {
    const baseSum = sumStepDurations(baseByNode);
    const compareSum = sumStepDurations(compareByNode);
    if (baseSum !== undefined && compareSum !== undefined) {
      totalDurationDeltaMs = compareSum - baseSum;
    }
  }

  return {
    baseRun,
    compareRun,
    entries,
    divergedByNode,
    summary: {
      totalNodes: entries.length,
      unchangedCount,
      changedCount: entries.length - unchangedCount,
      statusChangedCount,
      outputChangedCount,
      errorChangedCount,
      onlyInBaseCount,
      onlyInCompareCount,
      ...(totalDurationDeltaMs !== undefined ? { totalDurationDeltaMs } : {}),
    },
  };
}

export function formatDurationDelta(deltaMs: number | undefined): string | null {
  if (deltaMs === undefined || !Number.isFinite(deltaMs)) return null;
  const rounded = Math.round(deltaMs);
  if (rounded > 0) return `+${rounded} ms`;
  if (rounded < 0) return `${rounded} ms`;
  return '0 ms';
}

export function formatDiffKindLabel(kind: RunStepDiffKind): string {
  switch (kind) {
    case 'status_changed':
      return 'Status changed';
    case 'output_changed':
      return 'Output changed';
    case 'error_changed':
      return 'Error changed';
    case 'only_in_base':
      return 'Base only';
    case 'only_in_compare':
      return 'Compare only';
    default:
      return 'Unchanged';
  }
}

export function runDiffMapsEqual(
  a: ReadonlyMap<string, RunStepDiffKind>,
  b: ReadonlyMap<string, RunStepDiffKind>,
): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false;
  }
  return true;
}

export function formatRunStepDiffOutput(step: StudioRunStep | undefined): string {
  if (!step) return 'Not executed';
  if (step.outputCleared) return 'Output cleared';
  if (step.outputTruncated && step.output === undefined) return 'Output omitted (size limit, not comparable)';
  if (step.output === undefined) return 'No output';
  try {
    return JSON.stringify(step.output, null, 2) ?? String(step.output);
  } catch {
    return String(step.output);
  }
}
