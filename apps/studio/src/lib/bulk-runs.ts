export interface BulkRunRow {
  id: string;
  flowSlug: string;
  status: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  errorSummary?: string;
}

export const BULK_RUN_LIMIT = 100;
export const BACKFILL_ITEM_LIMIT = 100;
export const BACKFILL_MAX_INPUT_CHARS = 2_000_000;

export const RETRYABLE_STATUSES: readonly string[] = ['failed', 'cancelled', 'timed_out'];
export const CANCELABLE_STATUSES: readonly string[] = ['pending', 'queued', 'running', 'waiting', 'waiting_approval'];

export const FLOW_SLUG_PATTERN = /^[a-z][a-z0-9-]{1,62}$/;
export const IDEMPOTENCY_PREFIX_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

export function selectByStatus(rows: readonly BulkRunRow[], selected: ReadonlySet<string>, statuses: readonly string[]): string[] {
  return rows.filter(row => selected.has(row.id) && statuses.includes(row.status.toLowerCase())).map(row => row.id);
}

export function chunkRunIds(ids: readonly string[], size = BULK_RUN_LIMIT): string[][] {
  const unique = [...new Set(ids)];
  const chunks: string[][] = [];
  for (let index = 0; index < unique.length; index += size) chunks.push(unique.slice(index, index + size));
  return chunks;
}

export function neutralizeCsvCell(value: string): string {
  return /^[\s ]*[=+\-@]/.test(value) ? `'${value}` : value;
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

export interface BulkRunResult {
  runId: string;
  ok: boolean;
  error?: string;
}

export interface BulkOutcome {
  operation: 'retry' | 'cancel';
  requested: number;
  succeeded: number;
  failed: number;
  results: BulkRunResult[];
}

export function mergeBulkOutcomes(operation: BulkOutcome['operation'], outcomes: readonly BulkOutcome[]): BulkOutcome {
  const results = outcomes.flatMap(outcome => outcome.results);
  return {
    operation,
    requested: outcomes.reduce((sum, outcome) => sum + outcome.requested, 0),
    succeeded: outcomes.reduce((sum, outcome) => sum + outcome.succeeded, 0),
    failed: outcomes.reduce((sum, outcome) => sum + outcome.failed, 0),
    results,
  };
}

export function describeBulkOutcome(outcome: BulkOutcome): string {
  const verb = outcome.operation === 'retry' ? 'Retried' : 'Canceled';
  const failed = outcome.failed > 0 ? `, ${outcome.failed} failed` : '';
  return `${verb} ${outcome.succeeded} of ${outcome.requested} run${outcome.requested === 1 ? '' : 's'}${failed}.`;
}

export interface BackfillDraft {
  flowSlug: string;
  itemsText: string;
  idempotencyPrefix: string;
  dryRun: boolean;
}

export interface BackfillRequest {
  items: Array<Record<string, unknown>>;
  idempotencyPrefix?: string;
  dryRun: boolean;
}

export interface BackfillItemResult {
  index: number;
  status: string;
  workflowId?: string;
  runId?: string;
  error?: string;
}

export interface BackfillResult {
  dryRun: boolean;
  requested: number;
  wouldStart: number;
  started: number;
  skipped: number;
  duplicates: number;
  failed: number;
  results: BackfillItemResult[];
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export type ParsedItems = { ok: true; items: Array<Record<string, unknown>> } | { ok: false; error: string };

export function parseBackfillItems(text: string): ParsedItems {
  const trimmed = text.trim();
  if (trimmed === '') return { ok: false, error: 'Paste or upload a JSON array or NDJSON with 1 to 100 items' };
  if (trimmed.length > BACKFILL_MAX_INPUT_CHARS) return { ok: false, error: 'Input is too large' };
  let values: unknown[];
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!Array.isArray(parsed)) return { ok: false, error: 'Input must be a JSON array' };
      values = parsed;
    } catch {
      return { ok: false, error: 'Input is not valid JSON' };
    }
  } else {
    values = [];
    const lines = trimmed.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!.trim();
      if (line === '') continue;
      try {
        values.push(JSON.parse(line));
      } catch {
        return { ok: false, error: `Line ${index + 1} is not valid JSON` };
      }
    }
  }
  if (values.length < 1 || values.length > BACKFILL_ITEM_LIMIT) return { ok: false, error: `Provide between 1 and ${BACKFILL_ITEM_LIMIT} items` };
  const items: Array<Record<string, unknown>> = [];
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (!isPlainObject(value)) return { ok: false, error: `Item ${index + 1} must be a JSON object` };
    items.push(value);
  }
  return { ok: true, items };
}

export function validateBackfillDraft(draft: BackfillDraft): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!FLOW_SLUG_PATTERN.test(draft.flowSlug)) errors.flowSlug = 'Select a flow';
  const prefix = draft.idempotencyPrefix.trim();
  if (prefix !== '' && !IDEMPOTENCY_PREFIX_PATTERN.test(prefix)) errors.idempotencyPrefix = 'Use 1 to 64 letters, numbers, dots, dashes or underscores';
  const parsed = parseBackfillItems(draft.itemsText);
  if (!parsed.ok) errors.items = parsed.error;
  return errors;
}

export function buildBackfillRequest(draft: BackfillDraft): BackfillRequest | null {
  const parsed = parseBackfillItems(draft.itemsText);
  if (!parsed.ok) return null;
  const prefix = draft.idempotencyPrefix.trim();
  return { items: parsed.items, ...(prefix ? { idempotencyPrefix: prefix } : {}), dryRun: draft.dryRun };
}
