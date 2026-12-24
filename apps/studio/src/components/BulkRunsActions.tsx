'use client';

import { useMemo, useState } from 'react';
import { CANCELABLE_STATUSES, RETRYABLE_STATUSES, describeBulkOutcome, runsToCsv, selectByStatus, type BulkRunResult, type BulkRunRow } from '../lib/bulk-runs';
import { createWave5bClient, Wave5bApiError } from '../lib/wave5b-api';
import '../wave5b.css';

export interface BulkRunsActionsProps {
  rows: readonly BulkRunRow[];
  selectedIds: ReadonlySet<string>;
  onClearSelection?: () => void;
  onCompleted?: (summary: string) => void;
  client?: ReturnType<typeof createWave5bClient>;
  onExport?: (csv: string, filename: string) => void;
}

function downloadCsv(csv: string, filename: string): void {
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

export function BulkRunsActions({ rows, selectedIds, onClearSelection, onCompleted, client, onExport }: BulkRunsActionsProps) {
  const api = useMemo(() => client ?? createWave5bClient(), [client]);
  const [busy, setBusy] = useState<'retry' | 'cancel' | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failures, setFailures] = useState<BulkRunResult[]>([]);
  const retryIds = selectByStatus(rows, selectedIds, RETRYABLE_STATUSES);
  const cancelIds = selectByStatus(rows, selectedIds, CANCELABLE_STATUSES);
  const selectedRows = rows.filter(row => selectedIds.has(row.id));

  const run = async (kind: 'retry' | 'cancel'): Promise<void> => {
    const ids = kind === 'retry' ? retryIds : cancelIds;
    if (ids.length === 0) return;
    setBusy(kind);
    setError(null);
    setFailures([]);
    try {
      const result = kind === 'retry' ? await api.bulkRetry(ids) : await api.bulkCancel(ids);
      const summary = describeBulkOutcome(result);
      setMessage(summary);
      setFailures(result.results.filter(entry => !entry.ok));
      onCompleted?.(summary);
      if (result.failed === 0) onClearSelection?.();
    } catch (caught) {
      setError(caught instanceof Wave5bApiError ? caught.message : 'Bulk action failed.');
    } finally {
      setBusy(null);
    }
  };

  const exportCsv = (): void => {
    const csv = runsToCsv(selectedRows.length > 0 ? selectedRows : rows);
    (onExport ?? downloadCsv)(csv, 'runs.csv');
  };

  return (
    <div className="w5b-toolbar" role="toolbar" aria-label="Bulk run actions">
      <span className="w5b-muted" aria-live="polite">
        {selectedIds.size} selected
      </span>
      <button type="button" className="w5b-button" disabled={retryIds.length === 0 || busy !== null} onClick={() => void run('retry')}>
        {busy === 'retry' ? 'Retrying' : `Retry failed (${retryIds.length})`}
      </button>
      <button type="button" className="w5b-button w5b-button-danger" disabled={cancelIds.length === 0 || busy !== null} onClick={() => void run('cancel')}>
        {busy === 'cancel' ? 'Canceling' : `Cancel running (${cancelIds.length})`}
      </button>
      <button type="button" className="w5b-button" disabled={rows.length === 0} onClick={exportCsv}>
        Export CSV
      </button>
      {message && (
        <span className="w5b-muted" role="status">
          {message}
        </span>
      )}
      {error && (
        <span className="w5b-error" role="alert">
          {error}
        </span>
      )}
      {failures.length > 0 && (
        <ul className="w5b-error" aria-label="Failed runs">
          {failures.map(entry => (
            <li key={entry.runId}>
              <span className="w5b-mono">{entry.runId}</span>: {entry.error ?? 'failed'}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
