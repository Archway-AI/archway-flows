'use client';

import {
  AlertTriangle,
  CheckCircle2,
  Clock3,
  ExternalLink,
  Pin,
  Play,
  RotateCcw,
  XCircle,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { buildActionLedgerUrl, FlowsApiError, ReplayConflictError } from '../lib/api-client';
import type { StudioDataSource, StudioRun, StudioRunStep } from '../lib/types';

interface RunInspectorProps {
  dataSource: StudioDataSource;
  flowSlug: string;
  runId?: string;
  selectedNodeId?: string;
  refreshToken?: number;
  editable?: boolean;
  canReplay?: boolean;
  onRunChange: (runId: string) => void;
  onNodeChange: (nodeId: string) => void;
  onStepsLoaded?: (steps: StudioRunStep[], source: 'recorded' | 'simulated', flowVersionId?: string) => void;
  onRunDrySimulation?: () => void;
  simulationDisabled?: boolean;
  onPinOutput?: (nodeId: string, output: unknown) => Promise<void> | void;
  actionLedgerUrl?: string;
}

const TERMINAL_RUN_STATUSES = new Set([
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
  'start_failed',
]);

export function resolveRunStepsSource(
  run?: Pick<StudioRun, 'dryRun' | 'isEmbeddedChild'> | null,
): 'recorded' | 'simulated' {
  return run?.dryRun || run?.isEmbeddedChild ? 'simulated' : 'recorded';
}

function stepKey(step: Pick<StudioRunStep, 'nodeId' | 'attempt'>): string {
  return `${step.nodeId}:${step.attempt ?? 1}`;
}

function stepSelectionKey(step: Pick<StudioRunStep, 'nodeId' | 'attempt'>, index: number): string {
  return `${stepKey(step)}:${index}`;
}

function mergeStepUpdate(steps: readonly StudioRunStep[], incoming: StudioRunStep): StudioRunStep[] {
  const key = stepKey(incoming);
  const index = steps.findIndex(item => stepKey(item) === key);
  if (index === -1) {
    if (incoming.outputCleared) {
      const cleaned: StudioRunStep = { ...incoming };
      delete cleaned.output;
      delete cleaned.outputTruncated;
      return [...steps, cleaned];
    }
    return [...steps, incoming];
  }
  const existing = steps[index]!;
  if (incoming.outputCleared) {
    const merged: StudioRunStep = { ...existing, ...incoming };
    delete merged.output;
    delete merged.outputTruncated;
    return steps.map((item, i) => (i === index ? merged : item));
  }
  if (incoming.outputTruncated) {
    const merged: StudioRunStep = { ...existing, ...incoming };
    delete merged.output;
    delete merged.outputCleared;
    return steps.map((item, i) => (i === index ? merged : item));
  }
  const merged: StudioRunStep = {
    ...existing,
    ...incoming,
    ...(incoming.output === undefined && existing.output !== undefined
      ? { output: existing.output }
      : {}),
  };
  if (incoming.output !== undefined) {
    delete merged.outputCleared;
    delete merged.outputTruncated;
  }
  return steps.map((item, i) => (i === index ? merged : item));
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
  editable,
  canReplay = true,
  onRunChange,
  onNodeChange,
  onStepsLoaded,
  onRunDrySimulation,
  simulationDisabled = false,
  onPinOutput,
  actionLedgerUrl,
}: RunInspectorProps) {
  const [runs, setRuns] = useState<StudioRun[]>([]);
  const [steps, setSteps] = useState<StudioRunStep[]>([]);
  const [verifiedRunId, setVerifiedRunId] = useState('');
  const [selectedStepKey, setSelectedStepKey] = useState('');
  const [viewMode, setViewMode] = useState<'io' | 'diff'>('io');
  const [loading, setLoading] = useState(true);
  const [streamState, setStreamState] = useState<'idle' | 'live' | 'reconnecting'>('idle');
  const [streamEpoch, setStreamEpoch] = useState(0);
  const [pinning, setPinning] = useState(false);
  const [pinNotice, setPinNotice] = useState('');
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
  const stepsRef = useRef<StudioRunStep[]>([]);
  const runSourceRef = useRef<'recorded' | 'simulated'>('recorded');
  const runVersionRef = useRef<string | undefined>(undefined);
  const reconnectAttemptRef = useRef(0);
  const liveStepSeqRef = useRef(0);
  const liveRunSeqRef = useRef(0);
  onRunChangeRef.current = onRunChange;
  onStepsLoadedRef.current = onStepsLoaded;
  stepsRef.current = steps;

  useEffect(() => {
    let live = true;
    const seqAtStart = liveStepSeqRef.current;
    const runSeqAtStart = liveRunSeqRef.current;
    setLoading(true);
    setError('');
    setBlocked([]);
    setConfirmOverride(false);
    setVerifiedRunId('');
    stepsRef.current = [];
    setSteps([]);
    runSourceRef.current = 'recorded';
    runVersionRef.current = undefined;
    onStepsLoadedRef.current?.([], 'recorded', undefined);
    setSelectedStepKey('');
    Promise.all([
      dataSource.listRuns({ flow: flowSlug }),
      runId ? dataSource.getRunSteps(runId) : Promise.resolve([]),
    ])
      .then(async ([list, detail]) => {
        if (!live) return;
        let fetchedMissingRun: StudioRun | null = null;
        let ownershipFailure: string | null = null;
        if (runId && !list.some(item => item.id === runId)) {
          try {
            const fetched = await dataSource.getRun(runId);
            if (!fetched || typeof fetched.flowSlug !== 'string' || !fetched.flowSlug.trim()) {
              ownershipFailure = 'Unable to verify run ownership for this flow.';
            } else if (fetched.flowSlug !== flowSlug) {
              ownershipFailure = 'Run belongs to another flow.';
            } else {
              fetchedMissingRun = fetched;
            }
          } catch {
            ownershipFailure = 'Unable to verify run ownership for this flow.';
          }
        }
        if (!live) return;
        if (ownershipFailure) {
          setRuns(list);
          setVerifiedRunId('');
          stepsRef.current = [];
          setSteps([]);
          runSourceRef.current = 'recorded';
          runVersionRef.current = undefined;
          onStepsLoadedRef.current?.([], 'recorded', undefined);
          setSelectedStepKey('');
          setError(ownershipFailure);
          return;
        }
        const canonicalRunId = fetchedMissingRun?.id ?? runId;
        const verifiedRun =
          fetchedMissingRun ??
          (canonicalRunId ? list.find(item => item.id === canonicalRunId) : undefined);
        const stepSource = resolveRunStepsSource(verifiedRun);
        const stepVersionId = verifiedRun?.flowVersionId;
        if (fetchedMissingRun && runId && fetchedMissingRun.id !== runId) {
          onRunChangeRef.current(fetchedMissingRun.id);
        }
        setRuns(prev => {
          if (!canonicalRunId) return list;
          const liveRun = prev.find(item => item.id === canonicalRunId || item.id === runId);
          const inList = list.some(item => item.id === canonicalRunId);
          if (!inList) {
            const seed = liveRun ?? fetchedMissingRun;
            return seed ? [seed, ...list] : list;
          }
          if (!liveRun || liveRunSeqRef.current === runSeqAtStart) return list;
          return list.map(item => (item.id === canonicalRunId ? { ...item, ...liveRun, flowSlug: liveRun.flowSlug || item.flowSlug } : item));
        });
        setVerifiedRunId(canonicalRunId ?? '');
        if (liveStepSeqRef.current === seqAtStart) {
          stepsRef.current = detail;
          setSteps(detail);
          runSourceRef.current = stepSource;
          runVersionRef.current = stepVersionId;
          onStepsLoadedRef.current?.(detail, stepSource, stepVersionId);
          setSelectedStepKey(current => {
            if (current && detail.some((entry, idx) => stepSelectionKey(entry, idx) === current)) {
              return current;
            }
            const latestIdx = detail.length - 1;
            return latestIdx >= 0 ? stepSelectionKey(detail[latestIdx]!, latestIdx) : '';
          });
        }
        if (!runId && list[0]) {
          onRunChangeRef.current(list[0].id);
        }
      })
      .catch((reason: unknown) => {
        if (live) {
          setVerifiedRunId('');
          stepsRef.current = [];
          setSteps([]);
          runSourceRef.current = 'recorded';
          runVersionRef.current = undefined;
          onStepsLoadedRef.current?.([], 'recorded', undefined);
          setSelectedStepKey('');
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
    if (!selectedNodeId) return;
    setSelectedStepKey(current => {
      const existing = steps.find((entry, idx) => stepSelectionKey(entry, idx) === current);
      if (existing?.nodeId === selectedNodeId) return current;
      for (let idx = steps.length - 1; idx >= 0; idx -= 1) {
        if (steps[idx]?.nodeId === selectedNodeId) {
          return stepSelectionKey(steps[idx]!, idx);
        }
      }
      return current;
    });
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
  const runVerified = Boolean(runId && verifiedRunId === runId);
  const [streamingRunId, setStreamingRunId] = useState<string | null>(null);
  const wantsStreamStart = Boolean(
    runVerified &&
      activeRun &&
      !activeRun.dryRun &&
      !TERMINAL_RUN_STATUSES.has(activeRun.status) &&
      dataSource.subscribeRunStream,
  );
  const shouldStream = Boolean(
    runVerified &&
      activeRun &&
      !activeRun.dryRun &&
      dataSource.subscribeRunStream &&
      (wantsStreamStart || streamingRunId === runId),
  );

  useEffect(() => {
    reconnectAttemptRef.current = 0;
    setStreamingRunId(null);
  }, [runId]);

  useEffect(() => {
    if (!shouldStream || !runId || !dataSource.subscribeRunStream) {
      setStreamState('idle');
      return;
    }
    setStreamingRunId(runId);
    let active = true;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    setStreamState('live');

    const scheduleReconnect = (retryAfterSec?: number) => {
      if (!active) return;
      const attempt = reconnectAttemptRef.current++;
      const backoffMs = Math.min(15_000, 1000 * 2 ** Math.min(attempt, 4));
      const delayMs = retryAfterSec !== undefined ? Math.max(backoffMs, Math.min(retryAfterSec * 1000, 60_000)) : backoffMs;
      setStreamState('reconnecting');
      reconnectTimer = setTimeout(() => {
        if (active) setStreamEpoch(epoch => epoch + 1);
      }, delayMs);
    };

    const unsubscribe = dataSource.subscribeRunStream(runId, {
      onSnapshot(runUpdate, snapshotSteps) {
        if (!active) return;
        if (runUpdate.flowSlug && runUpdate.flowSlug !== flowSlug) return;
        liveStepSeqRef.current += 1;
        liveRunSeqRef.current += 1;
        reconnectAttemptRef.current = 0;
        setStreamState('live');
        setRuns(prev => prev.map(item => (item.id === runId ? { ...item, ...runUpdate, flowSlug: runUpdate.flowSlug || item.flowSlug } : item)));
        const snapshotSource = resolveRunStepsSource({
          dryRun: runUpdate.dryRun ?? activeRun?.dryRun,
          isEmbeddedChild: runUpdate.isEmbeddedChild ?? activeRun?.isEmbeddedChild,
        });
        const snapshotVersion = runUpdate.flowVersionId ?? activeRun?.flowVersionId;
        runSourceRef.current = snapshotSource;
        runVersionRef.current = snapshotVersion;
        stepsRef.current = snapshotSteps;
        setSteps(snapshotSteps);
        onStepsLoadedRef.current?.(snapshotSteps, snapshotSource, snapshotVersion);
      },
      onStep(stepUpdate) {
        if (!active) return;
        liveStepSeqRef.current += 1;
        const nextSteps = mergeStepUpdate(stepsRef.current, stepUpdate);
        stepsRef.current = nextSteps;
        setSteps(nextSteps);
        onStepsLoadedRef.current?.(nextSteps, runSourceRef.current, runVersionRef.current);
      },
      onStatus(runUpdate) {
        if (!active) return;
        liveRunSeqRef.current += 1;
        setRuns(prev => prev.map(item => (item.id === runId ? { ...item, ...runUpdate, flowSlug: runUpdate.flowSlug || item.flowSlug } : item)));
      },
      onDone(reason) {
        if (!active) return;
        if (reason === 'terminal' || reason === 'not_found') {
          setStreamingRunId(current => (current === runId ? null : current));
          setStreamState('idle');
        } else {
          scheduleReconnect();
        }
      },
      onError(err) {
        const retrySec = err instanceof FlowsApiError ? err.retryAfterSec : undefined;
        scheduleReconnect(retrySec);
      },
    });
    return () => {
      active = false;
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      setStreamState('idle');
      unsubscribe();
    };
  }, [dataSource, runId, shouldStream, streamEpoch]);

  const step = runVerified
    ? steps.find((entry, idx) => stepSelectionKey(entry, idx) === selectedStepKey)
    : undefined;
  const selectedStepNode = step?.nodeId ?? '';
  const diffLines = useMemo(
    () => (step ? buildJsonDiff(step.input, step.output) : []),
    [step],
  );
  const ledgerHref =
    step?.actionId && actionLedgerUrl
      ? buildActionLedgerUrl(actionLedgerUrl, step.actionId)
      : null;

  async function replay(overridePolicy: boolean) {
    if (!canReplay || !runVerified || !runId || !selectedStepNode) return;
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

  async function handlePinOutput() {
    if (!runVerified || !step || !onPinOutput || step.output === undefined || step.output === null) return;
    setPinning(true);
    setPinNotice('');
    try {
      await onPinOutput(step.nodeId, step.output);
      setPinNotice(`Pinned output for ${step.nodeId}.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to pin output');
    } finally {
      setPinning(false);
    }
  }

  if (loading) {
    return (
      <aside className="studio-inspector studio-panel nokey" aria-busy="true" aria-label="Loading run trace">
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
      <aside className="studio-inspector studio-panel nokey" aria-label="Run trace error">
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
      <aside className="studio-inspector studio-panel nokey" aria-label="Run trace empty">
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
                disabled={simulationDisabled}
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
    <aside className="studio-inspector studio-panel nokey" aria-label="Run trace inspector">
      <div className="studio-panel-header">
        <h2>Run trace</h2>
        <div className="studio-toolbar-group">
          {streamState === 'live' && (
            <span className="studio-live-badge mono" role="status">
              Live
            </span>
          )}
          {streamState === 'reconnecting' && (
            <span className="studio-live-badge mono" role="status">
              Reconnecting
            </span>
          )}
          <span className="studio-count mono">{runs.length}</span>
        </div>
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
                const key = stepSelectionKey(entry, index);
                return (
                  <li key={key}>
                    <button
                      type="button"
                      className="studio-step-btn"
                      aria-pressed={key === selectedStepKey}
                      onClick={() => {
                        setSelectedStepKey(key);
                        onNodeChange(entry.nodeId);
                      }}
                    >
                      <span className="studio-step-name">
                        {icon}
                        <strong className="mono">
                          {entry.nodeId}
                          {entry.attempt && entry.attempt > 1 ? ` #${entry.attempt}` : ''}
                        </strong>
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
                {(() => {
                  const blobDigest =
                    step.output &&
                    typeof step.output === 'object' &&
                    !Array.isArray(step.output) &&
                    Object.hasOwn(step.output, '$blobRef') &&
                    typeof (step.output as { $blobRef?: { sha256?: unknown } }).$blobRef?.sha256 === 'string'
                      ? (step.output as { $blobRef: { sha256: string; bytes?: unknown } }).$blobRef
                      : null;
                  const validDigest =
                    blobDigest && /^(?:[0-9a-f]{64}|[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048])$/.test(blobDigest.sha256)
                      ? blobDigest
                      : null;
                  if (!validDigest) return null;
                  return (
                    <div className="studio-blob-pill">
                      <span className="mono">
                        $blobRef {validDigest.sha256.slice(0, 12)}…
                        {typeof validDigest.bytes === 'number' && Number.isFinite(validDigest.bytes)
                          ? ` (${validDigest.bytes} B)`
                          : ''}
                      </span>
                      {dataSource.blobDownloadUrl && (
                        <a
                          className="studio-button"
                          href={dataSource.blobDownloadUrl(validDigest.sha256)}
                          download={`${validDigest.sha256}.blob`}
                        >
                          Download blob
                        </a>
                      )}
                    </div>
                  );
                })()}
                {step.outputTruncated && step.output === undefined ? (
                  <p className="studio-muted">Output omitted (exceeds size limit).</p>
                ) : (
                  <pre className="studio-pre mono">{JSON.stringify(step.output ?? null, null, 2)}</pre>
                )}
              </div>
            </>
          ) : (
            <div className="studio-json-block">
              <span className="studio-field-label">Input to output diff</span>
              {step.outputTruncated && step.output === undefined ? (
                <p className="studio-muted">Diff unavailable because output exceeded the size limit and was omitted.</p>
              ) : (
                <pre className="studio-pre studio-diff mono">
                  {diffLines.map((line, index) => (
                    <span key={index} className={`studio-diff-line is-${line.kind}`}>
                      {line.kind === 'removed' ? '- ' : line.kind === 'added' ? '+ ' : '  '}
                      {line.text}
                      {'\n'}
                    </span>
                  ))}
                </pre>
              )}
            </div>
          )}

          {pinNotice && (
            <p className="studio-notice" role="status">
              {pinNotice}
            </p>
          )}

          <div className="studio-toolbar-group">
            {onPinOutput && (
              <button
                type="button"
                className="studio-button"
                disabled={pinning || editable === false || step.output === undefined || step.output === null}
                title={step.output === undefined || step.output === null ? 'Null or absent step outputs cannot be pinned as fixtures' : undefined}
                onClick={() => void handlePinOutput()}
              >
                <Pin size={14} aria-hidden="true" />
                <span>{pinning ? 'Pinning' : 'Pin this output'}</span>
              </button>
            )}
            {canReplay && (
              <button
                type="button"
                className="studio-button"
                disabled={replaying}
                onClick={() => void replay(false)}
              >
                <RotateCcw size={14} aria-hidden="true" />
                <span>{replaying ? 'Replaying' : 'Replay from this step'}</span>
              </button>
            )}
          </div>
        </section>
      )}
    </aside>
  );
}
