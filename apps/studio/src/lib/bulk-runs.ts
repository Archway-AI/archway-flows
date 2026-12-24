export interface BulkRunRow {
  id: string;
  flowSlug: string;
  status: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  errorSummary?: string;
}

export const MAX_BACKFILL_RUNS = 500;

export const RETRYABLE_STATUSES: readonly string[] = ['failed', 'error', 'errored', 'timed_out'];
export const CANCELABLE_STATUSES: readonly string[] = ['running', 'pending', 'queued'];

export function selectByStatus(rows: readonly BulkRunRow[], selected: ReadonlySet<string>, statuses: readonly string[]): string[] {
  return rows.filter(row => selected.has(row.id) && statuses.includes(row.status.toLowerCase())).map(row => row.id);
}

export function neutralizeCsvCell(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

export function escapeCsvCell(value: unknown): string {
  const raw = value === undefined || value === null ? '' : String(value);
  const safe = neutralizeCsvCell(raw);
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function runsToCsv(rows: readonly BulkRunRow[]): string {
  const header = ['run_id', 'flow', 'status', 'started_at', 'finished_at', 'duration_ms', 'error'];
  const lines = [header.join(',')];
  for (const row of rows) {
    lines.push(
      [row.id, row.flowSlug, row.status, row.startedAt, row.finishedAt, row.durationMs, row.errorSummary].map(escapeCsvCell).join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}

export interface BackfillDraft {
  flowSlug: string;
  fromIso: string;
  toIso: string;
  dryRun: boolean;
  maxRuns: number;
}

export function validateBackfillDraft(draft: BackfillDraft): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(draft.flowSlug) || draft.flowSlug.includes('..')) errors.flowSlug = 'Select a flow';
  const from = Date.parse(draft.fromIso);
  const to = Date.parse(draft.toIso);
  if (!draft.fromIso || Number.isNaN(from)) errors.fromIso = 'Enter a valid start date';
  if (!draft.toIso || Number.isNaN(to)) errors.toIso = 'Enter a valid end date';
  if (!errors.fromIso && !errors.toIso && from >= to) errors.toIso = 'End must be after start';
  if (!Number.isInteger(draft.maxRuns) || draft.maxRuns < 1 || draft.maxRuns > MAX_BACKFILL_RUNS) {
    errors.maxRuns = `Max runs must be between 1 and ${MAX_BACKFILL_RUNS}`;
  }
  return errors;
}

export interface BackfillResult {
  started: number;
  skipped: number;
  filtered: number;
  dryRun: boolean;
}

export function toIsoInstant(localValue: string): string {
  const parsed = new Date(localValue);
  return Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString();
}
