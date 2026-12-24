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

export function flattenResult(value: unknown): ResultRow[] {
  const rows: ResultRow[] = [];
  const visit = (current: unknown, path: string, depth: number) => {
    if (rows.length >= MAX_ROWS) return;
    const isContainer = current !== null && typeof current === 'object';
    if (!isContainer || depth >= MAX_DEPTH) {
      rows.push({ name: path || 'Result', value: formatLeaf(current) });
      return;
    }
    const entries = Array.isArray(current)
      ? current.map((item, index) => [String(index), item] as const)
      : Object.entries(current as Record<string, unknown>);
    if (entries.length === 0) {
      rows.push({ name: path || 'Result', value: Array.isArray(current) ? 'No items' : 'Empty' });
      return;
    }
    for (const [key, item] of entries) {
      visit(item, path ? `${path}.${key}` : key, depth + 1);
      if (rows.length >= MAX_ROWS) return;
    }
  };
  visit(value, '', 0);
  return rows;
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

export function resolveSelectedEntryIndex(
  steps: readonly StudioRunStep[],
  selectedNodeId: string,
  chosenIndex: number | null,
): number | null {
  if (chosenIndex !== null && steps[chosenIndex]?.nodeId === selectedNodeId) return chosenIndex;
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
