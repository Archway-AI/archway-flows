'use client';

import {
  AlertTriangle,
  CheckCircle2,
  Clock3,
  ExternalLink,
  Play,
  RotateCcw,
  XCircle,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { buildActionLedgerUrl, ReplayConflictError } from '../lib/api-client';
import type { StudioDataSource, StudioRun, StudioRunStep } from '../lib/types';

interface RunInspectorProps {
  dataSource: StudioDataSource;
  flowSlug: string;
  runId?: string;
  selectedNodeId?: string;
  refreshToken?: number;
  onRunChange: (runId: string) => void;
  onNodeChange: (nodeId: string) => void;
  onStepsLoaded?: (steps: StudioRunStep[]) => void;
  onRunDrySimulation?: () => void;
  actionLedgerUrl?: string;
}

interface DiffLine {
  kind: 'same' | 'removed' | 'added';
  text: string;
}

function buildJsonDiff(input: unknown, output: unknown): DiffLine[] {
  const before = JSON.stringify(input ?? null, null, 2).split('\n');
  const after = JSON.stringify(output ?? null, null, 2).split('\n');
  const afterSet = new Set(after);
  const beforeSet = new Set(before);
  const lines: DiffLine[] = [];
  for (const line of before) {
    lines.push({ kind: afterSet.has(line) ? 'same' : 'removed', text: line });
  }
  for (const line of after) {
    if (!beforeSet.has(line)) {
      lines.push({ kind: 'added', text: line });
    }
  }
  return lines;
}

export function RunInspector({
  dataSource,
  flowSlug,
  runId,
  selectedNodeId,
  refreshToken = 0,
  onRunChange,
  onNodeChange,
  onStepsLoaded,
  onRunDrySimulation,
  actionLedgerUrl,
}: RunInspectorProps) {
  const [runs, setRuns] = useState<StudioRun[]>([]);
  const [steps, setSteps] = useState<StudioRunStep[]>([]);
  const [selectedStepNode, setSelectedStepNode] = useState('');
  const [viewMode, setViewMode] = useState<'io' | 'diff'>('io');
  const [loading, setLoading] = useState(true);
  const [replaying, setReplaying] = useState(false);
  const [replayNotice, setReplayNotice] = useState('');
  const [error, setError] = useState('');
  const [blocked, setBlocked] = useState<string[]>([]);
  const [confirmOverride, setConfirmOverride] = useState(false);
  const [revision, setRevision] = useState(0);
  const overrideButtonRef = useRef<HTMLButtonElement>(null);
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const onRunChangeRef = useRef(onRunChange);
  const onStepsLoadedRef = useRef(onStepsLoaded);
  onRunChangeRef.current = onRunChange;
  onStepsLoadedRef.current = onStepsLoaded;

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError('');
    setBlocked([]);
    setConfirmOverride(false);
    Promise.all([
      dataSource.listRuns({ flow: flowSlug }),
      runId ? dataSource.getRunSteps(runId) : Promise.resolve([]),
    ])
      .then(([list, detail]) => {
        if (!live) return;
        setRuns(list);
        setSteps(detail);
        onStepsLoadedRef.current?.(detail);
        if (!runId && list[0]) {
          onRunChangeRef.current(list[0].id);
        }
        setSelectedStepNode(current => {
          if (current && detail.some(step => step.nodeId === current)) {
            return current;
          }
          return detail[0]?.nodeId ?? '';
        });
      })
      .catch((reason: unknown) => {
        if (live) {
          setError(reason instanceof Error ? reason.message : 'Unable to load runs');
        }
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [dataSource, flowSlug, runId, revision, refreshToken]);

  useEffect(() => {
    if (selectedNodeId && steps.some(step => step.nodeId === selectedNodeId)) {
      setSelectedStepNode(selectedNodeId);
    }
  }, [selectedNodeId, steps]);

  useEffect(() => {
    if (!confirmOverride) return;
    cancelButtonRef.current?.focus();
    const trigger = overrideButtonRef.current;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Tab') {
        const buttons = [...(dialogRef.current?.querySelectorAll<HTMLElement>('a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])') ?? [])];
        if (!buttons.length) { event.preventDefault(); return; }
        const first = buttons[0]!; const last = buttons[buttons.length - 1]!;
        if (event.shiftKey && (document.activeElement === first || !dialogRef.current?.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && (document.activeElement === last || !dialogRef.current?.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setConfirmOverride(false);
      }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      trigger?.focus();
    };
  }, [confirmOverride]);

  const activeRun = runs.find(item => item.id === runId);
  const step = steps.find(entry => entry.nodeId === selectedStepNode);
  const diffLines = useMemo(
    () => (step ? buildJsonDiff(step.input, step.output) : []),
    [step],
  );
  const ledgerHref =
    step?.actionId && actionLedgerUrl
      ? buildActionLedgerUrl(actionLedgerUrl, step.actionId)
      : null;

  async function replay(overridePolicy: boolean) {
    if (!runId || !selectedStepNode) return;
    setError('');
    setReplayNotice('');
    setReplaying(true);
    try {
      await dataSource.replayRun(runId, selectedStepNode, overridePolicy);
      setBlocked([]);
      setConfirmOverride(false);
      setReplayNotice(`Replay queued from ${selectedStepNode}.`);
      setRevision(value => value + 1);
    } catch (reason) {
      if (reason instanceof ReplayConflictError) {
        setBlocked(reason.blockedNodes);
        setConfirmOverride(false);
      } else {
        setError(reason instanceof Error ? reason.message : 'Replay failed');
      }
    } finally {
      setReplaying(false);
    }
  }

  if (loading) {
    return (
      <aside className="studio-inspector studio-panel" aria-busy="true" aria-label="Loading run trace">
        <div className="studio-panel-header">
          <h2>Run trace</h2>
        </div>
        <div className="studio-inspector-section">
          <div className="studio-skeleton" />
          <div className="studio-skeleton" />
          <div className="studio-skeleton" />
        </div>
      </aside>
    );
  }

  if (error && !runs.length) {
    return (
      <aside className="studio-inspector studio-panel" aria-label="Run trace error">
        <div className="studio-panel-header">
          <h2>Run trace</h2>
        </div>
        <div className="studio-inspector-section">
          <div className="studio-error" role="alert">
            <p>{error}</p>
            <button
              type="button"
              className="studio-button"
              onClick={() => setRevision(value => value + 1)}
            >
              Try again
            </button>
          </div>
        </div>
      </aside>
    );
  }

  if (!runs.length) {
    return (
      <aside className="studio-inspector studio-panel" aria-label="Run trace empty">
        <div className="studio-panel-header">
          <h2>Run trace</h2>
        </div>
        <div className="studio-inspector-section">
          <div className="studio-inline-empty">
            <p className="studio-muted">
              No runs recorded for this flow yet. Run a dry-run simulation to inspect step inputs and outputs.
            </p>
            {onRunDrySimulation && (
              <button
                type="button"
                className="studio-button studio-primary"
                onClick={onRunDrySimulation}
              >
                <Play size={14} aria-hidden="true" />
                <span>Run dry simulation</span>
              </button>
            )}
          </div>
        </div>
      </aside>
    );
  }

  return (
    <aside className="studio-inspector studio-panel" aria-label="Run trace inspector">
      <div className="studio-panel-header">
        <h2>Run trace</h2>
        <span className="studio-count mono">{runs.length}</span>
      </div>

      <div className="studio-inspector-section">
        <label className="studio-field">
          <span className="studio-field-label">Selected run</span>
          <select
            className="studio-input mono"
            value={runId ?? ''}
            onChange={event => onRunChange(event.target.value)}
          >
            <option value="">Select a run</option>
            {runs.map(run => (
              <option value={run.id} key={run.id}>
                {run.id} ({run.status.replaceAll('_', ' ')})
              </option>
            ))}
          </select>
        </label>

        {activeRun && (
          <dl className="studio-run-facts">
            <div>
              <dt>Status</dt>
              <dd>{activeRun.status.replaceAll('_', ' ')}</dd>
            </div>
            <div>
              <dt>Duration</dt>
              <dd className="mono">
                {activeRun.durationMs !== undefined ? `${activeRun.durationMs} ms` : 'Pending'}
              </dd>
            </div>
          </dl>
        )}

        {replayNotice && (
          <p className="studio-notice" role="status">
            {replayNotice}
          </p>
        )}

        {error && (
          <p className="studio-error" role="alert">
            {error}
          </p>
        )}

        {blocked.length > 0 && (
          <div className="studio-alert" role="alert">
            <div className="studio-alert-head">
              <AlertTriangle size={15} aria-hidden="true" />
              <strong>Replay refused (409)</strong>
            </div>
            <p>
              Non-idempotent downstream nodes blocked replay: <code className="mono">{blocked.join(', ')}</code>.
            </p>
            <button
              type="button"
              className="studio-button"
              ref={overrideButtonRef}
              onClick={() => setConfirmOverride(true)}
            >
              Review policy override
            </button>
          </div>
        )}

        {confirmOverride && (
          <div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-label="Confirm replay policy override"
            className="studio-dialog"
          >
            <strong>Confirm replay override</strong>
            <p>
              Replaying with <code className="mono">overridePolicy: true</code> may re-execute non-idempotent steps ({blocked.join(', ')}). Continue only after checking downstream state.
            </p>
            <div className="studio-dialog-actions">
              <button
                type="button"
                className="studio-button studio-danger-btn"
                disabled={replaying}
                onClick={() => void replay(true)}
              >
                Confirm override replay
              </button>
              <button
                type="button"
                className="studio-button"
                ref={cancelButtonRef}
                onClick={() => setConfirmOverride(false)}
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>

      {runId && (
        <div className="studio-inspector-section">
          <h3>Step timeline</h3>
          {steps.length ? (
            <ol className="studio-timeline">
              {steps.map((entry, index) => {
                const icon =
                  entry.status === 'succeeded' ? (
                    <CheckCircle2 size={14} aria-hidden="true" />
                  ) : entry.status === 'failed' ? (
                    <XCircle size={14} aria-hidden="true" />
                  ) : (
                    <Clock3 size={14} aria-hidden="true" />
                  );
                return (
                  <li key={`${entry.nodeId}-${index}`}>
                    <button
                      type="button"
                      className="studio-step-btn"
                      aria-pressed={entry.nodeId === selectedStepNode}
                      onClick={() => {
                        setSelectedStepNode(entry.nodeId);
                        onNodeChange(entry.nodeId);
                      }}
                    >
                      <span className="studio-step-name">
                        {icon}
                        <strong className="mono">{entry.nodeId}</strong>
                      </span>
                      <span className="studio-step-meta mono">
                        {entry.status.replaceAll('_', ' ')}
                        {entry.durationMs != null ? ` ${entry.durationMs} ms` : ''}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ol>
          ) : (
            <p className="studio-muted">No steps recorded for this run yet.</p>
          )}
        </div>
      )}

      {step && (
        <section className="studio-inspector-section" aria-label="Selected step details">
          <div className="studio-field-heading">
            <h3 className="mono">{step.nodeId}</h3>
            <div className="studio-segmented" role="group" aria-label="Step payload view">
              <button
                type="button"
                className="studio-segment-btn"
                aria-pressed={viewMode === 'io'}
                onClick={() => setViewMode('io')}
              >
                Input / Output
              </button>
              <button
                type="button"
                className="studio-segment-btn"
                aria-pressed={viewMode === 'diff'}
                onClick={() => setViewMode('diff')}
              >
                Diff
              </button>
            </div>
          </div>

          {step.error && (
            <p className="studio-error" role="alert">
              {step.error}
            </p>
          )}

          {ledgerHref && (
            <div className="studio-ledger-box">
              <a
                className="studio-inline-link"
                href={ledgerHref}
                target="_blank"
                rel="noopener noreferrer"
              >
                <span>Open in Action Ledger Cockpit</span>
                <ExternalLink size={13} aria-hidden="true" />
              </a>
              {step.receiptId && (
                <span className="studio-receipt-badge mono">Receipt {step.receiptId}</span>
              )}
            </div>
          )}

          {!ledgerHref && step.receiptId && (
            <p className="studio-receipt-badge mono">Receipt {step.receiptId}</p>
          )}

          {viewMode === 'io' ? (
            <>
              <div className="studio-json-block">
                <span className="studio-field-label">Input</span>
                <pre className="studio-pre mono">{JSON.stringify(step.input ?? null, null, 2)}</pre>
              </div>
              <div className="studio-json-block">
                <span className="studio-field-label">Output</span>
                <pre className="studio-pre mono">{JSON.stringify(step.output ?? null, null, 2)}</pre>
              </div>
            </>
          ) : (
            <div className="studio-json-block">
              <span className="studio-field-label">Input to output diff</span>
              <pre className="studio-pre studio-diff mono">
                {diffLines.map((line, index) => (
                  <span key={index} className={`studio-diff-line is-${line.kind}`}>
                    {line.kind === 'removed' ? '- ' : line.kind === 'added' ? '+ ' : '  '}
                    {line.text}
                    {'\n'}
                  </span>
                ))}
              </pre>
            </div>
          )}

          <button
            type="button"
            className="studio-button"
            disabled={replaying}
            onClick={() => void replay(false)}
          >
            <RotateCcw size={14} aria-hidden="true" />
            <span>{replaying ? 'Replaying' : 'Replay from this step'}</span>
          </button>
        </section>
      )}
    </aside>
  );
}
