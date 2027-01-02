import type {
  SimulationExecutionKind,
  StudioRun,
  StudioRunStep,
  StudioSimulationProvenanceSummary,
} from './types';

export interface ResultRow {
  readonly name: string;
  readonly value: string;
}

const MAX_ROWS = 200;
const MAX_DEPTH = 4;

function formatLeaf(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export interface FlattenedResult {
  readonly rows: ResultRow[];
  readonly truncated: boolean;
  readonly totalCount: number;
}

export function flattenResultRows(value: unknown): FlattenedResult {
  const rows: ResultRow[] = [];
  let totalCount = 0;
  const add = (name: string, text: string) => {
    totalCount += 1;
    if (rows.length < MAX_ROWS) rows.push({ name, value: text });
  };
  const visit = (current: unknown, path: string, depth: number) => {
    const isContainer = current !== null && typeof current === 'object';
    if (!isContainer || depth >= MAX_DEPTH) {
      add(path || 'Result', formatLeaf(current));
      return;
    }
    const entries = Array.isArray(current)
      ? current.map((item, index) => [String(index), item] as const)
      : Object.entries(current as Record<string, unknown>);
    if (entries.length === 0) {
      add(path || 'Result', Array.isArray(current) ? 'No items' : 'Empty');
      return;
    }
    for (const [key, item] of entries) visit(item, path ? `${path}.${key}` : key, depth + 1);
  };
  visit(value, '', 0);
  return { rows, truncated: totalCount > rows.length, totalCount };
}

export function flattenResult(value: unknown): ResultRow[] {
  return flattenResultRows(value).rows;
}

export function truncationNotice(result: FlattenedResult): string | null {
  if (!result.truncated) return null;
  return `Showing first ${result.rows.length} of ${result.totalCount} fields. Switch to JSON to see everything.`;
}

const STEP_WORDS: Record<string, string> = {
  succeeded: 'Done',
  failed: 'Failed',
  cancelled: 'Canceled',
  skipped: 'Skipped',
  waiting_approval: 'Waiting',
  waiting: 'Waiting',
  running: 'Running',
  pending: 'Starting',
};

export function stepStateWord(status: string): string {
  return STEP_WORDS[status] ?? status.replaceAll('_', ' ');
}

export type DryRunStepProvenance =
  | 'executed'
  | 'simulated'
  | 'pinned'
  | 'suppressed'
  | 'skipped'
  | 'inconclusive';

export interface DryRunExecutionKindInfo {
  readonly kind: SimulationExecutionKind;
  readonly label: 'Executed' | 'Simulated' | 'Pinned' | 'Suppressed' | 'Skipped';
  readonly description: string;
  readonly tone: 'ok' | 'info' | 'warn' | 'idle';
}

export interface DryRunProvenanceInfo {
  readonly kind: DryRunStepProvenance;
  readonly executionKind: SimulationExecutionKind;
  readonly inconclusive: boolean;
  readonly label: 'Executed' | 'Simulated' | 'Pinned' | 'Suppressed' | 'Skipped' | 'Inconclusive';
  readonly description: string;
  readonly tone: 'ok' | 'info' | 'warn' | 'idle';
  readonly missingFixtures?: readonly string[];
}

export interface DryRunProvenanceCounts {
  readonly executed: number;
  readonly simulated: number;
  readonly pinned: number;
  readonly suppressed: number;
  readonly skipped: number;
  readonly inconclusive?: number;
}

export type DryRunStepProvenanceInput = Pick<
  StudioRunStep,
  | 'status'
  | 'type'
  | 'usedPinData'
  | 'skippedWrite'
  | 'paused'
  | 'simulated'
  | 'output'
  | 'executionKind'
  | 'inconclusive'
  | 'dependsOnSyntheticSteps'
  | 'missingFixtures'
> & {
  readonly nodeId?: string;
  readonly execution_kind?: SimulationExecutionKind | string;
  readonly depends_on_synthetic_steps?: readonly string[];
  readonly missing_fixtures?: readonly string[];
};

export type DryRunProvenanceRunContext = Pick<
  StudioRun,
  | 'status'
  | 'errorSummary'
  | 'executedExternalWrites'
  | 'liveProviderVerified'
  | 'simulatedDecisionPathVerified'
  | 'requiredFixtures'
  | 'provenanceSummary'
  | 'pinWarnings'
  | 'steps'
>;

const SIMULATION_EXECUTION_KINDS: ReadonlySet<string> = new Set<SimulationExecutionKind>([
  'executed',
  'simulated',
  'pinned',
  'suppressed',
  'skipped',
]);

const SIMULATED_STEP_TYPES = new Set([
  'query',
  'refresh_entity',
  'connect_tool',
  'http_request',
  'file_transform',
  'wait',
  'hold_until',
  'llm',
  'agent',
  'agent_loop',
]);

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseSimulationExecutionKind(value: unknown): SimulationExecutionKind | undefined {
  return typeof value === 'string' && SIMULATION_EXECUTION_KINDS.has(value)
    ? (value as SimulationExecutionKind)
    : undefined;
}

export function parseUniqueStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export function mergeUniqueStringArrays(
  ...lists: ReadonlyArray<readonly string[] | undefined | null>
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    if (!list) continue;
    for (const item of list) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

function parseNonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function parseBucketCount(value: unknown): number | undefined {
  const int = parseNonNegativeInt(value);
  if (int !== undefined) return int;
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).length;
  }
  return undefined;
}

