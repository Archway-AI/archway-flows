import type { StudioRunStep } from './types';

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
