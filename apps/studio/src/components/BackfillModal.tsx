'use client';

import { useMemo, useState } from 'react';
import { MAX_BACKFILL_RUNS, toIsoInstant, type BackfillDraft, type BackfillResult } from '../lib/bulk-runs';
import { createWave5bClient } from '../lib/wave5b-api';
import { backfillFlow } from '../lib/wave5b-controllers';
import '../wave5b.css';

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
  const [flowSlug, setFlowSlug] = useState(defaultFlowSlug ?? flows[0]?.slug ?? '');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [dryRun, setDryRun] = useState(true);
  const [maxRuns, setMaxRuns] = useState(100);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<BackfillResult | null>(initialResult ?? null);

  if (!open) return null;

  const submit = async (): Promise<void> => {
    setSubmitting(true);
    setResult(null);
    const draft: BackfillDraft = { flowSlug, fromIso: toIsoInstant(from), toIso: toIsoInstant(to), dryRun, maxRuns };
    const outcome = await backfillFlow(api, draft);
    setSubmitting(false);
    if (outcome.ok) {
      setErrors({});
      setResult(outcome.result);
    } else setErrors(outcome.message ? { form: outcome.message } : outcome.errors);
  };

  return (
    <div className="w5b-modal-backdrop">
      <form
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
          <label htmlFor="w5b-backfill-from">From</label>
          <input id="w5b-backfill-from" className="w5b-input" type="datetime-local" value={from} onChange={event => setFrom(event.target.value)} />
          {errors.fromIso && <p className="w5b-error" role="alert">{errors.fromIso}</p>}
        </div>
        <div className="w5b-field">
          <label htmlFor="w5b-backfill-to">To</label>
          <input id="w5b-backfill-to" className="w5b-input" type="datetime-local" value={to} onChange={event => setTo(event.target.value)} />
          {errors.toIso && <p className="w5b-error" role="alert">{errors.toIso}</p>}
        </div>
        <div className="w5b-field">
          <label htmlFor="w5b-backfill-max">Max runs (up to {MAX_BACKFILL_RUNS})</label>
          <input id="w5b-backfill-max" className="w5b-input" type="number" min={1} max={MAX_BACKFILL_RUNS} value={maxRuns} onChange={event => setMaxRuns(Number(event.target.value))} />
          {errors.maxRuns && <p className="w5b-error" role="alert">{errors.maxRuns}</p>}
        </div>
        <div className="w5b-field w5b-field-inline">
          <input id="w5b-backfill-dry" type="checkbox" className="w5b-checkbox" checked={dryRun} onChange={event => setDryRun(event.target.checked)} />
          <label htmlFor="w5b-backfill-dry">Dry run (preview only, no runs are started)</label>
        </div>
        {errors.form && <p className="w5b-error" role="alert">{errors.form}</p>}
        {result && (
          <dl className="w5b-result" role="status">
            <dt>{result.dryRun ? 'Would start' : 'Started'}</dt>
            <dd>{result.started}</dd>
            <dt>Skipped</dt>
            <dd>{result.skipped}</dd>
            <dt>Filtered</dt>
            <dd>{result.filtered}</dd>
          </dl>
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