export function normalizeSimulationStepPayload(
  raw: unknown,
  inconclusiveNodeIds?: ReadonlySet<string>,
): StudioRunStep {
  const rec = isRecordObject(raw) ? raw : {};
  const nodeId =
    typeof rec.nodeId === 'string'
      ? rec.nodeId
      : typeof rec.node_id === 'string'
        ? rec.node_id
        : '';
  const type = typeof rec.type === 'string' ? rec.type : undefined;
  const status = typeof rec.status === 'string' ? rec.status : 'unknown';
  const error = typeof rec.error === 'string' ? rec.error : undefined;
  const rawDuration = rec.durationMs ?? rec.duration_ms;
  const durationMs =
    typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration >= 0
      ? rawDuration
      : undefined;
  const rawUsedPin = rec.usedPinData ?? rec.used_pin_data;
  const usedPinData = typeof rawUsedPin === 'boolean' ? rawUsedPin : undefined;
  const rawSkippedWrite = rec.skippedWrite ?? rec.skipped_write;
  const skippedWrite = typeof rawSkippedWrite === 'boolean' ? rawSkippedWrite : undefined;
  const paused = rec.paused === true ? true : undefined;
  const simulated = typeof rec.simulated === 'boolean' ? rec.simulated : undefined;
  const executionKind = parseSimulationExecutionKind(rec.executionKind ?? rec.execution_kind);
  const dependsOnSyntheticSteps = parseUniqueStringArray(
    rec.dependsOnSyntheticSteps ?? rec.depends_on_synthetic_steps,
  );
  const missingFixtures = parseUniqueStringArray(rec.missingFixtures ?? rec.missing_fixtures);
  const hasSyntheticDeps = Boolean(dependsOnSyntheticSteps && dependsOnSyntheticSteps.length > 0);
  const hasMissingFixtures = Boolean(missingFixtures && missingFixtures.length > 0);
  const markedBySummary = Boolean(nodeId && inconclusiveNodeIds?.has(nodeId));
  const inconclusive =
    rec.inconclusive === true || markedBySummary || hasSyntheticDeps || hasMissingFixtures
      ? true
      : rec.inconclusive === false
        ? false
        : undefined;

  return {
    nodeId,
    ...(type !== undefined ? { type } : {}),
    status,
    ...(Object.hasOwn(rec, 'output') ? { output: rec.output } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(usedPinData !== undefined ? { usedPinData } : {}),
    ...(skippedWrite !== undefined ? { skippedWrite } : {}),
    ...(paused !== undefined ? { paused } : {}),
    ...(simulated !== undefined ? { simulated } : {}),
    ...(executionKind !== undefined ? { executionKind } : {}),
    ...(inconclusive !== undefined ? { inconclusive } : {}),
    ...(hasSyntheticDeps ? { dependsOnSyntheticSteps } : {}),
    ...(hasMissingFixtures ? { missingFixtures } : {}),
  };
}

export interface NormalizedSimulationPayloadMetadata {
  readonly steps: StudioRunStep[];
  readonly executedExternalWrites?: number;
  readonly liveProviderVerified?: boolean;
  readonly simulatedDecisionPathVerified?: boolean;
  readonly requiredFixtures?: string[];
  readonly provenanceSummary?: StudioSimulationProvenanceSummary;
  readonly pinWarnings?: string[];
}

export function normalizeSimulationPayload(raw: unknown): NormalizedSimulationPayloadMetadata {
  const rec = isRecordObject(raw) ? raw : {};
  const rawSnakeSummary = isRecordObject(rec.provenance_summary) ? rec.provenance_summary : null;
  const rawCamelSummary = isRecordObject(rec.provenanceSummary) ? rec.provenanceSummary : null;
  const rawSteps = Array.isArray(rec.steps)
    ? rec.steps
    : Array.isArray(rec.trace)
      ? rec.trace
      : [];

  const summaryInconclusive = mergeUniqueStringArrays(
    parseUniqueStringArray(rawSnakeSummary?.inconclusive),
    parseUniqueStringArray(rawCamelSummary?.inconclusive),
    parseUniqueStringArray(rec.inconclusive),
  );
  const summaryInconclusiveSet = new Set(summaryInconclusive);
  const steps = rawSteps.map(step => normalizeSimulationStepPayload(step, summaryInconclusiveSet));

  const executedExternalWrites =
    parseNonNegativeInt(rec.executedExternalWrites) ??
    parseNonNegativeInt(rec.executed_external_writes) ??
    parseNonNegativeInt(rawSnakeSummary?.executed_external_writes) ??
    parseNonNegativeInt(rawSnakeSummary?.executedExternalWrites) ??
    parseNonNegativeInt(rawCamelSummary?.executedExternalWrites) ??
    parseNonNegativeInt(rawCamelSummary?.executed_external_writes);

  const rawLive = rec.liveProviderVerified ?? rec.live_provider_verified;
  const liveProviderVerified = typeof rawLive === 'boolean' ? rawLive : undefined;
  const rawDecision = rec.simulatedDecisionPathVerified ?? rec.simulated_decision_path_verified;
  const simulatedDecisionPathVerified = typeof rawDecision === 'boolean' ? rawDecision : undefined;

  const explicitRequiredFixtures = parseUniqueStringArray(
    rec.requiredFixtures ?? rec.required_fixtures,
  );
  const summaryMissingFixtures = mergeUniqueStringArrays(
    parseUniqueStringArray(rawSnakeSummary?.missingFixtures ?? rawSnakeSummary?.missing_fixtures),
    parseUniqueStringArray(rawCamelSummary?.missingFixtures ?? rawCamelSummary?.missing_fixtures),
    parseUniqueStringArray(rec.missingFixtures ?? rec.missing_fixtures),
  );

  const allInconclusive = mergeUniqueStringArrays(
    summaryInconclusive,
    steps.filter(step => step.inconclusive === true && step.nodeId).map(step => step.nodeId),
  );

  let provenanceSummary: StudioSimulationProvenanceSummary | undefined;
  if (rawSnakeSummary || rawCamelSummary || allInconclusive.length > 0 || summaryMissingFixtures.length > 0) {
    const countOf = (key: SimulationExecutionKind): number =>
      parseNonNegativeInt(rawSnakeSummary?.[key]) ??
      parseNonNegativeInt(rawCamelSummary?.[key]) ??
      parseBucketCount(rawCamelSummary?.[key]) ??
      parseBucketCount(rawSnakeSummary?.[key]) ??
      steps.filter(
        step =>
          step.status !== 'failed' &&
          step.status !== 'cancelled' &&
          resolveAuthoritativeExecutionKind(step) === key,
      ).length;

    const summaryWrites =
      parseNonNegativeInt(rawSnakeSummary?.executed_external_writes) ??
      parseNonNegativeInt(rawSnakeSummary?.executedExternalWrites) ??
      parseNonNegativeInt(rawCamelSummary?.executedExternalWrites) ??
      parseNonNegativeInt(rawCamelSummary?.executed_external_writes) ??
      executedExternalWrites ??
      0;

    provenanceSummary = {
      executed: countOf('executed'),
      simulated: countOf('simulated'),
      pinned: countOf('pinned'),
      suppressed: countOf('suppressed'),
      skipped: countOf('skipped'),
      executedExternalWrites: summaryWrites,
      inconclusive: allInconclusive,
      ...(summaryMissingFixtures.length > 0 ? { missingFixtures: summaryMissingFixtures } : {}),
    };
  }

  const requiredFixtures =
    explicitRequiredFixtures !== undefined
      ? explicitRequiredFixtures
      : summaryMissingFixtures.length > 0
        ? summaryMissingFixtures
        : undefined;

  const pinWarnings = parseUniqueStringArray(rec.pinWarnings ?? rec.pin_warnings);

  return {
    steps,
    ...(executedExternalWrites !== undefined ? { executedExternalWrites } : {}),
    ...(liveProviderVerified !== undefined ? { liveProviderVerified } : {}),
    ...(simulatedDecisionPathVerified !== undefined ? { simulatedDecisionPathVerified } : {}),
    ...(requiredFixtures !== undefined ? { requiredFixtures } : {}),
    ...(provenanceSummary !== undefined ? { provenanceSummary } : {}),
    ...(pinWarnings && pinWarnings.length > 0 ? { pinWarnings } : {}),
  };
}

export function describeDryRunExecutionKind(kind: SimulationExecutionKind): DryRunExecutionKindInfo {
  switch (kind) {
    case 'pinned':
      return {
        kind: 'pinned',
        label: 'Pinned',
        description: 'Used saved pinData fixture instead of running live.',
        tone: 'info',
      };
    case 'skipped':
      return {
        kind: 'skipped',
        label: 'Skipped',
        description: 'Skipped because the step is in draft mode or was not reached.',
        tone: 'idle',
      };
    case 'suppressed':
      return {
        kind: 'suppressed',
        label: 'Suppressed',
        description: 'External write or approval was safely suppressed in dry run.',
        tone: 'warn',
      };
    case 'simulated':
      return {
        kind: 'simulated',
        label: 'Simulated',
        description: 'Returned synthetic connector or timer output without live I/O.',
        tone: 'info',
      };
    case 'executed':
      return {
        kind: 'executed',
        label: 'Executed',
        description: 'Ran locally in the deterministic workflow kernel.',
        tone: 'ok',
      };
  }
}

export function getStepMissingFixtures(step: DryRunStepProvenanceInput): string[] {
  return mergeUniqueStringArrays(
    step.missingFixtures,
    step.missing_fixtures,
    step.dependsOnSyntheticSteps,
    step.depends_on_synthetic_steps,
  );
}

export function isStepInconclusive(
  step: DryRunStepProvenanceInput,
  run?: Pick<StudioRun, 'provenanceSummary'> | null,
): boolean {
  if (step.inconclusive === true) return true;
  if (
    typeof step.nodeId === 'string' &&
    step.nodeId.length > 0 &&
    Boolean(run?.provenanceSummary?.inconclusive.includes(step.nodeId))
  ) {
    return true;
  }
  return getStepMissingFixtures(step).length > 0;
}

export function resolveAuthoritativeExecutionKind(
  step: DryRunStepProvenanceInput,
): SimulationExecutionKind {
  const authoritative = parseSimulationExecutionKind(step.executionKind ?? step.execution_kind);
  if (authoritative !== undefined) {
    return authoritative;
  }
  if (step.usedPinData === true) {
    return 'pinned';
  }
  const output = isRecordObject(step.output) ? step.output : null;
  if (
    step.status === 'skipped' ||
    step.status === 'not_reached' ||
    output?.skipped === true ||
    output?.runMode === 'draft'
  ) {
    return 'skipped';
  }
  if (
    step.skippedWrite === true ||
    step.paused === true ||
    output?.skippedWrite === true ||
    output?.paused === true ||
    output?.pendingApproval === true ||
    step.type === 'approval'
  ) {
    return 'suppressed';
  }
  if (
    step.simulated === true ||
    output?.simulated === true ||
    (output?.dryRun === true && typeof step.type === 'string' && SIMULATED_STEP_TYPES.has(step.type))
  ) {
    return 'simulated';
  }
  return 'executed';
}

export function classifyDryRunStepProvenance(
  step: DryRunStepProvenanceInput,
  run?: Pick<StudioRun, 'provenanceSummary'> | null,
): DryRunProvenanceInfo {
  const executionKind = resolveAuthoritativeExecutionKind(step);
  const inconclusive = isStepInconclusive(step, run);
  const missingFixtures = getStepMissingFixtures(step);

  if (inconclusive) {
    const description =
      missingFixtures.length > 0
        ? `Depended on synthetic upstream output (${missingFixtures.join(', ')}). Pin a fixture to verify this path.`
        : 'Depended on synthetic upstream output. Pin upstream fixtures to verify this decision path.';
    return {
      kind: 'inconclusive',
      executionKind,
      inconclusive: true,
      label: 'Inconclusive',
      description,
      tone: 'warn',
      ...(missingFixtures.length > 0 ? { missingFixtures } : {}),
    };
  }

  const info = describeDryRunExecutionKind(executionKind);
  return {
    kind: executionKind,
    executionKind,
    inconclusive: false,
    label: info.label,
    description: info.description,
    tone: info.tone,
  };
}

export function getInconclusiveStepIds(
  run: Pick<StudioRun, 'provenanceSummary' | 'steps'> | null | undefined,
): string[] {
  if (!run) return [];
  const fromSteps = (run.steps ?? [])
    .filter(step => isStepInconclusive(step, run) && Boolean(step.nodeId))
    .map(step => step.nodeId);
  return mergeUniqueStringArrays(run.provenanceSummary?.inconclusive, fromSteps);
}

export function getRequiredFixtures(
  run: Pick<StudioRun, 'requiredFixtures' | 'provenanceSummary' | 'steps'> | null | undefined,
): string[] {
  if (!run) return [];
  const fromSteps: string[] = [];
  for (const step of run.steps ?? []) {
    fromSteps.push(...getStepMissingFixtures(step));
  }
  return mergeUniqueStringArrays(
    run.requiredFixtures,
    run.provenanceSummary?.missingFixtures,
    fromSteps,
  );
}

export function hasUnverifiedDecisionPath(
  run: DryRunProvenanceRunContext | null | undefined,
): boolean {
  if (!run) return false;
  if (run.simulatedDecisionPathVerified === false) return true;
  if (getInconclusiveStepIds(run).length > 0) return true;
  if (getRequiredFixtures(run).length > 0) return true;
  return false;
}

export function isDecisionPathVerified(
  run: DryRunProvenanceRunContext | null | undefined,
): boolean {
  if (!run) return false;
  if (run.simulatedDecisionPathVerified !== true) return false;
  if (run.status !== 'succeeded') return false;
  if (run.errorSummary) return false;
  if (run.executedExternalWrites !== undefined && run.executedExternalWrites !== 0) return false;
  if (getInconclusiveStepIds(run).length > 0) return false;
  if (getRequiredFixtures(run).length > 0) return false;
  if (Array.isArray(run.pinWarnings) && run.pinWarnings.length > 0) return false;
  return true;
}

export function summarizeDryRunProvenance(
  steps: readonly DryRunStepProvenanceInput[],
  notReachedCount = 0,
  run?: Pick<StudioRun, 'provenanceSummary'> | null,
): DryRunProvenanceCounts {
  let executed = 0;
  let simulated = 0;
  let pinned = 0;
  let suppressed = 0;
  let skipped = Math.max(0, notReachedCount);
  let inconclusive = 0;

  for (const step of steps) {
    if (step.status === 'failed' || step.status === 'cancelled') continue;
    const { kind } = classifyDryRunStepProvenance(step, run);
    if (kind === 'inconclusive') inconclusive += 1;
    else if (kind === 'executed') executed += 1;
    else if (kind === 'simulated') simulated += 1;
    else if (kind === 'pinned') pinned += 1;
    else if (kind === 'suppressed') suppressed += 1;
    else skipped += 1;
  }

  return {
    executed,
    simulated,
    pinned,
    suppressed,
    skipped,
    ...(inconclusive > 0 ? { inconclusive } : {}),
  };
}

export function formatDryRunProvenanceSummary(counts: DryRunProvenanceCounts): string {
  const parts: string[] = [];
  if (counts.executed > 0) parts.push(`${counts.executed} executed`);
  if (counts.simulated > 0) parts.push(`${counts.simulated} simulated`);
  if (counts.pinned > 0) parts.push(`${counts.pinned} pinned`);
  if (counts.suppressed > 0) parts.push(`${counts.suppressed} suppressed`);
  if (counts.inconclusive && counts.inconclusive > 0) parts.push(`${counts.inconclusive} inconclusive`);
  if (counts.skipped > 0) parts.push(`${counts.skipped} skipped`);
  return parts.join(' · ');
}

export type StepOwner = (nodeId: string) => string;

const selfOwner: StepOwner = nodeId => nodeId;

export function resolveSelectedEntryIndex(
  steps: readonly StudioRunStep[],
  selectedNodeId: string,
  chosenIndex: number | null,
  ownerOf: StepOwner = selfOwner,
): number | null {
  const chosen = chosenIndex === null ? undefined : steps[chosenIndex];
  if (chosenIndex !== null && chosen && (chosen.nodeId === selectedNodeId || ownerOf(chosen.nodeId) === selectedNodeId)) return chosenIndex;
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    if (steps[index]!.nodeId === selectedNodeId) return index;
  }
  return null;
}

