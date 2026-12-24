'use client';

import { useMemo, useState, type ChangeEvent } from 'react';
import { BACKFILL_ITEM_LIMIT, BACKFILL_MAX_INPUT_CHARS, type BackfillDraft, type BackfillResult } from '../lib/bulk-runs';
import { createWave5bClient } from '../lib/wave5b-api';
import { backfillFlow } from '../lib/wave5b-controllers';
import '../wave5b.css';
import { useDialogFocus } from './useDialogFocus';

export interface BackfillModalProps {
  open: boolean;
  flows: ReadonlyArray<{ slug: string; title?: string }>;
  onClose: () => void;
  defaultFlowSlug?: string;
  client?: ReturnType<typeof createWave5bClient>;
  initialResult?: BackfillResult;
}

export function BackfillModal({ open, flows, onClose, defaultFlowSlug, client, initialResult }: BackfillModalProps) {
  const api = useMemo(() => client ?? createWave5bClient(), [client]);
  const dialogRef = useDialogFocus<HTMLFormElement>(open, onClose);
  const [flowSlug, setFlowSlug] = useState(defaultFlowSlug ?? flows[0]?.slug ?? '');
  const [itemsText, setItemsText] = useState('');
  const [idempotencyPrefix, setIdempotencyPrefix] = useState('');
  const [dryRun, setDryRun] = useState(true);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<BackfillResult | null>(initialResult ?? null);

  if (!open) return null;

  const submit = async (): Promise<void> => {
    setSubmitting(true);
    setResult(null);
    const draft: BackfillDraft = { flowSlug, itemsText, idempotencyPrefix, dryRun };
    const outcome = await backfillFlow(api, draft);
    setSubmitting(false);
    if (outcome.ok) {
      setErrors({});
      setResult(outcome.result);
    } else setErrors(outcome.message ? { form: outcome.message } : outcome.errors);
  };

  const loadFile = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > BACKFILL_MAX_INPUT_CHARS) {
      setErrors({ items: 'File is too large' });
      return;
    }
    setItemsText(await file.text());
    setErrors({});
  };

  const failed = result?.results.filter(entry => entry.error || entry.status === 'invalid' || entry.status === 'quota_exceeded') ?? [];

  return (
    <div className="w5b-modal-backdrop">
      <form
        ref={dialogRef}
        className="w5b-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Historical backfill"
        noValidate
        onSubmit={event => {
          event.preventDefault();
          void submit();
        }}
      >
        <h2 className="w5b-card-title">Historical backfill</h2>
        <div className="w5b-field">
          <label htmlFor="w5b-backfill-flow">Flow</label>
          <select id="w5b-backfill-flow" className="w5b-input" value={flowSlug} onChange={event => setFlowSlug(event.target.value)}>
            {flows.map(flow => (
              <option key={flow.slug} value={flow.slug}>
                {flow.title ?? flow.slug}
              </option>
            ))}
          </select>
          {errors.flowSlug && <p className="w5b-error" role="alert">{errors.flowSlug}</p>}
        </div>
        <div className="w5b-field">
          <label htmlFor="w5b-backfill-items">Items (JSON array or NDJSON, 1 to {BACKFILL_ITEM_LIMIT} objects)</label>
          <textarea
            id="w5b-backfill-items"
            className="w5b-input w5b-mono"
            rows={8}
            spellCheck={false}
            value={itemsText}
            onChange={event => setItemsText(event.target.value)}
            aria-invalid={Boolean(errors.items)}
          />
          {errors.items && <p className="w5b-error" role="alert">{errors.items}</p>}
        </div>
        <div className="w5b-field">
          <label htmlFor="w5b-backfill-file">Or upload a .json / .ndjson file</label>
          <input id="w5b-backfill-file" className="w5b-input" type="file" accept=".json,.ndjson,.jsonl,application/json" onChange={event => void loadFile(event)} />
        </div>
        <div className="w5b-field">
          <label htmlFor="w5b-backfill-prefix">Idempotency prefix (optional)</label>
          <input
            id="w5b-backfill-prefix"
            className="w5b-input w5b-mono"
            maxLength={64}
            autoComplete="off"
            spellCheck={false}
            placeholder="backfill"
            value={idempotencyPrefix}
            onChange={event => setIdempotencyPrefix(event.target.value)}
            aria-invalid={Boolean(errors.idempotencyPrefix)}
          />
          {errors.idempotencyPrefix && <p className="w5b-error" role="alert">{errors.idempotencyPrefix}</p>}
        </div>
        <div className="w5b-field w5b-field-inline">
          <input id="w5b-backfill-dry" type="checkbox" className="w5b-checkbox" checked={dryRun} onChange={event => setDryRun(event.target.checked)} />
          <label htmlFor="w5b-backfill-dry">Dry run (preview only, no runs are started)</label>
        </div>
        {errors.form && <p className="w5b-error" role="alert">{errors.form}</p>}
        {result && (
          <>
            <dl className="w5b-result" role="status">
              <dt>Requested</dt>
              <dd>{result.requested}</dd>
              <dt>{result.dryRun ? 'Would start' : 'Started'}</dt>
              <dd>{result.dryRun ? result.wouldStart : result.started}</dd>
              <dt>Duplicates</dt>
              <dd>{result.duplicates}</dd>
              <dt>Skipped</dt>
              <dd>{result.skipped}</dd>
              <dt>Failed</dt>
              <dd>{result.failed}</dd>
            </dl>
            {failed.length > 0 && (
              <ul className="w5b-error" aria-label="Failed items">
                {failed.map(entry => (
                  <li key={entry.index}>
                    Item {entry.index + 1}: {entry.error ?? entry.status}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
        <div className="w5b-actions">
          <button type="submit" className="w5b-button w5b-button-primary" disabled={submitting || flows.length === 0}>
            {submitting ? 'Working' : dryRun ? 'Preview backfill' : 'Start backfill'}
          </button>
          <button type="button" className="w5b-button" onClick={onClose}>
            Close
          </button>
        </div>
      </form>
    </div>
  );
}