export type TestDataChoice =
  | { readonly kind: 'sample' }
  | { readonly kind: 'recent'; readonly id: string; readonly label: string; readonly payload: Record<string, unknown> };

export function testDataLabel(choice: TestDataChoice): string {
  return choice.kind === 'sample' ? 'Test data: sample event' : `Test data: ${choice.label}`;
}

export function rememberRecentEvent(
  recent: readonly Extract<TestDataChoice, { kind: 'recent' }>[],
  payload: Record<string, unknown>,
  at: Date,
  limit = 5,
): Extract<TestDataChoice, { kind: 'recent' }>[] {
  const serialized = JSON.stringify(payload);
  const kept = recent.filter(entry => JSON.stringify(entry.payload) !== serialized);
  const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return [{ kind: 'recent' as const, id: `${at.getTime()}`, label: `your data from ${time}`, payload }, ...kept].slice(0, limit);
}

export function loopPassLabel(
  steps: readonly StudioRunStep[],
  index: number,
  ownerOf: StepOwner = selfOwner,
): string | null {
  const step = steps[index];
  if (!step) return null;
  let total = 0;
  let pass = 0;
  steps.forEach((entry, position) => {
    if (entry.nodeId !== step.nodeId) return;
    total += 1;
    if (position <= index) pass += 1;
  });
  if (ownerOf(step.nodeId) === step.nodeId && total < 2) return null;
  return `Pass ${pass} of ${total}`;
}

export type ExternalEffect = 'performed' | 'unknown';

export function externalEffectOf(run: { readonly executedExternalWrites?: number | undefined }): ExternalEffect | null {
  if (run.executedExternalWrites === 0) return null;
  return run.executedExternalWrites === undefined ? 'unknown' : 'performed';
}

export function externalEffectMessage(effect: ExternalEffect, count?: number): string {
  if (effect === 'performed') {
    return `This test did something outside Archway${count && count > 0 ? ` (${count} ${count === 1 ? 'action' : 'actions'} ran for real)` : ''}. Check the services it touched.`;
  }
  return 'This test may have done something outside Archway. It could not be confirmed that nothing was sent or changed.';
}

export function stepsNotReached(
  nodeIds: readonly string[],
  steps: readonly StudioRunStep[],
  ownerOf: StepOwner = selfOwner,
): string[] {
  if (steps.length === 0) return [];
  const ran = new Set(steps.map(step => ownerOf(step.nodeId)));
  for (const step of steps) ran.add(step.nodeId);
  return nodeIds.filter(id => !ran.has(id));
}

export function stepDurationLabel(durationMs: number | undefined): string | null {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return null;
  if (durationMs < 1000) return `${Math.round(durationMs)} ms`;
  return `${(durationMs / 1000).toFixed(durationMs < 10000 ? 1 : 0)} s`;
}

export interface TestResultSelection {
  readonly selectedNodeId: string;
  readonly index: number;
  readonly panelTab: 'results';
  readonly focusNodeId: string;
}

export function selectTestResult(input: { readonly nodeId: string; readonly index: number; readonly owner?: StepOwner }): TestResultSelection {
  const owner = (input.owner ?? selfOwner)(input.nodeId);
  return { selectedNodeId: owner, index: input.index, panelTab: 'results', focusNodeId: owner };
}
